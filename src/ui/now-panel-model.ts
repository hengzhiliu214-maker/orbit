import type { ChatMessage } from "../shared/types.ts";

/**
 * 现在看板前端数据模型与纯展示解析逻辑。
 *
 * 接口契约对应 `GET /api/brain/now`（见 `src/core/run-observer.ts` 与
 * `src/server/brain-door.ts`）：
 * - `running` 是全部非终态行（执行/排队/取消中混在一个数组），计数必须按
 *   `lifecycle` 分开，不能把 `running.length` 当作执行数；
 * - 等待审批/输入按行上的请求集合派生，不能按 `phase` 计数；
 * - `unknown` 单列，不是 failed/completed，也不自动重派；
 * - `pendingCards` 保留服务端 `describeCard` 的全量字段，前端不裁剪；
 * - `health` 展示后台采样/账本/日志降级事实。
 */

export type RightPanelTab = "graph" | "now" | "quota";

export function resolveRightPanelTab(stored: string | null): RightPanelTab {
  return stored === "now" || stored === "quota" ? stored : "graph";
}

export type NowRunLifecycle = "queued" | "running" | "cancelling" | "terminal";
export type NowRunPhase = "model" | "tool" | "waiting_approval" | "waiting_input" | "unknown";

export type NowRow = {
  workspaceId: string;
  conversationId: string;
  agentId: string;
  runId: string;
  lifecycle: NowRunLifecycle;
  phase: NowRunPhase;
  elapsedSeconds: number | null;
  idleSeconds: number | null;
  stuck: boolean;
  toolRunning: boolean;
  model?: string;
  startedAt?: string;
  lastProgressAt?: string;
  outcome?: string;
  reason?: string;
  /** 受控原因码（send_unknown / before_send）；不等于“肯定未执行”。 */
  reasonCode?: string;
  /** 本地 prompt 调用计数（0/1）；不是送达确认。 */
  promptCalls?: 0 | 1;
  bindingChanged?: boolean;
  /** 未解决审批/输入请求 ID；旧协议缺字段时为 undefined（显示未知，不造 0）。 */
  pendingApprovals?: string[];
  pendingInputs?: string[];
  queuedAt?: string;
  queuedSeconds?: number;
  queuePosition?: number;
  unknownSince?: string;
  toolSeconds?: number;
  longTool?: boolean;
  /** 预留给后端后续补齐的可选展示字段；未提供时由前端上下文回落解析。 */
  taskSummary?: string;
  summary?: string;
  title?: string;
  agentLabel?: string;
  workspaceName?: string;
  conversationName?: string;
};

export type NowBudgetPair = { used: number | null; limit: number | null };
export type NowPendingReason = { code: string | null; detail: string };
export type NowAcceptanceItem = { id: string; statement: string; evidence: string };
export type NowRoundRecord = {
  round: number | null;
  candidate: string | null;
  closed: string[];
  stillFailing: string[];
  recordedAt: string | null;
};
export type NowFinding = {
  id: string;
  acceptanceItemId: string | null;
  suggestedLevel: string | null;
  impact: string | null;
  evidence: string | null;
  status: string | null;
  createdAt: string | null;
};

/** 待裁定卡：保留服务端 `describeCard` 全量详情，并保留兼容顶层摘要字段。 */
export type NowPendingCard = {
  cardId: string;
  stage: string;
  status: string;
  triggeredAt: string | null;
  reasons: string[];
  rounds: NowBudgetPair;
  probes: NowBudgetPair;
  acknowledgedAt: string | null;
  acceptanceRevision: number | null;
  baseline: string | null;
  requiredItems: NowAcceptanceItem[];
  outOfScope: string[];
  roundHistory: NowRoundRecord[];
  findings: NowFinding[];
  budget: { rounds: NowBudgetPair; probes: NowBudgetPair };
  pending: {
    triggeredAt: string | null;
    reasons: NowPendingReason[];
    acknowledgedAt: string | null;
    acknowledgedBy: string | null;
  } | null;
  acknowledgedBy: string | null;
  canContinue: boolean | null;
  blockedReason: { code: string | null; message: string | null } | null;
  recheckScope: string[];
};

