import { isInteractionAbort } from "../shared/interaction-outcome.ts";
import { readState, dataError, fileVersion } from "./data-safety.ts";
import { mkdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";

import type { RuntimeEvent } from "../shared/types.ts";

/**
 * 运行观察：只读订阅事件总线，不改 run 生命周期。
 *
 * 设计约束（来自 Codex 设计 3.2 的"四种时间不混用"）：
 *   - `lastProgressAt` 只由**真实进展**推进：模型输出增量、工具状态/结果变更、
 *     计划变更。重复状态帧、心跳、轮询、空白打印都不续期。
 *   - `activeTools` 是**集合**：并发工具各自 token，完成一个不清空全部。
 *   - 长工具执行中不算卡住；等待审批时工具可能尚未关闭，仍按无进展判定。
 */

/** 无进展阈值；审批等待不享受长工具豁免。 */
export const STUCK_AFTER_MS = 300_000;

/** 近 1 小时的异常结束记录保留在快照里。 */
export const RECENT_WINDOW_MS = 3_600_000;

export type RunPhase = "model" | "tool" | "waiting_approval" | "waiting_input" | "unknown";

export type ObservedTool = {
  token: string;
  anonymousName?: string;
  startedAt: string;
  lastUpdateAt: string;
};

/** 一条被观察的运行。字段名与设计文档对齐，便于前端直接消费。 */
export type RunObservation = {
  workspaceId: string;
  conversationId: string;
  agentId: string;
  runId: string;
  lifecycle: "queued" | "running" | "cancelling" | "terminal";
  phase: RunPhase;
  queuedAt?: string;
  unknownSince?: string;
  startedAt?: string;
  completedAt?: string;
  /** 最后一次**真实进展**的时间（不含心跳/重复帧）。 */
  lastProgressAt?: string;
  lastProgressKind?: "model_chunk" | "tool_start" | "tool_update" | "tool_end" | "plan_change";
  /** 正在进行中的工具（并发时为多个）。 */
  activeTools: ObservedTool[];
  /** 未解决的审批请求 id（按请求逐个消除，不按会话清空）。 */
  pendingApprovals: string[];
  /** 未解决的输入请求 id。 */
  pendingInputs: string[];
  /** 运行实际使用的模型（来自会话快照，未知则不填）。 */
  model?: string;
  /** 终态：completed / failed / cancelled / send_unknown / unknown。 */
  outcome?: string;
  /** 终态原因摘要，用于异常列表。 */
  reason?: string;
  /** 受控原因码（发送或交互中止）；不等于“肯定未执行”。 */
  reasonCode?: string;
  /** 本地对运行时 prompt 的调用计数（0/1）；不是送达确认。 */
  promptCalls?: 0 | 1;
  /** 失败时是否发生会话绑定变化（来自结构化终态）。 */
  bindingChanged?: boolean;
};

function validateObservation(row: RunObservation, file: string): void {
  if (!row || ![row.workspaceId, row.conversationId, row.agentId, row.runId].every(id => typeof id === "string" && id.trim())
    || !["queued", "running", "cancelling", "terminal"].includes(row.lifecycle)
    || !["model", "tool", "waiting_approval", "waiting_input", "unknown"].includes(row.phase)
    || !Array.isArray(row.activeTools) || row.activeTools.some(tool => typeof tool?.token !== "string"
      || typeof tool.startedAt !== "string" || typeof tool.lastUpdateAt !== "string")
    || ![row.pendingApprovals, row.pendingInputs].every(list => Array.isArray(list) && list.every(id => typeof id === "string"))) {
    throw dataError(file);
  }
}

/** 派给 /api/brain/now 的单行数据。 */
export type NowRow = {
  workspaceId: string;
  conversationId: string;
  agentId: string;
  runId: string;
  lifecycle: RunObservation["lifecycle"];
  phase: RunPhase;
  /** 已跑秒数：terminal 用 completedAt-startedAt，否则用 now-startedAt。 */
  elapsedSeconds: number | null;
  /** 距最后一次真实进展的秒数。 */
  idleSeconds: number | null;
  /** 无进展超过 STUCK_AFTER_MS，普通长工具除外。 */
  stuck: boolean;
  /** 当前是否有工具在执行（长工具不算卡住）。 */
  toolRunning: boolean;
  toolSeconds?: number;
  longTool?: boolean;
  queuedAt?: string;
  queuedSeconds?: number;
  queuePosition?: number;
  unknownSince?: string;
  model?: string;
  startedAt?: string;
  lastProgressAt?: string;
  outcome?: string;
  reason?: string;
  reasonCode?: string;
  promptCalls?: 0 | 1;
  bindingChanged?: boolean;
  /** 未解决的审批请求 ID（按请求集合派生，不能按 phase 计数）。 */
  pendingApprovals: string[];
  /** 未解决的输入请求 ID（按请求集合派生）。 */
  pendingInputs: string[];
};

export type NowSnapshot = {
  generatedAt: string;
  stuckAfterMs: number;
  running: NowRow[];
  unknown: NowRow[];
  /** 近 1 小时内异常结束（failed / cancelled）。 */
  recentAbnormal: NowRow[];
};

type Clock = () => number;

/**
 * 运行观察器。
 *
 * 只持有内存态 + 一个落盘快照；观察不到的事件不会伪造。
 */
export class RunObserver {
  private readonly runs = new Map<string, RunObservation>();
  /** requestId → 该请求所属运行（审批与输入共用）。 */
  private readonly pendingIndex = new Map<string, RunObservation>();
  private readonly now: Clock;
  private anonymousSerial = 0;

  constructor(
    private readonly snapshotPath: string | null = null,
    now: Clock = () => Date.now(),
  ) {
    this.now = now;
    if (snapshotPath) this.restore();
  }

  /** 事件驱动的观察入口。只读，不改变任何 run 状态。 */
  observe(event: RuntimeEvent): void {
    // 只对"必须带 runId 才能定位"的事件做预过滤。
    // 审批/输入类事件没有 runId（它们按会话定位），不能被这里拦掉。
    if (REQUIRES_RUN_ID.has(event.type) && runKeyOf(event) === null) return;
    switch (event.type) {
      case "message.created":
      case "message.updated": {
        // 只处理带 runId 的 agent 消息，作为 startedAt/终态的事实来源。
        const message = event.message;
        if (!message.runId) return;
        const observation = this.ensure(event, message.runId, message.agentId ?? "unknown");
        if (message.startedAt) observation.startedAt = message.startedAt;
        if (message.completedAt) observation.completedAt = message.completedAt;
        if (message.runStatus === "running") observation.lifecycle = "running";
        else if (message.runStatus === "queued") {
          observation.lifecycle = "queued";
          observation.queuedAt ??= message.createdAt;
        } else if (message.runStatus === "cancelling") observation.lifecycle = "cancelling";
        else if (message.runStatus === "completed" || message.runStatus === "failed" || message.runStatus === "cancelled") {
          observation.lifecycle = "terminal";
          const detail = message.runOutcomeDetail;
          observation.outcome = detail?.reason === "send_unknown" ? "send_unknown" : message.runStatus;
          if (detail?.message) observation.reason = detail.message;
          if (detail?.reason === "send_unknown" || detail?.reason === "before_send" || isInteractionAbort(detail?.reason)) {
            observation.reasonCode = detail?.reason;
          }
          if (detail?.promptCalls === 0 || detail?.promptCalls === 1) observation.promptCalls = detail.promptCalls;
          if (typeof detail?.bindingChanged === "boolean") observation.bindingChanged = detail.bindingChanged;
        }
        return;
      }
      case "run.activity": {
        // 真实进展：模型输出增量、工具状态/结果变更、计划变更。
        const observation = this.ensure(event, event.runId, event.agentId);
        if (observation.lifecycle === "terminal") return;
        const activity = event.activity;
        switch (activity.type) {
          case "process.text":
            observation.lastProgressAt = activity.timestamp;
            observation.lastProgressKind = "model_chunk";
            observation.phase = derivePhase(observation);
            return;
          case "tool.started": {
            const id = activity.toolCallId;
            if (id && observation.activeTools.some(t => t.anonymousName === undefined && t.token === id)) return;
            observation.activeTools.push({
              token: id || "anon-" + ++this.anonymousSerial,
              ...(!id ? { anonymousName: activity.name } : {}),
              startedAt: activity.timestamp, lastUpdateAt: activity.timestamp,
            });
            observation.lastProgressAt = activity.timestamp;
            observation.lastProgressKind = "tool_start";
            observation.phase = derivePhase(observation);
            return;
          }
          case "tool.completed":
          case "tool.failed": {
            // No id: consume one same-name start, oldest first. Never steal an identified tool.
            const index = observation.activeTools.findIndex(tool => activity.toolCallId
              ? tool.anonymousName === undefined && tool.token === activity.toolCallId
              : tool.anonymousName === activity.name);
            if (index < 0) return;
            observation.activeTools.splice(index, 1);
            observation.lastProgressAt = activity.timestamp;
            observation.lastProgressKind = "tool_end";
            observation.phase = derivePhase(observation);
            return;
          }
          case "plan.updated":
          case "plan.removed":
            observation.lastProgressAt = activity.timestamp;
            observation.lastProgressKind = "plan_change";
            return;
          case "status":
            // 状态行只是"还活着"的信号，**不算持续进展**：
            // run 开工时就会发一次 status，若把它当进展，卡住计时会被反复重置，
            // 真正静默的运行反而永远判不出来（P0-3）。
            // 进展只认模型输出增量、工具状态/结果变更、计划变更。
            return;
          default:
            // error 等不计入进展：它是噪声，不是推进。
            return;
        }
      }
      case "run.completed": {
        const observation = this.ensureByRunId(event, event.runId, event.agentId);
        observation.lifecycle = "terminal";
        observation.outcome = "completed";
        observation.completedAt = observation.completedAt ?? new Date(this.now()).toISOString();
        observation.activeTools = [];
        return;
      }
      case "run.failed": {
        const observation = this.ensureByRunId(event, event.runId, event.agentId);
        observation.lifecycle = "terminal";
        observation.outcome = event.reasonCode === "send_unknown" ? "send_unknown" : "failed";
        observation.completedAt = observation.completedAt ?? new Date(this.now()).toISOString();
        observation.reason = event.error;
        if (event.reasonCode) observation.reasonCode = event.reasonCode;
        if (event.promptCalls === 0 || event.promptCalls === 1) observation.promptCalls = event.promptCalls;
        if (typeof event.bindingChanged === "boolean") observation.bindingChanged = event.bindingChanged;
        observation.activeTools = [];
        return;
      }
      case "run.cancelled": {
        const observation = this.ensureByRunId(event, event.runId, event.agentId);
        observation.lifecycle = "terminal";
        observation.outcome = "cancelled";
        observation.completedAt = observation.completedAt ?? new Date(this.now()).toISOString();
        observation.activeTools = [];
        return;
      }
      case "run.modelConfirmed": {
        // 精确归属到该运行：只有本次运行自己的确认值才写进来（P1-4）。
        const observation = this.ensureByRunId(event, event.runId, event.agentId);
        if (typeof event.model === "string" && event.model.length > 0) observation.model = event.model;
        return;
      }
      case "permission.requested": {
        // 按**该请求自己的 runId** 定位，不按会话取首条：
        // 同会话可能有多个运行，按会话猜会把等待态挂到别人的头上（P0-4）。
        const requestId = String(event.permission.id ?? "");
        const observation = this.ensureByRunId(event, event.permission.runId, event.permission.agentId);
        if (!requestId) return;
        if (!observation.pendingApprovals.includes(requestId)) observation.pendingApprovals.push(requestId);
        observation.phase = "waiting_approval";
        this.pendingIndex.set(requestId, observation);
        return;
      }
      case "permission.resolved": {
        // 逐请求消除；该运行的最后一个等待项解决后才恢复真实阶段。
        const requestId = String(event.requestId ?? "");
        const observation = this.pendingIndex.get(requestId);
        if (!observation) return;
        this.pendingIndex.delete(requestId);
        observation.pendingApprovals = observation.pendingApprovals.filter((id) => id !== requestId);
        observation.phase = derivePhase(observation);
        return;
      }
      case "elicitation.requested": {
        // 同上：只标记请求自己的那次运行，绝不遍历全部 running。
        const requestId = String(event.elicitation.id ?? "");
        const observation = this.ensureByRunId(event, event.elicitation.runId, event.elicitation.agentId);
        if (!requestId) return;
        if (!observation.pendingInputs.includes(requestId)) observation.pendingInputs.push(requestId);
        observation.phase = derivePhase(observation);
        this.pendingIndex.set(requestId, observation);
        return;
      }
      case "elicitation.resolved": {
        const requestId = String(event.requestId ?? "");
        const observation = this.pendingIndex.get(requestId);
        if (!observation) return;
        this.pendingIndex.delete(requestId);
        observation.pendingInputs = observation.pendingInputs.filter((id) => id !== requestId);
        observation.phase = derivePhase(observation);
        return;
      }
      default:
        // 其它事件（心跳、availability、model_state）不改变进展时间。
        return;
    }
  }

  /**
   * 取记录：先按完整键匹配，匹配不到再按 runId 兜底。
   *
   * runId 在进程内唯一，终态事件可能不带 workspaceId（或带得与消息事件不同），
   * 按 runId 兜底可避免同一次运行被拆成两条记录。
   */
  private ensureByRunId(event: RuntimeEvent, runId: string, agentId: string): RunObservation {
    for (const observation of this.runs.values()) {
      if (observation.runId === runId) return observation;
    }
    return this.ensure(event, runId, agentId);
  }

  private ensure(event: RuntimeEvent, runId: string, agentId: string): RunObservation {
    const workspaceId = "workspaceId" in event && typeof event.workspaceId === "string" ? event.workspaceId : "";
    const conversationId = "conversationId" in event && typeof event.conversationId === "string"
      ? event.conversationId
      : "";
    const key = `${workspaceId}\u0000${conversationId}\u0000${runId}`;
    const existing = this.runs.get(key);
    if (existing) return existing;
    const created: RunObservation = {
      workspaceId, conversationId, agentId, runId,
      lifecycle: "running", phase: "unknown", activeTools: [],
      pendingApprovals: [] as string[], pendingInputs: [] as string[],
    };
    this.runs.set(key, created);
    return created;
  }

  /** 记录该 run 实际使用的模型（由调用方从会话快照取，不猜）。 */
  noteModel(workspaceId: string, conversationId: string, runId: string, model: string | undefined): void {
    if (!model) return;
    const observation = this.runs.get(`${workspaceId}\u0000${conversationId}\u0000${runId}`);
    if (observation) observation.model = model;
  }

  /** 生成 /api/brain/now 快照。 */
  /** 观察记录的保留上限：终态记录超过该时长即淘汰。 */
  static readonly RETAIN_MS = 24 * 60 * 60 * 1000;
  /** 记录条数硬上限：即便都在保留期内，也不无限增长。 */
  static readonly MAX_RECORDS = 2000;

  /**
   * 淘汰过期记录。
   *
   * 原实现只过滤**展示**，`runs` Map 与落盘快照都保留全部历史，
   * 长时间运行后每次 `snapshot()` 与 `persist()` 都要遍历全部记录。
   * 这里按时间窗 + 条数上限淘汰终态记录；**运行中的记录永不淘汰**。
   */
  prune(): void {
    const nowMs = this.now();
    const terminal: Array<{ key: string; endedMs: number }> = [];
    for (const [key, observation] of this.runs) {
      if (observation.lifecycle !== "terminal") continue;
      const endedMs = Date.parse(observation.completedAt ?? observation.unknownSince ?? "");
      if (!Number.isFinite(endedMs)) {
        // 没有结束时间的终态记录（重启前的残留）：用最后已知时间兜底判断，
        // 都没有就保留——它属于"重启前在跑"，须落盘让重启后能看到。
        const fallbackMs = observation.startedAt ? Date.parse(observation.startedAt) : NaN;
        if (Number.isFinite(fallbackMs) && nowMs - fallbackMs > RunObserver.RETAIN_MS) {
          this.runs.delete(key);
        }
        continue;
      }
      if (nowMs - endedMs > RunObserver.RETAIN_MS) {
        this.runs.delete(key);
        continue;
      }
      terminal.push({ key, endedMs });
    }
    // 仍超量时，优先淘汰更早结束的。
    if (this.runs.size > RunObserver.MAX_RECORDS) {
      terminal.sort((left, right) => left.endedMs - right.endedMs);
      const excess = this.runs.size - RunObserver.MAX_RECORDS;
      for (let index = 0; index < excess && index < terminal.length; index += 1) {
        this.runs.delete(terminal[index]!.key);
      }
    }
  }

  snapshot(): NowSnapshot {
    this.prune();
    const nowMs = this.now();
    const running: NowRow[] = [];
    const recentAbnormal: NowRow[] = [];
    const unknown: NowRow[] = [];
    const positions = new Map<string, number>();
    for (const observation of this.runs.values()) {
      const row = toRow(observation, nowMs);
      if (observation.lifecycle === "queued") {
        // Map insertion order is enqueue order even within a single millisecond.
        const seat = JSON.stringify([row.workspaceId, row.conversationId, row.agentId]);
        row.queuePosition = (positions.get(seat) ?? 0) + 1;
        positions.set(seat, row.queuePosition);
      }
      if (observation.lifecycle === "terminal") {
        if (observation.outcome === "unknown") unknown.push(row);
        const endedMs = observation.completedAt ? Date.parse(observation.completedAt) : NaN;
        const isAbnormal = ["failed", "cancelled", "send_unknown"].includes(observation.outcome ?? "");
        if (isAbnormal && Number.isFinite(endedMs) && nowMs - endedMs <= RECENT_WINDOW_MS) {
          recentAbnormal.push(row);
        }
        continue;
      }
      running.push(row);
    }
    const byAge = (a: NowRow, b: NowRow) => (b.elapsedSeconds ?? 0) - (a.elapsedSeconds ?? 0);
    running.sort(byAge);
    recentAbnormal.sort(byAge);
    return {
      generatedAt: new Date(nowMs).toISOString(),
      stuckAfterMs: STUCK_AFTER_MS,
      running,
      unknown,
      recentAbnormal,
    };
  }

  /** 落盘快照：重启后近 1 小时记录仍可读。 */
  persist(): void {
    if (!this.snapshotPath) return;
    this.checkGeneration();
    for (const row of this.runs.values()) validateObservation(row, this.snapshotPath);
    this.prune();
    const payload = {
      schemaVersion: 1,
      generatedAt: new Date(this.now()).toISOString(),
      runs: [...this.runs.values()],
    };
    mkdirSync(dirname(this.snapshotPath), { recursive: true });
    const temp = `${this.snapshotPath}.tmp`;
    writeFileSync(temp, JSON.stringify(payload, null, 2), "utf8");
    renameSync(temp, this.snapshotPath);
    this.generation = fileVersion(this.snapshotPath);
  }

  private generation?: string;

  private checkGeneration(): void {
    if (this.snapshotPath && fileVersion(this.snapshotPath) !== this.generation) throw dataError(this.snapshotPath);
  }

  private restore(): void {
    const file = this.snapshotPath;
    if (!file) return;
    this.generation = fileVersion(file);
    readState(file, (value) => {
      const raw = value as {
        schemaVersion: number; runs: RunObservation[];
      };
      if (raw?.schemaVersion !== 1 || !Array.isArray(raw.runs)) throw dataError(file);
      for (const observation of raw.runs) {
        validateObservation(observation, file);
        const key = `${observation.workspaceId}\u0000${observation.conversationId}\u0000${observation.runId}`;
        // 重启前仍在跑的，标为 terminal(unknown)，**不刷新 startedAt**。
        if (observation.lifecycle !== "terminal") {
          observation.lifecycle = "terminal";
          observation.outcome = observation.outcome ?? "unknown";
          observation.activeTools = [];
        }
        if (observation.outcome === "unknown") observation.unknownSince ??= new Date(this.now()).toISOString();
        if (this.runs.has(key)) throw dataError(file);
        this.runs.set(key, observation);
      }
    });
  }

  /** 按 runId 查已观察的运行（终态收尾用）。 */
  findRun(runId: string): RunObservation | undefined {
    for (const observation of this.runs.values()) {
      if (observation.runId === runId) return observation;
    }
    return undefined;
  }

  /** 测试用：当前已观察的 run 数。 */
  size(): number {
    return this.runs.size;
  }
}

function toRow(observation: RunObservation, nowMs: number): NowRow {
  const startMs = observation.startedAt ? Date.parse(observation.startedAt) : NaN;
  const endMs = observation.completedAt ? Date.parse(observation.completedAt) : NaN;
  const elapsedSeconds = !observation.unknownSince && Number.isFinite(startMs)
    ? Math.max(0, Math.round(((Number.isFinite(endMs) ? endMs : nowMs) - startMs) / 1000))
    : null;
  // 空闲基准：优先最后一次真实进展；从未有过进展时**回落到 startedAt**。
  // 否则"开工后一直没有有效进展"的运行 idleSeconds 会是 null，
  // 卡住判据永远不成立（P0-3 的反向情形）。
  const progressMs = observation.lastProgressAt
    ? Date.parse(observation.lastProgressAt)
    : (observation.startedAt ? Date.parse(observation.startedAt) : NaN);
  const idleSeconds = !observation.unknownSince && Number.isFinite(progressMs) ? Math.max(0, Math.round((nowMs - progressMs) / 1000)) : null;
  const toolRunning = observation.activeTools.length > 0;
  // A tool start can precede the permission gate; an open token is not proof of execution.
  const toolSeconds = observation.activeTools.reduce((age, tool) => {
    const started = Date.parse(tool.startedAt);
    return Number.isFinite(started) ? Math.max(age, Math.floor((nowMs - started) / 1000)) : age;
  }, 0);
  const queueEnd = observation.startedAt ?? observation.completedAt ?? observation.unknownSince;
  const stuck = observation.lifecycle === "running"
    && (!toolRunning || observation.phase === "waiting_approval")
    && observation.phase !== "waiting_input"
    && idleSeconds !== null
    && nowMs - progressMs > STUCK_AFTER_MS;
  return {
    workspaceId: observation.workspaceId,
    conversationId: observation.conversationId,
    agentId: observation.agentId,
    runId: observation.runId,
    lifecycle: observation.lifecycle,
    phase: observation.phase,
    ...(observation.unknownSince ? { unknownSince: observation.unknownSince } : {}),
    ...(observation.queuedAt ? {
      queuedAt: observation.queuedAt,
      queuedSeconds: Math.max(0, Math.floor(((queueEnd ? Date.parse(queueEnd) : nowMs) - Date.parse(observation.queuedAt)) / 1000)),
    } : {}),
    ...(toolRunning ? { toolSeconds, longTool: observation.phase !== "waiting_approval" && toolSeconds > 600 } : {}),
    elapsedSeconds,
    idleSeconds,
    stuck,
    toolRunning,
    ...(observation.model !== undefined ? { model: observation.model } : {}),
    ...(observation.startedAt !== undefined ? { startedAt: observation.startedAt } : {}),
    ...(observation.lastProgressAt !== undefined ? { lastProgressAt: observation.lastProgressAt } : {}),
    ...(observation.outcome !== undefined ? { outcome: observation.outcome } : {}),
    ...(observation.reason !== undefined ? { reason: observation.reason } : {}),
    ...(observation.reasonCode !== undefined ? { reasonCode: observation.reasonCode } : {}),
    ...(observation.promptCalls !== undefined ? { promptCalls: observation.promptCalls } : {}),
    ...(observation.bindingChanged !== undefined ? { bindingChanged: observation.bindingChanged } : {}),
    pendingApprovals: [...observation.pendingApprovals],
    pendingInputs: [...observation.pendingInputs],
  };
}

/** 这些事件没有 runId 就无法定位，缺 runId 时直接忽略。 */
const REQUIRES_RUN_ID: ReadonlySet<string> = new Set([
  "run.activity", "run.completed", "run.failed", "run.cancelled",
  "message.created", "message.updated", "run.modelConfirmed",
]);

function runKeyOf(event: RuntimeEvent): string | null {
  switch (event.type) {
    case "run.activity":
    case "run.completed":
    case "run.failed":
    case "run.cancelled":
    case "run.modelConfirmed":
      return "runId" in event ? String(event.runId) : null;
    case "message.created":
    case "message.updated": {
      // 消息事件的 runId 在 `message` 上，不在事件顶层。
      const runId = (event.message as { runId?: unknown }).runId;
      return typeof runId === "string" && runId.length > 0 ? runId : null;
    }
    default:
      return null;
  }
}

/**
 * 从等待项与工具集合推导运行的真实阶段。
 *
 * 所有等待项都解决后，不能一律回到 `model`：该运行可能还有工具在跑。
 */
function derivePhase(observation: RunObservation): RunPhase {
  if (observation.pendingApprovals.length > 0) return "waiting_approval";
  if (observation.pendingInputs.length > 0) return "waiting_input";
  if (observation.activeTools.length > 0) return "tool";
  return "model";
}

/** 观察器快照文件路径（放在数据目录下，与其它状态同级）。 */
export function observerSnapshotPath(baseDir: string): string {
  return join(baseDir, "control", "v1", "run-observations.json");
}
