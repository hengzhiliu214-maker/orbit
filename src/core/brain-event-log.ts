import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { fileVersion } from "./data-safety.ts";
import { dirname, join } from "node:path";

/**
 * 事件账本：run 完成/失败/卡住首次检出/待审批，写持久 jsonl，可按时间增量读。
 *
 * 与现有 `engine-events.ndjson` 同风格（append-only、容错读），但**独立文件**：
 * 不碰既有引擎事件格式，避免影响 run-outcome 的读侧重放。
 */

export function approvalRef(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 24);
}

export type BrainEventKind =
  | "run.started"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "run.long_tool"
  | "run.stalled"
  | "run.recovered"
  | "permission.requested"
  | "permission.approved_by_policy"
  | "permission.escalated_muse"
  | "permission.escalated_xiaozhi"
  /** 终止闸：阶段到线，需要 Muse 裁定。 */
  | "gate.decision_required";

export type BrainEvent = {
  schemaVersion: 1;
  /** 单调递增序号，进程内唯一；重启后从文件末尾续。 */
  sequence: number;
  eventId: string;
  kind: BrainEventKind;
  occurredAt: string;
  workspaceId: string;
  conversationId: string;
  agentId: string;
  runId: string;
  /** 受控摘要，绝不包含正文。 */
  reasonCode?: string;
  approvalRef?: string;
  approvedBy?: "policy";
  summary?: string;
  waitMs?: number;
  promptCalls?: 0 | 1;
  bindingChanged?: boolean;
  decisionIndex?: number;
  /** 该事件首次被计入账本的依据（观察器采样/运行时终态）。 */
  source: "runtime" | "observer";
};

export type ReadResult = {
  events: BrainEvent[];
  /** 兼容游标（最后一条的 occurredAt）。同毫秒场景请用 nextSequence。 */
  nextSince: string | null;
  /** **推荐游标**：最后一条的单调 sequence。 */
  nextSequence: number | null;
  /** 文件里的坏行数（容错读，不抛错）。 */
  badLines: number;
  /** 文件是否不存在（首次运行）。 */
  empty: boolean;
};

type EventInput = Omit<BrainEvent, "schemaVersion" | "sequence" | "eventId">;

// Read and allocation share one interpretation. JSON.parse alone discards
// duplicate keys. Accept only the writer's canonical positive decimal token.
function scan(content: string, collect: boolean) {
  const events: BrainEvent[] = [];
  let high = 0, badLines = 0, ambiguous = false;
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let event: BrainEvent | undefined;
    try { event = JSON.parse(line); } catch { /* preserve the broken line */ }
    const labels = line.includes("\\u")
      ? [...line.matchAll(/"(?:\\.|[^"\\])*"\s*:/g)].filter(match => {
          try { return JSON.parse(match[0].slice(0, -1)) === "sequence"; } catch { return false; }
        })
      : [...line.matchAll(/"sequence"\s*:/g)];
    const label = labels.length === 1 ? labels[0] : undefined;
    const token = label ? /^\s*([1-9]\d*)\s*(?=[,}])/.exec(line.slice(label.index! + label[0].length)) : null;
    const n = Number(token?.[1]);
    if (Number.isSafeInteger(n) && n > high && event?.sequence === n) {
      high = n;
      if (collect) events.push(event);
      continue;
    }
    badLines++;
    // A torn record with a complete numeric token reserves that slot.
    // A missing field consumes one slot. Never guess around an ambiguous id.
    if (labels.length || event?.sequence !== undefined || /"sequence"\s*:/.test(line)) {
      if (event !== undefined || !Number.isSafeInteger(n) || n <= high) ambiguous = true;
    }
    high = Math.max(high + 1, Number.isSafeInteger(n) ? n : 0);
  }
  return { events, high, badLines, ambiguous };
}

const FILE_NAME = "brain-events.ndjson";

export function brainEventsPath(baseDir: string): string {
  return join(baseDir, "control", "v1", FILE_NAME);
}