export type NowHealth = {
  monitor: {
    ticks: number | null;
    failures: number | null;
    lastTickAt: string | null;
    lastSuccessAt: string | null;
    degraded: boolean;
  };
  events: {
    pending: number | null;
    failures: number | null;
    overflow: number | null;
    badLines: number | null;
    blocked: boolean;
  };
  log: {
    enabled: boolean;
    writable: boolean | null;
    failures: number | null;
    lastWriteAt: string | null;
  };
};

type ApprovalEvent = {
  eventId: string; agentId: string; workspaceId: string; occurredAt: string; waitMs: number;
} & (
  | { kind: "permission.approved_by_policy"; approvedBy: "policy"; summary: string }
  | { kind: "permission.escalated_muse" | "permission.escalated_xiaozhi" }
);

export type NowSnapshot = {
  recentApprovals?: ApprovalEvent[];
  generatedAt: string;
  stuckAfterMs: number;
  running: NowRow[];
  /** 重启前未终态的观察记录，单列，不冒充执行/失败。 */
  unknown?: NowRow[];
  recentAbnormal: NowRow[];
  /** 待决卡。缺省/空数组表示没有需要 Muse 裁定的阶段。 */
  pendingCards?: NowPendingCard[];
  /** 后台采样/账本/日志健康；旧服务端可能缺省。 */
  health?: NowHealth;
};

export type NowContextLookup = {
  tones?: Record<string, Record<string, string>>;
  workspacesById: Record<string, string>;
  conversationsByWorkspace: Record<string, Record<string, string>>;
  agentsByWorkspace: Record<string, Record<string, string>>;
  taskSummaryByRunId: Record<string, string>;
};

export type NowSummary = {
  executing: number;
  queued: number;
  cancelling: number;
  stuck: number;
  /** 按请求 ID 去重；旧协议缺字段时为 null（未知，不造 0）。 */
  pendingApprovalRequests: number | null;
  pendingInputRequests: number | null;
  pendingCards: number;
  unknown: number;
  recentAbnormal: number;
};

const VALID_LIFECYCLES: ReadonlySet<string> = new Set(["queued", "running", "cancelling", "terminal"]);
const VALID_PHASES: ReadonlySet<string> = new Set(["model", "tool", "waiting_approval", "waiting_input", "unknown"]);
const DEFAULT_STUCK_AFTER_MS = 300_000;
const SUMMARY_MAX_CHARS = 72;

