import type { IncomingMessage, ServerResponse } from "node:http";

import type { ServiceLog } from "./service-log.ts";
import { brainEventsPath, BrainEventLog, StallReporter } from "../core/brain-event-log.ts";
import { collectEvidence } from "../core/brain-evidence.ts";
import { DispatchRegistry, dispatchRegistryPath, performDispatch, type DispatchRequest, type DispatchReservation, type DispatchReceipt } from "../core/brain-dispatch.ts";
import type { PreflightInput } from "../core/brain-preflight.ts";
import { observerSnapshotPath, RunObserver } from "../core/run-observer.ts";
import {
  canContinue, GateCardStore, GateService, gateCardsPath, probeLimit, roundLimit, usedProbes,
} from "../core/gate-card.ts";
import type { FindingLevel, GateDecision } from "../core/gate-card.ts";
import type { AgentConfig, ChatMessage } from "../shared/types.ts";

/**
 * 大脑正门 v1：四个端点，全部只绑本地（沿用服务端既有 Host 校验）。
 *
 * 范围严格限定为工单四件：结构化派活、预检硬拦、运行观察、事件账本+证据。
 * 终止闸自动化不在本版。
 */

export type BrainDoorDeps = {
  /** 数据目录（`~/.orbit`）。 */
  baseDir: string;
  /** 工作区是否存在与它的根路径。 */
  getWorkspace: (workspaceId: string) => { id: string; path: string } | null;
  /** 会话是否存在。 */
  hasConversation: (workspaceId: string, conversationId: string) => boolean;
  /** 席位配置列表。 */
  listAgents: (workspaceId: string) => AgentConfig[];
  /** 席位首选模型与当前可选模型列表。 */
  modelFacts: (workspaceId: string, agentId: string) => { preferredModelId: string | null; choices: string[] };
  /** runtime 可用性。 */
  runtimeAvailable: (kind: string) => boolean;
  /** 版本事实：拿不到的返回 null，绝不猜。 */
  versions: (runtimeKind: string) => Promise<{ orbitBuildId: string | null; adapterVersion: string | null; cliVersion: string | null }>;
  /** 建会话（conversationId 为空时）。 */
  createConversation: (workspaceId: string, name: string) => { id: string };
  /** 派活：写用户消息 + 入队，返回 runId。不走 @ 解析。 */
  reconcile?: (intent: DispatchReceipt) => { runId: string; conversationId: string } | undefined;
  dispatchRun: (args: DispatchReservation & {
    workspaceId: string;
    conversationId: string;
    agentId: string;
    content: string;
    approvalMode: "ask" | "full-access";
  }) => { runId: string };
  /** 运行观察器（与事件总线接线由调用方负责）。 */
  observer: RunObserver;
  /** 事件账本。 */
  eventLog: BrainEventLog;
  serviceLog?: ServiceLog;
};

export type BrainDoor = {
  handle: (req: IncomingMessage, url: URL, res: ServerResponse, sendJson: SendJson) => Promise<boolean>;
  /** 供服务端在事件总线上调用。 */
  observeEvent: (event: unknown) => void;
  /** 立即采样一次（启动基线）。 */
  sample: () => void;
  /** 停止定时采样。 */
  stop: () => void;
};

/** 采样间隔：足够快以便及时发现卡住，又不至于刷事件。 */
const MONITOR_INTERVAL_MS = 5_000;

type SendJson = (res: ServerResponse, status: number, body: unknown) => void;