/**
 * 事件账本。
 *
 * 写入是 append-only；读取按 `since` 增量返回，并给出下一次游标。
 */
export class BrainEventLog {
  private sequence = 0;
  private readonly approvals: BrainEvent[] = [];
  private separateTail = false;

  private generation?: string;
  private loaded = false;
  private blocked = false;
  private readonly pending: EventInput[] = [];
  private failures = 0;
  private overflow = 0;
  private badLines = 0;

  constructor(private readonly filePath: string) {
    try { this.load(); } catch { /* read failure: retry before any append */ }
  }

  recentApprovals(): readonly BrainEvent[] {
    return this.approvals.slice();
  }

  // A queue acknowledgement is insufficient for automatic release. Never queue
  // an uncommitted allow for retry: the user may subsequently refuse it.
  commitApproval(event: EventInput & {
    kind: "permission.approved_by_policy"; approvedBy: "policy"; summary: string; waitMs: number;
  }): boolean {
    this.flush();
    if (this.pending.length) return false;
    try {
      this.append(event);
      return true;
    } catch {
      this.loaded = false;
      this.failures++;
      return false;
    }
  }

  private load(): void {
    const version = fileVersion(this.filePath);
    if (version && !lstatSync(this.filePath).isFile()) throw new Error("ORBIT_DATA: invalid event file");
    const content = version ? readFileSync(this.filePath, "utf8") : "";
    const state = scan(content, false);
    this.generation = version;
    this.sequence = Math.max(this.sequence, state.high);
    this.badLines = state.badLines;
    this.blocked = state.ambiguous;
    this.separateTail = !!content && !content.endsWith("\n");
    this.loaded = true;
  }

  health() {
    return { pending: this.pending.length, failures: this.failures, overflow: this.overflow,
      badLines: this.badLines, blocked: !this.loaded || this.blocked || !Number.isSafeInteger(this.sequence + 1) };
  }

  // Runtime, gate and monitor use the same bounded FIFO. State changes are
  // acknowledged on enqueue, not on a failed write; retries cannot overtake.
  record(event: EventInput): boolean {
    if (this.pending.length >= 4096) {
      this.overflow++;
      return false;
    }
    this.pending.push(event);
    if (this.pending.length === 1) this.flush();
    return true;
  }

  flush(): void {
    if (!this.loaded && !this.pending.length) {
      try { this.load(); } catch { this.failures++; }
    }
    while (this.pending.length) {
      try { this.append(this.pending[0]!); }
      catch {
        // Generation checks and mkdir can fail before appendFileSync. Keep the
        // head, but never retry it against a stale sequence or tail separator.
        this.loaded = false;
        this.failures++;
        return;
      }
      this.pending.shift();
    }
  }

  append(event: EventInput): BrainEvent {
    if (!this.loaded) this.load();
    if (this.blocked || fileVersion(this.filePath) !== this.generation || !Number.isSafeInteger(this.sequence + 1)) {
      throw new Error("ORBIT_DATA: invalid or changed event sequence");
    }
    const sequence = this.sequence + 1;
    const record: BrainEvent = { ...event, schemaVersion: 1, sequence, eventId: `be-${sequence}` };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const prefix = this.separateTail ? "\n" : "";
    try {
      appendFileSync(this.filePath, `${prefix}${JSON.stringify(record)}\n`, {
        encoding: "utf8", flush: event.kind === "permission.approved_by_policy",
      });
    } catch (error) {
      this.loaded = false; // a partial write needs a new scan and separator
      throw error;
    }
    this.sequence = sequence;
    this.separateTail = false;
    // A failed post-write stat must not replay an already appended head.
    try { this.generation = fileVersion(this.filePath); }
    catch { this.loaded = false; this.failures++; }
    // Both synchronous approvals and queued reminders become visible only after append.
    if (record.kind === "permission.approved_by_policy" || record.kind === "permission.escalated_muse"
      || record.kind === "permission.escalated_xiaozhi") {
      this.approvals.unshift(record);
      if (this.approvals.length > 5) this.approvals.pop();
    }
    return record;
  }