/** 超过该时长没有成功快照即视为数据已过期（本地秒数冻结）。 */
export const NOW_STALE_AFTER_MS = 15_000;
/** 单次实时快照请求的截止时间；挂起后自动中止并允许手动刷新立即恢复。 */
export const NOW_FETCH_TIMEOUT_MS = 10_000;

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNullableString(value: unknown): string | null {
  return asNonEmptyString(value) ?? null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** 部分运行时把通道和型号编码成 JSON 数组 ID；仅在看板展示时展开。 */
function nowModelLabel(value: unknown): string | undefined {
  if (typeof value === "string") {
    const id = value.trim();
    if (!id.startsWith("[")) return id || undefined;
    try {
      value = JSON.parse(id);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(value) || !value.length) return undefined;
  const parts = value.map(asNonEmptyString);
  return parts.includes(undefined) ? undefined : parts.join("/");
}

function asNullableSeconds(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

function normalizeNowRow(raw: unknown): NowRow | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const runId = asNonEmptyString(record.runId);
  if (!runId) return null;
  const workspaceId = typeof record.workspaceId === "string" ? record.workspaceId : "";
  const conversationId = typeof record.conversationId === "string" ? record.conversationId : "";
  const agentId = typeof record.agentId === "string" ? record.agentId : "";
  const lifecycle = typeof record.lifecycle === "string" && VALID_LIFECYCLES.has(record.lifecycle)
    ? (record.lifecycle as NowRunLifecycle)
    : "running";
  const phase = typeof record.phase === "string" && VALID_PHASES.has(record.phase)
    ? (record.phase as NowRunPhase)
    : "unknown";
  const row: NowRow = {
    workspaceId,
    conversationId,
    agentId,
    runId,
    lifecycle,
    phase,
    elapsedSeconds: asNullableSeconds(record.elapsedSeconds),
    idleSeconds: asNullableSeconds(record.idleSeconds),
    stuck: record.stuck === true,
    toolRunning: record.toolRunning === true,
  };
  const model = nowModelLabel(record.model);
  if (model) row.model = model;
  const startedAt = asNonEmptyString(record.startedAt);
  if (startedAt) row.startedAt = startedAt;
  const lastProgressAt = asNonEmptyString(record.lastProgressAt);
  if (lastProgressAt) row.lastProgressAt = lastProgressAt;
  const outcome = asNonEmptyString(record.outcome);
  if (outcome) row.outcome = outcome;
  const reason = asNonEmptyString(record.reason);
  if (reason) row.reason = reason;
  const reasonCode = asNonEmptyString(record.reasonCode);
  if (reasonCode) row.reasonCode = reasonCode;
  if (record.promptCalls === 0 || record.promptCalls === 1) row.promptCalls = record.promptCalls;
  if (typeof record.bindingChanged === "boolean") row.bindingChanged = record.bindingChanged;
  if (Array.isArray(record.pendingApprovals)) row.pendingApprovals = asStringArray(record.pendingApprovals);
  if (Array.isArray(record.pendingInputs)) row.pendingInputs = asStringArray(record.pendingInputs);
  const queuedAt = asNonEmptyString(record.queuedAt);
  if (queuedAt) row.queuedAt = queuedAt;
  if (asNullableSeconds(record.queuedSeconds) !== null) row.queuedSeconds = asNullableSeconds(record.queuedSeconds)!;
  const queuePosition = asFiniteNumber(record.queuePosition);
  if (queuePosition !== null && queuePosition >= 1) row.queuePosition = Math.round(queuePosition);
  const unknownSince = asNonEmptyString(record.unknownSince);
  if (unknownSince) row.unknownSince = unknownSince;
  if (asNullableSeconds(record.toolSeconds) !== null) row.toolSeconds = asNullableSeconds(record.toolSeconds)!;
  if (typeof record.longTool === "boolean") row.longTool = record.longTool;
  const taskSummary = asNonEmptyString(record.taskSummary);
  if (taskSummary) row.taskSummary = taskSummary;
  const summary = asNonEmptyString(record.summary);
  if (summary) row.summary = summary;
  const title = asNonEmptyString(record.title);
  if (title) row.title = title;
  const agentLabel = asNonEmptyString(record.agentLabel) ?? asNonEmptyString(record.agentName);
  if (agentLabel) row.agentLabel = agentLabel;
  const workspaceName = asNonEmptyString(record.workspaceName);
  if (workspaceName) row.workspaceName = workspaceName;
  const conversationName = asNonEmptyString(record.conversationName);
  if (conversationName) row.conversationName = conversationName;
  return row;
}

function normalizeHealth(raw: unknown): NowHealth | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const monitor = (record.monitor ?? {}) as Record<string, unknown>;
  const events = (record.events ?? {}) as Record<string, unknown>;
  const log = (record.log ?? {}) as Record<string, unknown>;
  return {
    monitor: {
      ticks: asFiniteNumber(monitor.ticks),
      failures: asFiniteNumber(monitor.failures),
      lastTickAt: asNullableString(monitor.lastTickAt),
      lastSuccessAt: asNullableString(monitor.lastSuccessAt),
      degraded: monitor.degraded === true,
    },
    events: {
      pending: asFiniteNumber(events.pending),
      failures: asFiniteNumber(events.failures),
      overflow: asFiniteNumber(events.overflow),
      badLines: asFiniteNumber(events.badLines),
      blocked: events.blocked === true,
    },
    log: {
      enabled: log.enabled === true,
      writable: typeof log.writable === "boolean" ? log.writable : null,
      failures: asFiniteNumber(log.failures),
      lastWriteAt: asNullableString(log.lastWriteAt),
    },
  };
}

/** 容错解析 `/api/brain/now` 响应，防止缺字段或异常结构导致界面崩溃。 */
export function normalizeNowSnapshot(raw: unknown): NowSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.running) || !Array.isArray(record.recentAbnormal)) return null;
  const generatedAt = asNonEmptyString(record.generatedAt) ?? new Date().toISOString();
  const stuckAfterMs = typeof record.stuckAfterMs === "number" && Number.isFinite(record.stuckAfterMs) && record.stuckAfterMs > 0
    ? record.stuckAfterMs
    : DEFAULT_STUCK_AFTER_MS;
  const running = record.running.map(normalizeNowRow).filter((row): row is NowRow => row !== null);
  const unknown = Array.isArray(record.unknown)
    ? record.unknown.map(normalizeNowRow).filter((row): row is NowRow => row !== null)
    : [];
  const recentAbnormal = record.recentAbnormal.map(normalizeNowRow).filter((row): row is NowRow => row !== null);
  const pendingCards = Array.isArray(record.pendingCards)
    ? record.pendingCards.map(normalizePendingCard).filter((card): card is NowPendingCard => card !== null)
    : [];
  const recentApprovals = Array.isArray(record.recentApprovals)
    ? record.recentApprovals.filter((item): item is ApprovalEvent =>
        ((item?.kind === "permission.approved_by_policy" && item.approvedBy === "policy" && !!asNonEmptyString(item.summary))
          || item?.kind === "permission.escalated_muse" || item?.kind === "permission.escalated_xiaozhi")
        && [item.eventId, item.agentId, item.workspaceId, item.occurredAt].every(asNonEmptyString)
        && Number.isFinite(item.waitMs) && item.waitMs >= 0).slice(0, 5)
    : [];
  const health = normalizeHealth(record.health);
  return {
    generatedAt,
    stuckAfterMs,
    running,
    unknown,
    recentAbnormal,
    pendingCards,
    ...(recentApprovals.length ? { recentApprovals } : {}),
    ...(health ? { health } : {}),
  };
}