export function createBrainDoor(deps: BrainDoorDeps): BrainDoor {
  const registry = new DispatchRegistry(dispatchRegistryPath(deps.baseDir));
  const stallReporter = new StallReporter(deps.eventLog);
  const gateStore = new GateCardStore(gateCardsPath(deps.baseDir));
  const gateService = new GateService(gateStore);
  const monitorState = { ticks: 0, failures: 0, lastTickAt: "", lastSuccessAt: "", degraded: false };
  // A lifecycle write (e.g. ready) can fail between ticks, and a later
  // successful write must not silently erase the outstanding recovery.
  let recoveredLogFailures = 0;
  const health = () => {
    const log = deps.serviceLog?.health();
    const logDegraded = log && (!log.writable || log.failures > recoveredLogFailures);
    return {
      monitor: { ...monitorState, degraded: monitorState.degraded || !!logDegraded },
      events: deps.eventLog.health(),
      log: log ? { enabled: true, ...log } : { enabled: false },
    };
  };

  /** 到线时**先落盘已由 service 完成**，这里只负责写事件（含剩哪项/证据/要决定什么）。 */
  const emitGateEvent = (card: import("../core/gate-card.ts").GateCard, reasons: Array<{ code: string; detail: string }>): void => {
    deps.eventLog.record({
      decisionIndex: card.decisions.length,
      kind: "gate.decision_required",
      occurredAt: new Date().toISOString(),
      workspaceId: "",
      conversationId: "",
      agentId: "",
      runId: card.acceptance.stage,
      reasonCode: reasons.map((reason) => reason.code).join(","),
      source: "runtime",
      // 摘要放 reasonCode；详细内容由 GET 卡接口读取，避免事件体膨胀。
    });
  };

  const handle = async (req: IncomingMessage, url: URL, res: ServerResponse, sendJson: SendJson): Promise<boolean> => {
    const { pathname } = url;
    if (!pathname.startsWith("/api/brain/")) return false;

    if (pathname === "/api/brain/health" && req.method === "GET") {
      sendJson(res, 200, health());
      return true;
    }

    // 1) 结构化派活
    if (pathname === "/api/brain/dispatch" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (body === null) {
        sendJson(res, 400, { ok: false, message: "请求体必须是合法 JSON" });
        return true;
      }
      const outcome = await performDispatch(body, {
        registry,
        buildPreflight: async (request) => {
          const input = currentFacts(deps, request, gateStore);
          if ("error" in input) return input;
          return { ...input, versions: await deps.versions(input.runtime?.kind ?? "") };
        },
        recheck: (request, input) => {
          const current = currentFacts(deps, request, gateStore);
          if ("error" in current) return current;
          if (current.runtime?.kind !== input.runtime?.kind) return { error: "[GATE_SEAT_CHANGED] 席位运行时已变化" };
          return { ...current, versions: input.versions };
        },
        reconcile: deps.reconcile,
        dispatch: async (request, reservation) => {
          const conversationId = request.conversationId
            ?? deps.createConversation(request.workspaceId, titleFrom(request.content)).id;
          const { runId } = deps.dispatchRun({
            ...reservation,
            workspaceId: request.workspaceId,
            conversationId,
            agentId: request.agentId,
            content: request.content,
            approvalMode: request.approvalMode ?? "ask",
          });
          return { runId, conversationId };
        },
      });
      switch (outcome.kind) {
        case "invalid":
          sendJson(res, 400, { ok: false, message: outcome.reason });
          return true;
        case "conflict":
          sendJson(res, 409, {
            ok: false, reasonCode: "IDEMPOTENCY_CONFLICT",
            message: outcome.reason, operationId: outcome.existingOperationId,
          });
          return true;
        case "ok": {
          const receipt = outcome.receipt;
          // 预检不过 → 422；其余按受理语义返回。绝不把 blocked 写成 200。
          // 闸门拒绝属于**约定的业务拒绝**（422），不是服务端错误（500）：
          //   - GATE_*：未裁定或增量用尽；
          //   - STAGE_CLOSED：阶段已关闭（P1-3：调用方不应按服务故障处理）。
          if (receipt.status === "unknown" || receipt.status === "receipt_pending" || receipt.status === "unavailable") {
            sendJson(res, receipt.status === "unavailable" ? 503 : 409, { ok: false, reasonCode: receipt.status.toUpperCase(), receipt });
            return true;
          }
          const reasonText = receipt.reason ?? "";
          const gateBlocked = receipt.status === "failed"
            && (reasonText.startsWith("[GATE_") || reasonText.startsWith("[STAGE_CLOSED]"));
          const status = receipt.status === "blocked" || gateBlocked
            ? 422
            : receipt.status === "failed" ? 500 : 200;
          sendJson(res, status, { ok: receipt.status !== "blocked" && receipt.status !== "failed", receipt });
          return true;
        }
      }
    }

    // 2) 现在看板：**只读**。
    //    卡住/恢复的事件转换由服务端定时采样负责（见 startMonitor）。
    //    GET 只读快照，所以关掉看板、只轮询 events 也能收到卡住通知（P0-5）。
    if (pathname === "/api/brain/now" && req.method === "GET") {
      try {
        const snapshot = deps.observer.snapshot();
        sendJson(res, 200, {
          ...snapshot, pendingCards: gateStore.pending().map(describeCard), health: health(),
          recentApprovals: deps.eventLog.recentApprovals(),
        });
      } catch {
        sendJson(res, 503, { ok: false, reasonCode: "SNAPSHOT_UNAVAILABLE", health: health() });
      }
      return true;
    }

    // 3) 事件账本增量读
    if (pathname === "/api/brain/events" && req.method === "GET") {
      // 游标优先级：sinceSequence（单调序号，推荐）> since（ISO，兼容）。
      const sinceSequenceRaw = url.searchParams.get("sinceSequence");
      const sinceRaw = url.searchParams.get("since");
      const sinceSequence = sinceSequenceRaw !== null && /^\d+$/.test(sinceSequenceRaw.trim())
        ? Number(sinceSequenceRaw.trim())
        : undefined;
      const since = sinceSequence !== undefined ? sinceSequence : (sinceRaw ?? undefined);
      let result;
      try { result = deps.eventLog.read(since); }
      catch {
        sendJson(res, 503, { ok: false, reasonCode: "EVENTS_UNAVAILABLE", health: health() });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        since: sinceRaw ?? null,
        sinceSequence: sinceSequence ?? null,
        nextSince: result.nextSince,
        nextSequence: result.nextSequence,
        events: result.events,
        badLines: result.badLines,
        empty: result.empty,
      });
      return true;
    }

    // 4) 证据采集
    if (pathname === "/api/brain/evidence" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (body === null || typeof body !== "object") {
        sendJson(res, 400, { ok: false, message: "请求体必须是合法 JSON 对象" });
        return true;
      }
      const record = body as Record<string, unknown>;
      const workspaceId = typeof record.workspaceId === "string" ? record.workspaceId.trim() : "";
      const repoPathRaw = typeof record.repoPath === "string" ? record.repoPath.trim() : "";
      let target = repoPathRaw;
      if (!target && workspaceId) {
        const workspace = deps.getWorkspace(workspaceId);
        if (!workspace) {
          sendJson(res, 404, { ok: false, message: "工作区不存在" });
          return true;
        }
        target = workspace.path;
      }
      if (!target) {
        sendJson(res, 400, { ok: false, message: "必须提供 workspaceId 或 repoPath" });
        return true;
      }
      const bundle = await collectEvidence(target);
      sendJson(res, 200, { ok: true, evidence: bundle });
      return true;
    }

    // ---------- 终止闸：待裁定卡 ----------

    // 建卡
    if (pathname === "/api/brain/gate/cards" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (body === null || typeof body !== "object") {
        sendJson(res, 400, { ok: false, message: "请求体必须是合法 JSON 对象" });
        return true;
      }
      const record = body as Record<string, unknown>;
      if (typeof record.stage !== "string" || !Array.isArray(record.items)
        || (record.roundLimit !== undefined && typeof record.roundLimit !== "number")
        || (record.adjacencyProbeLimit !== undefined && typeof record.adjacencyProbeLimit !== "number")) {
        sendJson(res, 400, { ok: false, message: "验收线或额度类型错误" });
        return true;
      }
      const result = gateService.create({
        stage: String(record.stage ?? ""),
        baseline: String(record.baseline ?? ""),
        items: Array.isArray(record.items) ? record.items as never : [],
        outOfScope: Array.isArray(record.outOfScope) ? record.outOfScope.map(String) : [],
        ...(typeof record.roundLimit === "number" ? { roundLimit: record.roundLimit } : {}),
        ...(typeof record.adjacencyProbeLimit === "number" ? { adjacencyProbeLimit: record.adjacencyProbeLimit } : {}),
      });
      sendGateResult(res, sendJson, result, 200);
      return true;
    }

    // 列卡 / 列待决
    if (pathname === "/api/brain/gate/cards" && req.method === "GET") {
      const onlyPending = url.searchParams.get("pending") === "1";
      const cards = onlyPending ? gateStore.pending() : gateStore.list();
      sendJson(res, 200, { ok: true, cards: cards.map(describeCard) });
      return true;
    }

    // 读卡
    const cardMatch = pathname.match(/^\/api\/brain\/gate\/cards\/([^/]+)$/);
    if (cardMatch && req.method === "GET") {
      const card = gateStore.get(decodeURIComponent(cardMatch[1]!));
      if (!card) {
        sendJson(res, 404, { ok: false, message: "卡不存在" });
        return true;
      }
      sendJson(res, 200, { ok: true, card: describeCard(card) });
      return true;
    }

    // 登记轮次 / 发现 / 探针 / 签收 / 裁定
    const actionMatch = pathname.match(/^\/api\/brain\/gate\/cards\/([^/]+)\/(rounds|findings|probes|ack|decisions)$/);
    if (actionMatch && req.method === "POST") {
      const stage = decodeURIComponent(actionMatch[1]!);
      const action = actionMatch[2]!;
      const body = await readJsonBody(req);
      if (body === null || typeof body !== "object") {
        sendJson(res, 400, { ok: false, message: "请求体必须是合法 JSON 对象" });
        return true;
      }
      const record = body as Record<string, unknown>;
      let result;
      if (action === "rounds") {
        result = gateService.recordRound(stage, {
          candidate: String(record.candidate ?? ""),
          closed: Array.isArray(record.closed) ? record.closed.map(String) : [],
          stillFailing: Array.isArray(record.stillFailing) ? record.stillFailing.map(String) : [],
        });
      } else if (action === "findings") {
        result = gateService.recordFinding(stage, {
          id: String(record.id ?? ""),
          acceptanceItemId: record.acceptanceItemId === null || record.acceptanceItemId === undefined
            ? null
            : String(record.acceptanceItemId),
          suggestedLevel: record.suggestedLevel as FindingLevel,
          impact: String(record.impact ?? ""),
          evidence: String(record.evidence ?? ""),
        });
      } else if (action === "probes") {
        result = gateService.recordProbe(stage, {
          id: String(record.id ?? ""),
          purpose: String(record.purpose ?? ""),
          ...(record.counted !== undefined ? { counted: Boolean(record.counted) } : {}),
        });
      } else if (action === "ack") {
        result = gateService.acknowledge(stage, String(record.by ?? "muse"));
      } else {
        result = gateService.decide(stage, record as unknown as GateDecision);
      }
      if (result.ok && result.triggered) emitGateEvent(result.card, result.triggered);
      sendGateResult(res, sendJson, result, 200);
      return true;
    }

    sendJson(res, 404, { ok: false, message: "未知的大脑正门端点" });
    return true;
  };

  /**
   * 定时采样：把"卡住/恢复"转换成持久事件。
   *
   * 不依赖任何 GET 读取——看板关着、只消费事件流时同样能收到通知。
   * 一次异常进入只登记一次；恢复或进入终态时关闭该状态并写一次 recovered。
   */
  const longTools = new Set<string>();
  const sampleRuns = (): void => {
    const snapshot = deps.observer.snapshot();
    const active = new Set(snapshot.running.map((row) => row.runId));
    for (const id of longTools) if (!active.has(id)) longTools.delete(id);
    for (const row of snapshot.running) {
      if (!row.longTool) longTools.delete(row.runId);
      else if (!longTools.has(row.runId) && deps.eventLog.record({
        kind: "run.long_tool", source: "observer", occurredAt: snapshot.generatedAt,
        workspaceId: row.workspaceId, conversationId: row.conversationId, agentId: row.agentId,
        runId: row.runId, reasonCode: "tool_over_600s",
      })) longTools.add(row.runId);
      if (row.stuck) stallReporter.noteStuck(row);
      else stallReporter.noteRecovered(row);
    }
    // 已不在运行中的行（完成/失败/取消）：关闭其停滞状态，写一次 recovered。
    for (const runId of stallReporter.tracked()) {
      if (active.has(runId)) continue;
      const ended = deps.observer.findRun(runId);
      if (ended) stallReporter.noteRecovered(ended);
      else stallReporter.forget(runId);
    }
  };

  // One reminder per unacknowledged decision, including across a clean restart.
  const reminded = new Set<string>();
  const reminderKey = (stage: string, index: number) => JSON.stringify([stage, index]);
  let restored = false;
  const remind = () => {
    for (const card of gateStore.pending()) {
      const decision = card.decisions.at(-1);
      if (!decision || decision.acknowledgedAt || Date.now() - Date.parse(decision.triggeredAt) < 900_000) continue;
      if (!restored) {
        for (const event of deps.eventLog.read().events) {
          if (event.kind === "gate.decision_required" && event.reasonCode === "remind" && event.decisionIndex) {
            reminded.add(reminderKey(event.runId, event.decisionIndex));
          }
        }
        restored = true;
      }
      const key = reminderKey(card.cardId, card.decisions.length);
      if (reminded.has(key)) continue;
      if (deps.eventLog.record({
        kind: "gate.decision_required", occurredAt: new Date().toISOString(), source: "observer",
        runId: card.cardId, workspaceId: "", conversationId: "", agentId: "",
        reasonCode: "remind", decisionIndex: card.decisions.length,
      })) reminded.add(key);
    }
  };

  const sample = (): void => {
    monitorState.ticks++;
    monitorState.lastTickAt = new Date().toISOString();
    let failed = false;
    const fault = (code: "events_failed" | "sample_failed" | "snapshot_failed" | "reminder_failed") => {
      failed = true;
      monitorState.failures++;
      if (!monitorState.degraded || !deps.serviceLog?.health().writable) deps.serviceLog?.write(code);
    };
    try { deps.eventLog.flush(); } catch { fault("events_failed"); }
    try { sampleRuns(); } catch { fault("sample_failed"); }
    try { deps.observer.persist(); } catch { fault("snapshot_failed"); }
    try { remind(); } catch { fault("reminder_failed"); }
    const events = deps.eventLog.health();
    if (events.pending || events.blocked) fault("events_failed");
    const log = deps.serviceLog;
    if (log) {
      if (!failed && (monitorState.degraded || log.health().failures > recoveredLogFailures)) {
        log.write("monitor_recovered");
      } else if (!failed || log.health().writable) {
        // Do not replace a failed fault write with a successful open.
        log.probe();
      }
      const state = log.health();
      if (!state.writable) {
        monitorState.failures++;
        failed = true;
      } else if (!failed) {
        recoveredLogFailures = state.failures;
      }
    }
    if (!failed) monitorState.lastSuccessAt = monitorState.lastTickAt;
    monitorState.degraded = failed;
  };

  // The timer and the startup call share the same exception boundary.
  const tick = () => {
    try { sample(); }
    catch {
      monitorState.degraded = true;
      monitorState.failures++;
      deps.serviceLog?.write("sample_failed");
    }
  };
  const monitor = setInterval(tick, MONITOR_INTERVAL_MS);
  // 后台定时器不阻止进程退出。
  if (typeof monitor.unref === "function") monitor.unref();

  return {
    handle,
    observeEvent: (event) => {
      try { deps.observer.observe(event as never); }
      catch { deps.serviceLog?.write("observer_failed"); }
    },
    /** 立即采样一次（服务端启动时调用，保证基线）。 */
    sample: tick,
    stop: () => clearInterval(monitor),
  };
}