  /**
   * 增量读。
   *
   * **游标是单调 sequence，不是时间**：同一毫秒可能写入多条事件，
   * 按 `occurredAt > since` 过滤会漏掉同毫秒的后续事件（P1-1）。
   * `since` 仍接受 ISO 时间以兼容旧调用方，但内部换算成 sequence 下限。
   */
  read(since?: string | number): ReadResult {
    if (!existsSync(this.filePath)) {
      return { events: [], nextSince: null, nextSequence: null, badLines: 0, empty: true };
    }
    const { events: all, badLines } = scan(readFileSync(this.filePath, "utf8"), true);
    // 游标下限：数字 → 直接当 sequence；ISO 字符串 → 换算成"最后一条 <= 该时间"的 sequence。
    let afterSequence = 0;
    if (typeof since === "number" && Number.isFinite(since)) {
      afterSequence = since;
    } else if (typeof since === "string" && since.length > 0) {
      const sinceMs = Date.parse(since);
      if (Number.isFinite(sinceMs)) {
        for (const event of all) {
          const eventMs = Date.parse(event.occurredAt);
          if (Number.isFinite(eventMs) && eventMs <= sinceMs) {
            afterSequence = Math.max(afterSequence, event.sequence);
          }
        }
      }
    }
    const events = all
      .filter((event) => event.sequence > afterSequence)
      .sort((left, right) => left.sequence - right.sequence);
    const last = events.length > 0 ? events[events.length - 1]! : null;
    return {
      events,
      // 兼容字段：仍给最后一条的 occurredAt。
      nextSince: last !== null ? last.occurredAt : (typeof since === "string" ? since : null),
      // 推荐游标：单调序号，同毫秒也不会漏。
      nextSequence: last !== null ? last.sequence : (typeof since === "number" ? since : null),
      badLines,
      empty: false,
    };
  }
}

/**
 * 卡住首次检出 / 恢复的去重器。
 *
 * 一次异常进入只产生**一个**持久事件；后续采样更新同一 incident；
 * 恢复时发一次 `run.recovered`。避免每 5 秒刷一条。
 */
export class StallReporter {
  private readonly stalled = new Set<string>();

  constructor(private readonly log: BrainEventLog, private readonly now: () => number = () => Date.now()) {}

  /** 当前被判定为卡住的行：首次进入写事件，重复不发。 */
  noteStuck(row: {
    runId: string; workspaceId: string; conversationId: string; agentId: string; idleSeconds: number | null;
  }): boolean {
    if (this.stalled.has(row.runId)) return false;
    if (!this.log.record({
      kind: "run.stalled",
      occurredAt: new Date(this.now()).toISOString(),
      workspaceId: row.workspaceId,
      conversationId: row.conversationId,
      agentId: row.agentId,
      runId: row.runId,
      reasonCode: row.idleSeconds !== null ? `no_progress_${row.idleSeconds}s` : "no_progress",
      source: "observer",
    })) return false;
    this.stalled.add(row.runId);
    return true;
  }

  /** 当前被标记为卡住的 runId 列表。 */
  tracked(): string[] {
    return [...this.stalled];
  }

  /** 该 run 已彻底消失（无记录可查）：从集合中移除，不写事件。 */
  forget(runId: string): void {
    this.stalled.delete(runId);
  }

  /** 该 run 已不再卡住（重新有进展或已终态）：发一次恢复事件。 */
  noteRecovered(row: { runId: string; workspaceId: string; conversationId: string; agentId: string }): boolean {
    if (!this.stalled.has(row.runId)) return false;
    if (!this.log.record({
      kind: "run.recovered",
      occurredAt: new Date(this.now()).toISOString(),
      workspaceId: row.workspaceId,
      conversationId: row.conversationId,
      agentId: row.agentId,
      runId: row.runId,
      source: "observer",
    })) return false;
    this.stalled.delete(row.runId);
    return true;
  }
}