function normalizeBudgetPair(value: unknown): NowBudgetPair {
  const bag = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    used: asFiniteNumber(bag.used),
    limit: asFiniteNumber(bag.limit),
  };
}

function normalizePendingReasons(value: unknown): NowPendingReason[] {
  if (!Array.isArray(value)) return [];
  const reasons: NowPendingReason[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const detail = asNonEmptyString(item);
      if (detail) reasons.push({ code: null, detail });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const code = asNonEmptyString(record.code) ?? null;
    const detail = asNonEmptyString(record.detail) ?? asNonEmptyString(record.message) ?? asNonEmptyString(record.code);
    if (detail || code) reasons.push({ code, detail: detail ?? code ?? "" });
  }
  return reasons;
}

/** 归一化一张待决卡；保留服务端所有已有详情字段，缺关键身份返回 null（不猜）。 */
function normalizePendingCard(raw: unknown): NowPendingCard | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const cardId = asNonEmptyString(record.cardId) ?? asNonEmptyString(record.stage);
  const stage = asNonEmptyString(record.stage) ?? cardId;
  if (!stage || !cardId) return null;
  const budgetRecord = (record.budget && typeof record.budget === "object" ? record.budget : {}) as Record<string, unknown>;
  // 兼容旧投影：顶层 rounds/probes 是预算；服务端全量里 rounds 是历史数组。
  const rounds = normalizeBudgetPair(budgetRecord.rounds ?? (Array.isArray(record.rounds) ? undefined : record.rounds));
  const probes = normalizeBudgetPair(budgetRecord.probes ?? record.probes);
  const pendingRecord = record.pending && typeof record.pending === "object"
    ? record.pending as Record<string, unknown>
    : null;
  const pendingReasons = normalizePendingReasons(pendingRecord?.reasons ?? record.reasons);
  const triggeredAt = asNullableString(pendingRecord?.triggeredAt ?? record.triggeredAt);
  const acknowledgedAt = asNullableString(pendingRecord?.acknowledgedAt ?? record.acknowledgedAt);
  const acknowledgedBy = asNullableString(pendingRecord?.acknowledgedBy ?? record.acknowledgedBy);
  const reasons = pendingReasons.map((reason) => reason.detail);
  const itemsRaw = Array.isArray(record.requiredItems) ? record.requiredItems : [];
  const requiredItems: NowAcceptanceItem[] = [];
  for (const item of itemsRaw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    requiredItems.push({
      id: typeof row.id === "string" ? row.id : "",
      statement: typeof row.statement === "string" ? row.statement : "",
      evidence: typeof row.evidence === "string" ? row.evidence : "",
    });
  }
  const roundHistory: NowRoundRecord[] = [];
  if (Array.isArray(record.rounds)) {
    for (const item of record.rounds) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      roundHistory.push({
        round: asFiniteNumber(row.round),
        candidate: asNullableString(row.candidate),
        closed: asStringArray(row.closed),
        stillFailing: asStringArray(row.stillFailing),
        recordedAt: asNullableString(row.recordedAt),
      });
    }
  }
  const findings: NowFinding[] = [];
  if (Array.isArray(record.findings)) {
    for (const item of record.findings) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      findings.push({
        id: typeof row.id === "string" ? row.id : "",
        acceptanceItemId: asNullableString(row.acceptanceItemId),
        suggestedLevel: asNullableString(row.suggestedLevel),
        impact: typeof row.impact === "string" ? row.impact : null,
        evidence: typeof row.evidence === "string" ? row.evidence : null,
        status: asNullableString(row.status),
        createdAt: asNullableString(row.createdAt),
      });
    }
  }
  const blockedRaw = record.blockedReason && typeof record.blockedReason === "object"
    ? record.blockedReason as Record<string, unknown>
    : null;
  const pendingInfo = pendingRecord || triggeredAt || acknowledgedAt || reasons.length > 0
    ? { triggeredAt, reasons: pendingReasons, acknowledgedAt, acknowledgedBy }
    : null;
  return {
    cardId,
    stage,
    status: asNonEmptyString(record.status) ?? "decision_required",
    triggeredAt,
    reasons,
    rounds,
    probes,
    acknowledgedAt,
    acceptanceRevision: asFiniteNumber(record.acceptanceRevision),
    baseline: asNullableString(record.baseline),
    requiredItems,
    outOfScope: asStringArray(record.outOfScope),
    roundHistory,
    findings,
    budget: { rounds, probes },
    pending: pendingInfo,
    acknowledgedBy,
    canContinue: typeof record.canContinue === "boolean" ? record.canContinue : null,
    blockedReason: blockedRaw
      ? { code: asNullableString(blockedRaw.code), message: asNullableString(blockedRaw.message) }
      : null,
    recheckScope: asStringArray(record.recheckScope),
  };
}