/** 卡片的对外投影：加上额度余量与续派结论，前端不必自己算。 */
function describeCard(card: import("../core/gate-card.ts").GateCard) {
  const gate = canContinue(card);
  const lastDecision = card.decisions.at(-1);
  return {
    cardId: card.cardId,
    status: card.status,
    stage: card.acceptance.stage,
    acceptanceRevision: card.acceptance.revision,
    baseline: card.acceptance.baseline,
    requiredItems: card.acceptance.items,
    outOfScope: card.acceptance.outOfScope,
    rounds: card.rounds,
    findings: card.findings,
    budget: {
      rounds: { used: card.rounds.length, limit: roundLimit(card) },
      probes: { used: usedProbes(card), limit: probeLimit(card) },
    },
    pending: card.status === "decision_required"
      ? {
          triggeredAt: lastDecision?.triggeredAt ?? null,
          reasons: lastDecision?.reasons ?? [],
          acknowledgedAt: lastDecision?.acknowledgedAt ?? null,
          acknowledgedBy: lastDecision?.acknowledgedBy ?? null,
        }
      : null,
    /** 是否允许该阶段下一轮续派（未裁定即 false）。 */
    canContinue: gate.allowed,
    ...(gate.allowed ? {} : { blockedReason: { code: gate.reasonCode, message: gate.message } }),
    recheckScope: card.recheckScope,
  };
}