/**
 * 计算界面实时展示秒数：
 * - 在两次 5 秒轮询之间，活跃行按本地时钟递增；
 * - 每次 5 秒轮询返回后以服务端快照重新校准；
 * - 数据已过期、轮询失败或终态行不得继续本地递增（active=false）。
 */
export function computeLiveSeconds(
  baseSeconds: number | null,
  receivedAtMs: number,
  nowMs: number,
  active: boolean,
): number | null {
  if (baseSeconds === null || !Number.isFinite(baseSeconds)) return null;
  const clampedBase = Math.max(0, Math.round(baseSeconds));
  if (!active) return clampedBase;
  const deltaSeconds = Math.max(0, Math.floor((nowMs - receivedAtMs) / 1000));
  return clampedBase + deltaSeconds;
}

export function resolveNowFreshness(
  receivedAtMs: number | null,
  nowMs: number,
  staleAfterMs: number = NOW_STALE_AFTER_MS,
  consecutiveFailures: number = 0,
): { ageMs: number | null; ageSeconds: number | null; stale: boolean; live: boolean } {
  if (receivedAtMs === null || !Number.isFinite(receivedAtMs)) {
    return { ageMs: null, ageSeconds: null, stale: false, live: false };
  }
  const ageMs = Math.max(0, nowMs - receivedAtMs);
  const stale = ageMs > staleAfterMs;
  return {
    ageMs,
    ageSeconds: Math.floor(ageMs / 1000),
    stale,
    live: !stale && consecutiveFailures <= 0,
  };
}