/** 统一返回形态：成功给卡，失败给明确机器码（含额度耗尽）。 */
function sendGateResult(
  res: ServerResponse,
  sendJson: SendJson,
  result:
    | { ok: true; card: import("../core/gate-card.ts").GateCard; triggered?: Array<{ code: string; detail: string }> }
    | { ok: false; reasonCode: string; message: string },
  successStatus: number,
): void {
  if (!result.ok) {
    // 额度/未裁定一类属于契约冲突，用 409；其余 400。
    const status = result.reasonCode.includes("EXHAUSTED") || result.reasonCode.includes("GATE") ? 409 : 400;
    sendJson(res, status, { ok: false, reasonCode: result.reasonCode, message: result.message });
    return;
  }
  sendJson(res, successStatus, {
    ok: true,
    card: describeCard(result.card),
    ...(result.triggered ? { triggered: result.triggered } : {}),
  });
}

/** Read again after version discovery; no await between this check and intent + enqueue. */
function currentFacts(
  deps: BrainDoorDeps,
  request: DispatchRequest,
  gateStore: GateCardStore,
): PreflightInput | { error: string } {
  const workspace = deps.getWorkspace(request.workspaceId);
  if (!workspace) return { error: "工作区不存在" };
  // 终止闸：显式关联阶段且该阶段未裁定时，**只拦这一阶段**的续派。
  // 不关联 stage 的普通派活完全不受影响；在跑任务不会被取消。
  if (request.stage) {
    const card = gateStore.get(request.stage);
    if (card) {
      const gate = canContinue(card);
      if (!gate.allowed) {
        return { error: `[${gate.reasonCode}] ${gate.message}` };
      }
    }
  }
  if (request.conversationId && !deps.hasConversation(request.workspaceId, request.conversationId)) {
    return { error: "会话不存在" };
  }
  const agents = deps.listAgents(request.workspaceId);
  const seat = agents.find((agent) => agent.id === request.agentId);
  const modelFacts = deps.modelFacts(request.workspaceId, request.agentId);

  return {
    seat: seat ? { agentId: seat.id, enabled: seat.enabled } : null,
    runtime: seat ? { kind: seat.runtime, available: deps.runtimeAvailable(seat.runtime) } : null,
    model: modelFacts,
    requiredFiles: request.requiredFiles ?? [],
    workspacePath: workspace.path,
    versions: {},
  };
}

function titleFrom(content: string): string {
  const firstLine = content.split("\n")[0]?.trim() ?? "";
  return firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine || "新会话";
}

async function readJsonBody(req: IncomingMessage): Promise<unknown | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > 1024 * 1024) return null;
    chunks.push(buffer);
  }
  if (total === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

/** 便捷构造：路径常量，供服务端初始化时使用。 */
export function brainPaths(baseDir: string) {
  return {
    events: brainEventsPath(baseDir),
    observations: observerSnapshotPath(baseDir),
    registry: dispatchRegistryPath(baseDir),
  };
}

export type { ChatMessage };