/** 单份快照的互斥计数与分责计数。等待项按请求 ID 去重，不按 phase 计数。 */
export function deriveNowSummary(snapshot: NowSnapshot | null): NowSummary {
  const rows = snapshot?.running ?? [];
  const executing = rows.filter((row) => row.lifecycle === "running").length;
  const queued = rows.filter((row) => row.lifecycle === "queued").length;
  const cancelling = rows.filter((row) => row.lifecycle === "cancelling").length;
  const stuck = rows.filter((row) => row.stuck).length;
  const allHaveRequestSets = rows.every((row) => Array.isArray(row.pendingApprovals) && Array.isArray(row.pendingInputs));
  let pendingApprovalRequests: number | null = null;
  let pendingInputRequests: number | null = null;
  if (allHaveRequestSets) {
    const approvals = new Set<string>();
    const inputs = new Set<string>();
    for (const row of rows) {
      for (const id of row.pendingApprovals ?? []) approvals.add(id);
      for (const id of row.pendingInputs ?? []) inputs.add(id);
    }
    pendingApprovalRequests = approvals.size;
    pendingInputRequests = inputs.size;
  }
  return {
    executing,
    queued,
    cancelling,
    stuck,
    pendingApprovalRequests,
    pendingInputRequests,
    pendingCards: snapshot?.pendingCards?.length ?? 0,
    unknown: snapshot?.unknown?.length ?? 0,
    recentAbnormal: snapshot?.recentAbnormal?.length ?? 0,
  };
}

/** 展示排序：卡住置顶；其次待人处理（有待审批/输入请求）；取消中与排队单列其后。 */
export function sortNowRows(rows: readonly NowRow[]): NowRow[] {
  const priority = (row: NowRow): number => {
    if (row.stuck) return 0;
    if ((row.pendingApprovals?.length ?? 0) > 0 || (row.pendingInputs?.length ?? 0) > 0) return 1;
    if (row.lifecycle === "cancelling") return 2;
    if (row.lifecycle === "queued") return 3;
    return 4;
  };
  return rows
    .map((row, index) => ({ row, index, rank: priority(row) }))
    .sort((left, right) => {
      if (left.rank !== right.rank) return left.rank - right.rank;
      if (left.row.lifecycle === "queued" && right.row.lifecycle === "queued") {
        const leftPos = left.row.queuePosition ?? Number.MAX_SAFE_INTEGER;
        const rightPos = right.row.queuePosition ?? Number.MAX_SAFE_INTEGER;
        if (leftPos !== rightPos) return leftPos - rightPos;
        return left.index - right.index;
      }
      const elapsedDiff = (right.row.elapsedSeconds ?? -1) - (left.row.elapsedSeconds ?? -1);
      if (elapsedDiff !== 0) return elapsedDiff;
      return left.index - right.index;
    })
    .map((item) => item.row);
}

export function formatNowDocumentTitle(snapshot: NowSnapshot | null): string {
  if (!snapshot) return "Orbit";
  const summary = deriveNowSummary(snapshot);
  const parts: string[] = [];
  if (summary.stuck > 0) parts.push(`卡住 ${summary.stuck}`);
  if (summary.pendingApprovalRequests || summary.pendingInputRequests) {
    parts.push(`等你 ${(summary.pendingApprovalRequests ?? 0) + (summary.pendingInputRequests ?? 0)}`);
  }
  if (summary.pendingCards > 0) parts.push(`待裁定 ${summary.pendingCards}`);
  if (summary.unknown > 0) parts.push(`待核 ${summary.unknown}`);
  return parts.length > 0 ? `（${parts.join(" · ")}）Orbit` : "Orbit";
}

export function formatNowDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}时${String(minutes).padStart(2, "0")}分`;
  if (minutes > 0) return `${minutes}分${String(secs).padStart(2, "0")}秒`;
  return `${secs}秒`;
}

export function formatIdleDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "暂无活动";
  return formatNowDuration(seconds);
}

export function formatClockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatStuckThreshold(stuckAfterMs: number): string {
  const seconds = Math.max(1, Math.round(stuckAfterMs / 1000));
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
  if (seconds > 60) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${seconds} 秒`;
}

export function stripAssignmentPrefix(text: string): string {
  const trimmed = text.trim();
  const stripped = trimmed.replace(/^@[^\s:：]+[:：]\s*/, "").trim();
  return stripped.length > 0 ? stripped : trimmed;
}

function summarizeText(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
  if (!firstLine) return "";
  const cleaned = stripAssignmentPrefix(firstLine).replace(/\s+/g, " ").trim();
  if (cleaned.length <= SUMMARY_MAX_CHARS) return cleaned;
  return `${cleaned.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}

/** 从当前会话消息提取每条执行记录的任务摘要（优先父消息首行，其次当前计划步）。 */
export function extractTaskSummaryFromMessages(messages: readonly ChatMessage[]): Record<string, string> {
  const byId = new Map<string, ChatMessage>();
  for (const message of messages) {
    byId.set(message.id, message);
  }
  const result: Record<string, string> = {};
  for (const message of messages) {
    if (!message.runId) continue;
    let summary = "";
    if (message.parentMessageId) {
      const parent = byId.get(message.parentMessageId);
      if (parent?.content) summary = summarizeText(parent.content);
    }
    if (!summary && message.plan?.format === "items") {
      const activeStep = message.plan.entries.find((entry) => entry.status === "in_progress");
      if (activeStep?.content) summary = summarizeText(activeStep.content);
    }
    if (summary) result[message.runId] = summary;
  }
  return result;
}

/** 席位名称：只按工作区+席位查找；绝不在缺失时借用其他工作区的同名席位。 */
export function resolveSeatLabel(row: Pick<NowRow, "agentId" | "workspaceId" | "agentLabel">, lookup: NowContextLookup): string {
  if (row.agentLabel) return row.agentLabel;
  if (row.agentId === "supervisor") return "监工";
  const fromWorkspace = row.workspaceId ? lookup.agentsByWorkspace[row.workspaceId]?.[row.agentId] : undefined;
  if (fromWorkspace) return fromWorkspace;
  return row.agentId ? `${row.agentId}（名称待加载）` : "未知席位";
}

export function resolveWorkspaceLabel(row: NowRow, lookup: NowContextLookup): string {
  if (row.workspaceName) return row.workspaceName;
  if (row.workspaceId && lookup.workspacesById[row.workspaceId]) {
    return lookup.workspacesById[row.workspaceId];
  }
  return row.workspaceId || "未归属工作区";
}

export function resolveTaskSummary(row: NowRow, lookup: NowContextLookup): string {
  const direct = row.taskSummary ?? row.summary ?? row.title;
  if (direct) return summarizeText(direct) || direct;
  const fromMessages = lookup.taskSummaryByRunId[row.runId];
  if (fromMessages) return fromMessages;
  const fromConversation = row.conversationName
    ?? (row.workspaceId && row.conversationId
      ? lookup.conversationsByWorkspace[row.workspaceId]?.[row.conversationId]
      : undefined);
  if (fromConversation && fromConversation.trim().length > 0) {
    return summarizeText(fromConversation) || fromConversation.trim();
  }
  return "未命名任务";
}

export function resolvePhaseBadge(row: NowRow): { label: string; tone: "active" | "tool" | "warning" | "muted" } {
  if (row.lifecycle === "queued") return { label: "排队中", tone: "muted" };
  if (row.lifecycle === "cancelling") return { label: "取消中", tone: "warning" };
  if (row.phase === "waiting_approval") return { label: "等待审批", tone: "warning" };
  if (row.phase === "waiting_input") return { label: "等待输入", tone: "warning" };
  if (row.toolRunning || row.phase === "tool") return { label: "工具执行中", tone: "tool" };
  if (row.phase === "model") return { label: "模型输出中", tone: "active" };
  return { label: "执行中", tone: "active" };
}

export function resolveOutcomeBadge(
  outcome: string | undefined,
  reasonCode?: string,
): { label: string; tone: "error" | "warning" | "muted" } {
  if (outcome === "unknown") return { label: "重启待核", tone: "muted" };
  if (outcome === "send_unknown") return { label: "结果待核", tone: "warning" };
  if (outcome === "failed" && reasonCode === "before_send") return { label: "发送前中止", tone: "warning" };
  if (outcome === "failed") return { label: "已失败", tone: "error" };
  if (outcome === "cancelled") return { label: "已取消", tone: "warning" };
  return { label: "异常结束", tone: "muted" };
}

/** 失败行的结构化发送事实：reasonCode/promptCalls/bindingChanged（缺失不猜）。 */
export function describeSendFacts(row: NowRow): string[] {
  const facts: string[] = [];
  if (row.reasonCode) facts.push(`原因码 ${row.reasonCode}`);
  if (row.promptCalls !== undefined) facts.push(`本地 prompt 调用 ${row.promptCalls} 次`);
  if (row.bindingChanged !== undefined) facts.push(row.bindingChanged ? "会话绑定已变化" : "会话绑定未变");
  return facts;
}

/** failed 外壳的语义边界说明：不把 failed 解释成肯定未执行，也不提供自动重派。 */
export function describeFailureBoundary(row: NowRow): string {
  if (row.reasonCode === "before_send" && row.promptCalls === 0) {
    return "可核实未调用本地 prompt；不代表对方未收到任何字节，也不自动重派。";
  }
  if (row.outcome === "send_unknown" || row.reasonCode === "send_unknown" || row.promptCalls === 1) {
    return "已进入或可能已进入本地 prompt 调用；外部效果未知，需人工核对，不自动重派。";
  }
  return "失败是兼容外壳，不等于任务肯定未执行；请结合原因码核对，不自动重派。";
}

export function formatBudgetPair(pair: NowBudgetPair): string {
  const used = pair.used === null ? "未上报" : String(pair.used);
  const limit = pair.limit === null ? "未上报" : String(pair.limit);
  return `${used}/${limit}`;
}

export type NowAttemptedLookups = {
  workspaceIds: ReadonlySet<string>;
  agentKeys: ReadonlySet<string>;
  conversationKeys: ReadonlySet<string>;
};

export function findMissingLookupTargets(
  rows: readonly NowRow[],
  lookup: NowContextLookup,
  attempted: NowAttemptedLookups,
): {
  missingWorkspaceIds: string[];
  agentWorkspaceIds: string[];
  agentKeys: string[];
  conversationWorkspaceIds: string[];
  conversationKeys: string[];
} {
  const missingWorkspaceIds = new Set<string>();
  const agentWorkspaceIds = new Set<string>();
  const agentKeys = new Set<string>();
  const conversationWorkspaceIds = new Set<string>();
  const conversationKeys = new Set<string>();

  for (const row of rows) {
    if (!row.workspaceId) continue;
    if (!row.workspaceName && !lookup.workspacesById[row.workspaceId] && !attempted.workspaceIds.has(row.workspaceId)) {
      missingWorkspaceIds.add(row.workspaceId);
    }
    const agentKey = `${row.workspaceId}:${row.agentId}`;
    if (
      !row.agentLabel
      && row.agentId
      && row.agentId !== "supervisor"
      && !lookup.agentsByWorkspace[row.workspaceId]?.[row.agentId]
      && !attempted.agentKeys.has(agentKey)
    ) {
      agentWorkspaceIds.add(row.workspaceId);
      agentKeys.add(agentKey);
    }
    const convKey = `${row.workspaceId}:${row.conversationId}`;
    if (
      row.conversationId
      && !row.taskSummary
      && !row.summary
      && !row.title
      && !row.conversationName
      && !lookup.taskSummaryByRunId[row.runId]
      && !lookup.conversationsByWorkspace[row.workspaceId]?.[row.conversationId]
      && !attempted.conversationKeys.has(convKey)
    ) {
      conversationWorkspaceIds.add(row.workspaceId);
      conversationKeys.add(convKey);
    }
  }

  return {
    missingWorkspaceIds: [...missingWorkspaceIds],
    agentWorkspaceIds: [...agentWorkspaceIds],
    agentKeys: [...agentKeys],
    conversationWorkspaceIds: [...conversationWorkspaceIds],
    conversationKeys: [...conversationKeys],
  };
}
