import type {
  AgentActivityEvent,
  AgentCommand,
  AgentElicitationRequest,
  AgentId,
  AgentModelStateSnapshot,
  AgentPermissionRequest,
  AgentStatus,
  ApprovalMode,
  ElicitationResponse,
  MessageAttachment,
  PendingElicitation,
  PendingPermission,
  PermissionDecision,
  RunResult,
  RuntimeEvent,
} from "../shared/types.ts";
import { isAgentRunCancelledError, type AgentRuntime } from "./agent-runtime.ts";
import { approvalSummary, workspaceScope, type ApprovalFacts } from "./approval-policy.ts";
import { approvalRef, type BrainEventLog } from "./brain-event-log.ts";
import { buildPermissionInput } from "./acp-runtime.ts";
import { redactStringWithFragments } from "./body-redaction.ts";
import { containsPrivateRoutingContext, sanitizeAgentVisibleReply } from "./agent-prompt.ts";
import type { DeliveryGuardResult } from "./run-outcome.ts";
import { isCleanFinalAnswer } from "./claude-output-detector.ts";
import { hasFormAnswer, interactionAborts, type InteractionAbortReason } from "../shared/interaction-outcome.ts";
import { EventBus } from "./event-bus.ts";
import type { SessionStore } from "./session-store.ts";

/**
 * 协议字段：schema/请求结构里的类型与路由元数据，永远不参与正文替换
 * （否则 `"type":"string"` 之类会被误删）。
 */
const PROTOCOL_FIELD_KEYS = new Set([
  "type", "format", "enum", "const", "oneOf", "anyOf", "allOf", "$ref", "$id",
  "mode", "method", "schema", "id", "runId", "sessionId", "toolCallId", "elicitationId",
  "url", "mimeType", "kind",
]);




function jsonEscapedForms(body: string): string[] {
  const forms = new Set<string>();
  // 逐层编码：rawInput 里正文可能被 **多层 JSON** 包裹
  // （`description` 本身是 JSON 字符串时，换行先是 `\n`，再被外层
  //  序列化成 `\\n`）。每层都用 JSON 规则整体转义一次，逐层登记。
  let current = body;
  for (let layer = 0; layer < MAX_ESCAPE_LAYERS; layer += 1) {
    let next: string;
    try {
      next = JSON.stringify(current).slice(1, -1);
    } catch {
      break;
    }
    if (next === current) break;
    forms.add(next);
    current = next;
  }
  return [...forms];
}



/** 该结构上"被替换区间"的位置列表（按字段名）。 */
function redactedRanges(value: unknown): Array<[number, number]> {
  if (typeof value !== "object" || value === null) return [];
  const raw = (value as { inputRedactedRanges?: unknown }).inputRedactedRanges;
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is [number, number] =>
    Array.isArray(entry) && entry.length === 2
    && typeof entry[0] === "number" && typeof entry[1] === "number");
}

/** 扫描文本，返回每个占位符的位置区间。 */
function locatePlaceholderRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let index = text.indexOf(REJECTED_PLACEHOLDER);
  while (index >= 0) {
    ranges.push([index, index + REJECTED_PLACEHOLDER.length]);
    index = text.indexOf(REJECTED_PLACEHOLDER, index + REJECTED_PLACEHOLDER.length);
  }
  return ranges;
}

function redactedFieldNames(value: unknown): Set<string> {
  if (typeof value !== "object" || value === null) return new Set();
  const raw = (value as { inputRedactedFields?: unknown }).inputRedactedFields;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((entry): entry is string => typeof entry === "string"));
}


/** 该结构上标记为"确实被格式化截断"的字段名集合。 */
function truncatedFieldNames(value: unknown): Set<string> {
  if (typeof value !== "object" || value === null) return new Set();
  const raw = (value as { inputTruncatedFields?: unknown }).inputTruncatedFields;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((entry): entry is string => typeof entry === "string"));
}

/** formatValue 的截断窗口长度（与 acp-runtime 一致：497 + "..."）。 */
const TRUNCATION_WINDOW = 500;

/** 候选后缀去重：完全相同只留一份。 */
function dedupeLongest(values: string[]): string[] {
  const seen = new Map<string, number>();
  const out: string[] = [];
  for (const value of values) {
    const key = `${value.length}:${value}`;
    const hits = seen.get(key) ?? 0;
    if (hits >= 2) continue;
    seen.set(key, hits + 1);
    out.push(value);
  }
  return out;
}

/** 正文在 rawInput 里可能被几层 JSON 包裹（供无原始输入兜底截断前缀使用）。 */
const MAX_ESCAPE_LAYERS = 4;

/**
 * 替换「被格式化截断的正文副本」。结构性判据：
 *  - 字段总长恰好等于截断窗口；
 *  - 字段以省略号结尾；
 *  - 去掉省略号后的末尾是正文的真前缀，且正文在该前缀之后仍有余量。
 * 只替换属于正文的那一段，保留字段其它内容。
 */
function replaceTruncatedPrefix(
  text: string,
  body: string,
  placeholder: string,
  replacedRanges: Array<[number, number]>,
): string {
  // 只在**已被证实含有正文副本**的字段上调用（双事实：截断过、清洗命中过）。
  // 判据是**位置**：残留必须与某个"已被替换的副本区间"相邻——
  // 也就是说，它确实是被切开的那段副本的续片，而不是字段里另一处
  // 恰好与正文开头相同的正常文本（B35.2）。
  if (body.length < 3 || replacedRanges.length === 0) return text;
  for (const candidate of [body, ...jsonEscapedForms(body)]) {
    if (candidate.length < 3) continue;
    if (text.length !== TRUNCATION_WINDOW) continue;
    if (!text.endsWith("...") && !text.endsWith("…")) continue;
    const ellipsis = text.endsWith("...") ? "..." : "…";
    const head = text.slice(0, text.length - ellipsis.length);
    // 可从这些位置起算残留：紧跟某个已替换区间的末尾。
    for (let length = Math.min(head.length, candidate.length); length >= 3; length -= 1) {
      const start = head.length - length;
      const tail = head.slice(start);
      if (candidate.indexOf(tail) < 0) continue;
      // 残留必须**紧邻**某个已替换区间：副本被切成两半，一半被替换、
      // 另一半残留在截断处。两种相邻关系都算：
      //   残留起点 == 区间末尾（副本在前、残留在后）；
      //   残留终点 == 区间起点（残留在前、副本在后）。
      // 三种相邻关系：
      //   残留起点 == 区间末尾（副本在前、残留在后）；
      //   残留终点 == 区间起点（残留在前、副本在后）；
      //   残留起点 == 区间起点（副本被截断砍掉，残留正好落在副本原位）。
      // 第三种（残留落在副本原位）只在**副本没被替换**时成立：
      // 副本若已整段替换，字段里必然有它的占位符，紧跟其后的同前缀文本
      // 属于另一段内容（B37.6），不是续片。
      const placeholderPresent = head.includes(placeholder);
      const adjacent = replacedRanges.some(([from, to]) =>
        start === to
        || head.length === from
        || (start === from && !placeholderPresent));
      if (!adjacent) continue;
      return `${head.slice(0, start)}${placeholder}`;
    }
  }
  return text;
}

/** 达到该长度视为「整条正文/整行」，允许在字段内部按子串替换。 */
const WHOLE_BODY_MIN_LENGTH = 8;

/**
 * 从会话配置快照里取**本次已确认**的模型。
 *
 * 只有 `currentValueSource === "session"` 才是 runtime 真实回报的会话模型；
 * 探针值（probe）只代表"可选"，不是本次运行用的模型。取不到返回 null，
 * 调用方保持 unknown，绝不代填。
 */
function confirmedModelOf(snapshot: unknown): string | null {
  if (typeof snapshot !== "object" || snapshot === null) return null;
  const record = snapshot as { currentValue?: unknown; currentValueSource?: unknown };
  if (record.currentValueSource !== "session") return null;
  const value = record.currentValue;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * 把一条活动映射成**只含运行形状、不含正文**的观察事件。
 *
 * 交付守卫要求正文先缓冲、判定通过才放出；但工具开始/结束与进展时间是
 * 运行状态而非正文，缓冲它们会让长工具在结算前对看板完全不可见，
 * 从而被误判成"没有工具、已卡住"（P0-3）。这里只透出：
 *   - 类型（tool.started / tool.completed / tool.failed / plan.* / status）
 *   - 工具关联 id（token 化前的原始 toolCallId，仅用于同一运行内配对）
 *   - 时间戳
 * **不透出** input / summary / title / plan 正文 / 错误原文 / 输出正文。
 */
function toRunObservationMeta(
  activity: AgentActivityEvent,
  _runId: string,
  _agentId: string,
): AgentActivityEvent | null {
  const timestamp = activity.timestamp;
  switch (activity.type) {
    case "tool.started":
      return { type: "tool.started", name: safeToolName(activity.name), ...(activity.toolCallId ? { toolCallId: activity.toolCallId } : {}), timestamp };
    case "tool.completed":
      return { type: "tool.completed", name: safeToolName(activity.name), ...(activity.toolCallId ? { toolCallId: activity.toolCallId } : {}), timestamp };
    case "tool.failed":
      // 不带 summary：那是工具输出摘要，可能含正文。
      return { type: "tool.failed", name: safeToolName(activity.name), ...(activity.toolCallId ? { toolCallId: activity.toolCallId } : {}), timestamp };
    case "plan.updated":
    case "plan.removed":
      // 不带 plan 正文，只表示"计划有变化"这一事实。
      return activity.type === "plan.updated"
        ? { type: "plan.updated", plan: { format: "items", entries: [] }, timestamp }
        : { type: "plan.removed", planId: "", timestamp };
    case "status":
      // 状态文本由模型产生，可能是正文，**不透出**；但它确实是一次有效进展。
      return { type: "status", text: "", timestamp };
    default:
      // process.text / error 都含正文或原文，一律走缓冲通道。
      return null;
  }
}

/** 工具名只保留短标识，避免把长参数误当名字。 */
function safeToolName(name: string): string {
  return typeof name === "string" ? name.slice(0, 64) : "";
}

/** 出口清洗时替换被拒正文的占位文本。 */
const REJECTED_PLACEHOLDER = "［内容未交付］";

/**
 * 模型快照桥（issue #142）：运行开始前读最近快照（池复用捷径补发偏好用），
 * runtime 返回或切换模型后回写。由服务层提供，写穿到 workspace 级存储。
 */
export type AgentModelStateBridge = {
  load(agentId: AgentId): AgentModelStateSnapshot | undefined;
  update(snapshot: AgentModelStateSnapshot): void;
};

export type AgentSessionOptions = {
  id: AgentId;
  label: string;
  cwd: string;
  runtime: AgentRuntime;
  eventBus: EventBus;
  quietWindowMs?: number;
  sessionStore: SessionStore;
  conversationId: string;
  /** Workspace scope for events; optional for standalone unit-test callers. */
  workspaceId?: string;
  interactionTimeoutMs?: number;
  approvalLog?: BrainEventLog;
  preferredModelId?: string;
  preferredReasoningValue?: string;
  preferredMode?: string;
  modelState?: AgentModelStateBridge;
};

type ActiveRun = {
  runId: string;
  cancellationRequested?: boolean;
  settling?: boolean;
  abort?: { reason: InteractionAbortReason; question?: string };
  child: {
    kill: () => void;
    pid: number;
    interrupt: () => void;
  };
};

type PendingPermissionState = {
  permission: PendingPermission;
  resolve: (decision: PermissionDecision) => void;
  reminders: NodeJS.Timeout[];
  timer: NodeJS.Timeout;
};

type PendingElicitationState = {
  elicitation: PendingElicitation;
  resolve: (response: ElicitationResponse) => void;
  timer: NodeJS.Timeout;
};

/** 员工 runtime 会话最近一次通告的斜杠命令快照（issue #160）。 */
type SessionCommands = {
  sessionId: string;
  commands: readonly AgentCommand[];
};

const DEFAULT_INTERACTION_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * 探测写回命令时使用的会话哨兵（issue #160 收尾）：主动探测用临时会话，拿
 * 不到员工正式会话的 ID；正式会话落定后 reconcileCommands 按 ID 不匹配自然
 * 使其失效，命令由正式会话重新通告。
 */
const PROBED_COMMANDS_SESSION_ID = "__probe__";

export class AgentSession {
  private status: AgentStatus = "stopped";
  private activeRun: ActiveRun | null = null;
  private readonly pendingPermissionStates = new Map<string, PendingPermissionState>();
  private readonly pendingElicitationStates = new Map<string, PendingElicitationState>();
  private elicitationCount = 0;
  private runCount = 0;
  /** 首选模型可在会话运行期间更新（issue #153），下一次运行开始时生效。 */
  private preferredModelId?: string;
  private preferredReasoningValue?: string;
  private preferredMode?: string;
  /** 斜杠命令缓存（issue #160）：只存内存，命令属于活的后端会话，不落盘。 */
  private sessionCommands: SessionCommands | null = null;

  constructor(private readonly options: AgentSessionOptions) {
    this.preferredModelId = options.preferredModelId;
    this.preferredReasoningValue = options.preferredReasoningValue;
    this.preferredMode = options.preferredMode;
  }

  /**
   * 更新首选模式或模型。只改内存中的偏好，不重启会话、不中断当前运行：
   * 偏好在每次运行开始时惰性应用，因此新值从下一次运行开始生效。
   */
  setPreferredMode(value?: string): void {
    this.preferredMode = value?.trim() || undefined;
  }

  setPreferredModelId(preferredModelId?: string): void {
    this.preferredModelId = preferredModelId?.trim() || undefined;
  }

  /** 更新首选思考强度。语义同 setPreferredModelId：只改内存偏好，下一次运行生效。 */
  setPreferredReasoningValue(preferredReasoningValue?: string): void {
    this.preferredReasoningValue = preferredReasoningValue?.trim() || undefined;
  }

  preferredReasoning(): string | undefined {
    return this.preferredReasoningValue;
  }

  preferredModel(): string | undefined {
    return this.preferredModelId;
  }

  /** 本轮判定前缓冲的活动（含 plan / 工具摘要 / 状态 / process.text）。 */
  private pendingActivities: AgentActivityEvent[] = [];
  /** 被交付守卫拒绝的交付内容（按来源标记，不是按长度猜）。 */
  private rejectedTexts: string[] = [];
  /**
   * 本轮已产生的正文，**按消息归并**：同一 messageId 的多个分块拼成该消息的
   * 完整正文。直接首尾拼接会跨消息产生假片段，分成独立消息又会让整段匹配失败。
   */
  private producedBodyGroups = new Map<string, string>();
  /** 当前仍在追加的分块组（无 messageId 时判断是否属于同一条消息）。 */
  private openProducedGroup: string | null = null;
  /** 本轮所有原始分块（用于匹配"单块副本"）。 */
  private producedBodyChunks: string[] = [];
  /** 本轮过程说明文本（说明在前、正文在后的形态也要拦）。 */
  private producedProcessTexts: string[] = [];
  /** 本轮诊断文本（不是正文，不参与正文组归并，但同样要拦其副本）。 */
  private producedDiagnostics: string[] = [];
  /** 本轮已处理（已作答/已结算）的交互请求 ID：重发时跳过。 */
  private processedInteractive = new Set<string>();
  /** 审批请求的原始 rawInput（内部使用，绝不外发）。 */
  private permissionRawInputs = new Map<string, unknown>();
  /** 本轮已发布的交互请求（判定后按同一 ID 重发清洗版）。 */
  private publishedInteractive: Array<
    | { kind: "elicitation"; payload: PendingElicitation }
    | { kind: "permission"; payload: PendingPermission }
  > = [];

  /** 之前各轮（含重试前那一轮）已产生的正文副本，同样要拦。 */
  private previousRoundsText: string[] = [];

  /**
   * 记录已产生正文。同一 messageId 的多个分块要**拼接成该消息的完整正文**
   * （分成独立消息会让整段匹配失败，副本仍会泄出）。
   * runtime 未提供 messageId 时，按「同一轮连续分块」归并到当前消息。
   */
  private recordProducedOutput(text: string, messageId?: string): void {
    this.producedBodyChunks.push(text);
    const key = messageId ?? "__current__";
    const existing = this.producedBodyGroups.get(key);
    if (existing !== undefined) {
      // 同一 messageId：拼接分块。
      this.producedBodyGroups.set(key, existing + text);
      this.openProducedGroup = key;
      return;
    }
    // 没有 messageId 的续块：只有在**上一次也是无 id** 时才并入上一组。
    // 有 id 的分块永远是独立一条消息——不同 messageId 绝不能拼进同一片段，
    // 否则片段会跨消息边界，正文副本反而匹配不到、正常文本反而被误删。
    // 无 messageId 的续块：并入**上一组**（不论上一组是否有 id）。
    // 它是上一条消息的继续（同一段输出被拆成多块），不是新消息；
    // 拆开会让"首块 7 字符 + 续块"这种正文永远凑不出可匹配的片段。
    const openKey = this.openProducedGroup;
    if (key === "__current__" && openKey !== null
      && this.producedBodyGroups.has(openKey)) {
      this.producedBodyGroups.set(openKey, (this.producedBodyGroups.get(openKey) ?? "") + text);
      return;
    }
    this.producedBodyGroups.set(key, text);
    this.openProducedGroup = key;
  }

  private producedBodyText(): string {
    return [...this.producedBodyGroups.values()].join("");
  }


  /**
   * 判定后重发时用当前完整正文快照从原始 `rawInput` 重建审批 `input`。
   *
   * 只要产生处把原始 `rawInput` 存进了 `permissionRawInputs`，就一律在原件的
   * 字段真实值层重新清洗 → 序列化 → 截断，不再对已序列化/已截断的文本做增量
   * 猜字节或二次否决（B35.1/B37.4/B37.5/B38.1/B38.2/B51.1/B51.4/B51.7/B51.10）。
   */
  private refreshTruncationFacts<T>(value: T): { value: T; rebuiltFromSource: boolean } {
    if (typeof value !== "object" || value === null) return { value, rebuiltFromSource: false };
    const record = value as Record<string, unknown>;
    const rawSource = this.permissionRawInputs.get(String(record.id ?? ""));
    if (rawSource === undefined) return { value, rebuiltFromSource: false };
    const fragments = this.producedBodyFragments();
    const rebuilt = buildPermissionInput(rawSource, fragments);
    const next: Record<string, unknown> = { ...record };
    if (rebuilt.input !== undefined) next.input = rebuilt.input;
    if (rebuilt.redacted) {
      next.inputRedactedFields = ["input"];
      const rebuiltRanges = locatePlaceholderRanges(rebuilt.input);
      if (rebuiltRanges.length > 0) next.inputRedactedRanges = rebuiltRanges;
      else delete next.inputRedactedRanges;
      next.inputRedactedCount = rebuilt.redactedCount;
    } else {
      delete next.inputRedactedFields;
      delete next.inputRedactedRanges;
      delete next.inputRedactedCount;
    }
    if (rebuilt.truncated) next.inputTruncatedFields = ["input"];
    else delete next.inputTruncatedFields;
    delete next.inputRedactedSpans;
    return { value: next as T, rebuiltFromSource: true };
  }

  /** 判定后重发交互请求的清洗版（同一 ID，前端按 ID 覆盖）。 */
  private republishInteractiveRedacted(): void {
    for (const entry of this.publishedInteractive.splice(0)) {
      if (entry.kind === "elicitation") {
        const safe = this.redactDeepAgainstProducedBody(entry.payload);
        // 后端 pending 同步为清洗后的版本：前端与后端必须一致，
        // 且同一条待处理项仍可用原 ID 处理（不清空、不失效）。
        const pending = this.pendingElicitationStates.get(safe.id);
        // 只有**仍待处理**的请求才重发：它在前端还显示着首版旧文字，需要覆盖。
        // 已处理/已过期的请求在前端已经消失，再发一次会凭空造出一条
        // 无法处理的待办（原请求早已 resolved），等于失效 pending。
        // 已处理（用户已作答 / 已过期结算）的请求不重发：processedInteractive
        // 记录本轮的终态，避免"处理与判定并发"时仍把它再发一次。
        if (!pending || this.processedInteractive.has(safe.id)) continue;
        pending.elicitation = safe;
        this.publish({
          type: "elicitation.requested",
          conversationId: this.options.conversationId,
          elicitation: safe,
        });
      } else {
        // 重发前用当前完整正文快照从原始 rawInput 重建 input，
        // 其它纯字符串字段（title / locations）照常按最新正文清洗。
        const { value: refreshed, rebuiltFromSource } = this.refreshTruncationFacts(entry.payload);
        const safe = this.redactDeepAgainstProducedBody(
          refreshed,
          rebuiltFromSource ? new Set(["input"]) : undefined,
        );
        const pending = this.pendingPermissionStates.get(safe.id);
        if (!pending || this.processedInteractive.has(safe.id)) continue;
        pending.permission = safe;
        this.publish({
          type: "permission.requested",
          conversationId: this.options.conversationId,
          permission: safe,
        });
      }
    }
  }

  /** 本轮可归档的正文文本（正式正文 + 过程说明），供重试后拦截副本。 */
  private roundBodyTexts(): string[] {
    return [...this.producedBodyGroupTexts(), ...this.producedProcessTexts]
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
  }

  /** 按消息归并后的正文片段（每条消息一条）。 */
  private producedBodyGroupTexts(): string[] {
    return [...this.producedBodyGroups.values()];
  }

  /**
   * 旁路清洗：**按来源标记**，不猜长度。
   *
   * 只有「被交付守卫拒绝的那份正文」被记进 rejectedTexts；出口处只替换这些
   * 精确片段。正常交互的 id / runId / URL / 合法字段一律不碰——按长度猜
   * 会误伤（把 id 换成占位，前端清不掉弹窗）且漏掉短文本。
   */
  /**
   * 源头脱敏：只替换与本轮**已产生正文**精确相同的片段（不是长度猜测）。
   *
   * 三条约束（否则会误删正常字段）：
   *  1. 快照按**消息边界**保留：每条流式消息单独记录，再做整段/整行匹配，
   *     不再把消息直接首尾拼接（拼接会跨消息产生假片段，也会丢边界导致漏匹配）；
   *  2. 只替换已知正文片段的**完整出现**（前后是文本边界），不做任意子串替换；
   *  3. 协议字段（schema 的 type / format / enum 等）一律不碰。
   */
  private redactAgainstProducedBody(request: AgentElicitationRequest): AgentElicitationRequest {
    return this.redactDeepAgainstProducedBody(request);
  }

  /**
   * 本轮已产生正文的真实片段集合（按消息边界保留，不混入预转义形态）：
   * 每条流式消息 + 连续消息后缀 + 每条消息内的非空行 + 分块/诊断/过程/上轮正文。
   */
  private producedBodyFragments(): string[] {
    const fragments = new Set<string>();
    const messages = this.producedBodyGroupTexts();
    // 连续短消息的拼接片段：正文有时由**多段**短消息断续组成（`> a` + `bcd`
    // + `efg`），单条甚至两条都凑不出可匹配的片段。
    // 规则：把每一段连续"短于阈值"的消息合并成一个片段；
    // 参与合并的段一旦达到阈值就结束当前合并段（避免造出跨长消息的伪片段）。
    // 同时维护**多个候选后缀**（从每一段边界开始累积）：正文可能由任意连续
    // 若干条消息组成，只保留一个从首条开始的累积段会拼不出真正的那一段
    // （独立长消息之后的 `> TOK` + `EN…` 就属于这种，B41.1/B41.2）。
    // 段间分隔（换行/空格）必须原样保留，不能逐段 trim。
    let suffixes: string[] = [];
    for (const message of messages) {
      if (!message) continue;
      const isBlank = message.trim().length === 0;
      if (isBlank && suffixes.length === 0) continue;  // 前导空白忽略
      // 该消息自身开启一个新候选后缀。
      const next: string[] = [message];
      for (const suffix of suffixes) {
        const joined = suffix + message;
        next.push(joined);
        fragments.add(joined.trim());
      }
      // 长消息本身也登记一份（供"只复制了前半段"的副本使用）。
      if (message.trim().length >= WHOLE_BODY_MIN_LENGTH) fragments.add(message.trim());
      suffixes = next;
      // 不能按条数裁剪候选：正文可能跨越很多条消息，砍掉旧起点会让
      // 完整正文永远拼不出来（B42.2）。只对**重复内容**去重，并限制
      // 单条候选的长度（超出截断窗口的部分不可能是副本）。
      // 候选**保留完整内容**：按长度裁尾会砍掉正文尾部，短尾（`ZX`）就
      // 永远清洗不到（B43.1/B43.2）。数量天然有界（= 已到达的消息条数），
      // 只按内容去重。
      suffixes = dedupeLongest(suffixes);
    }
    for (const message of messages) {
      const value = message.trim();
      if (value) fragments.add(value);
      for (const line of message.split("\n")) {
        const lineValue = line.trim();
        if (!lineValue) continue;
        fragments.add(lineValue);
      }
    }
    // 分块本身也要作为片段：多条分块拼成一条消息后，单个分块的副本仍可能
    // 出现在请求里（拼接后的整段与整行都匹配不到它）。
    for (const chunk of this.producedBodyChunks) {
      const value = chunk.trim();
      if (value) fragments.add(value);
    }
    for (const diagnostic of this.producedDiagnostics) {
      const value = diagnostic.trim();
      if (value) fragments.add(value);
    }
    for (const processText of this.producedProcessTexts) {
      const value = processText.trim();
      if (value) fragments.add(value);
    }
    // 上一轮（重试前）的正文副本同样要拦。
    for (const previous of this.previousRoundsText) {
      const value = previous.trim();
      if (value) fragments.add(value);
    }
    return [...fragments].sort((a, b) => b.length - a.length);
  }



  /** 按来源标记对任意结构做深度清洗（交互请求与审批共用同一套真实值规则）。 */
  private redactDeepAgainstProducedBody<T>(value: T, skipFields?: ReadonlySet<string>): T {
    const bodies = this.producedBodyFragments();
    if (bodies.length === 0) return value;
    // 只有**确实被格式化截断**的字段才做截断副本识别。
    // 标记按字段名给出（`inputTruncatedFields: ["input"]`），不挂请求级别：
    // 同一请求里的其它字段可能是完整原文，不能被连带处理。
    const truncatedFields = truncatedFieldNames(value);
    const redactedFields = redactedFieldNames(value);
    const redactedRangeList = redactedRanges(value);
    const scrub = (text: string, fieldName?: string): string => {
      const allowTruncated = fieldName !== undefined && truncatedFields.has(fieldName);
      let result = redactStringWithFragments(text, bodies, REJECTED_PLACEHOLDER, WHOLE_BODY_MIN_LENGTH);
      if (allowTruncated && redactedFields.has(fieldName ?? "")) {
        for (const body of bodies) {
          result = replaceTruncatedPrefix(result, body, REJECTED_PLACEHOLDER, redactedRangeList);
        }
      }
      return result;
    };
    const walk = (node: unknown, key?: string): unknown => {
      if (typeof node === "string") {
        if (key && skipFields?.has(key)) return node;
        if (key && PROTOCOL_FIELD_KEYS.has(key) && key !== "enum") return node;
        return scrub(node, key);
      }
      if (Array.isArray(node)) return node.map((item) => walk(item, key));
      if (typeof node === "object" && node !== null) {
        const out: Record<string, unknown> = {};
        for (const [nestedKey, nested] of Object.entries(node)) out[nestedKey] = walk(nested, nestedKey);
        return out;
      }
      return node;
    };
    return walk(value) as T;
  }

  /** 按已产生正文清洗单段文本（供状态活动等派生出口使用）。 */
  private scrubAgainstProducedBodies(text: string): string {
    return this.redactDeepAgainstProducedBody(text);
  }

  private redactRunText<T>(value: T): T {
    return this.redactDeep(value) as T;
  }

  private redactText(text: string): string {
    return this.scrubKnownFragments(text);
  }

  private redactDeep(value: unknown): unknown {
    if (typeof value === "string") return this.scrubKnownFragments(value);
    if (Array.isArray(value)) return value.map((item) => this.redactDeep(item));
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(value)) out[key] = this.redactDeep(nested);
      return out;
    }
    return value;
  }

  private scrubKnownFragments(text: string): string {
    return redactStringWithFragments(text, this.rejectedTexts, REJECTED_PLACEHOLDER, WHOLE_BODY_MIN_LENGTH);
  }



  private livePermission(original: PendingPermission): PendingPermission {
    return original;
  }





  private publish(event: RuntimeEvent): void {
    this.emit(event);
  }

  private emit(event: RuntimeEvent): void {
    this.options.eventBus.publish(
      this.options.workspaceId && "conversationId" in event
        ? { ...event, workspaceId: this.options.workspaceId }
        : event,
    );
  }

  get id(): AgentId {
    return this.options.id;
  }

  get label(): string {
    return this.options.label;
  }

  getStatus(): AgentStatus {
    return this.status;
  }

  start(): void {
    if (this.status === "stopped" || this.status === "starting") {
      this.setStatus("idle");
    }
  }

  send(runId: string, prompt: string, attachments?: readonly MessageAttachment[], approvalMode: ApprovalMode = "ask"): Promise<RunResult> {
    if (this.activeRun) {
      return Promise.reject(new Error(`${this.id} is already running`));
    }

    this.runCount += 1;
    const runIndex = this.runCount;
    this.setStatus("running");

    const existingSession = this.options.sessionStore.load(
      this.options.runtime.kind, this.options.conversationId, this.id,
    );

    return this.executeRun(runId, prompt, runIndex, existingSession?.sessionId ?? undefined, attachments, approvalMode);
  }

  stop(): void {
    if (this.activeRun) {
      this.freezeInteractions(this.activeRun);
      this.settlePendingPermissions(this.activeRun.runId, "reject");
      this.settlePendingElicitations(this.activeRun.runId, { action: "cancel" });
      // Terminate entire process tree (same behavior as interrupt)
      this.activeRun.child.interrupt();
      this.activeRun = null;
    }
    // 停止后不再有重发机会：审批原始输入缓存必须释放。
    this.permissionRawInputs.clear();

    this.setStatus("stopped");
  }

  /** Request cancellation and keep the active run until its runtime settles. */
  interrupt(runId: string): boolean {
    if (!this.activeRun || this.activeRun.runId !== runId) {
      return false;
    }

    this.freezeInteractions(this.activeRun);
    this.settlePendingPermissions(runId, "reject");
    this.settlePendingElicitations(runId, { action: "cancel" });
    this.activeRun.cancellationRequested = true;
    // ACP runtimes send session/cancel first and only terminate the process
    // tree if the runtime does not settle within its grace period.
    this.activeRun.child.interrupt();

    // Note: We intentionally do NOT clear the session here.
    // The CLI's --resume parameter restores the entire conversation context,
    // not just the interrupted operation. Users interrupt to stop the current
    // operation, but should be able to continue the conversation afterward.

    return true;
  }

  pendingPermissions(): PendingPermission[] {
    // 对外快照（/api/state）同样要按来源标记清洗：id 等字段保持原样，
    // 只有被拒正文片段会被替换。
    return this.redactRunText(this.pendingPermissionSnapshot());
  }

  private pendingPermissionSnapshot(): PendingPermission[] {
    return [...this.pendingPermissionStates.values()].map((pending) => pending.permission);
  }

  pendingElicitations(): PendingElicitation[] {
    // 同 pendingPermissions：id 保持原样（前端要用它调 resolver），
    // 只替换被拒正文片段。
    return this.redactRunText(
      [...this.pendingElicitationStates.values()].map((pending) => pending.elicitation),
    );
  }

  /**
   * 该员工 runtime 会话当前通告的斜杠命令（issue #160）。只反映内存中最新
   * 快照：命令由后端会话在 `available_commands_update` 里整体推送，会话
   * 尚未建立或 runtime 不通告时返回空列表。
   */
  availableCommands(): readonly AgentCommand[] {
    return this.sessionCommands?.commands ?? [];
  }

  /** 是否已有快照（runtime 通告或探测写回，含空列表）；null 表示从未通告。 */
  commandsAnnounced(): boolean {
    return this.sessionCommands !== null;
  }

  /**
   * 主动探测得到的命令写回缓存（issue #160 收尾）：/api/state、探测短路和
   * 发送校验共用这一份权威快照，探测出的命令才能直接发送。已有正式会话的
   * 通告时拒绝写回并返回 false，让调用方放弃广播探测结果（探测竞态：
   * 正式通告必须赢过迟到的探测帧）；写回不广播——探测结果由服务端探测
   * 路径自己按会话广播。
   */
  adoptProbedCommands(commands: readonly AgentCommand[]): boolean {
    if (this.hasRuntimeSessionCommands()) {
      return false;
    }
    this.sessionCommands = {
      sessionId: PROBED_COMMANDS_SESSION_ID,
      commands: [...this.redactDeepAgainstProducedBody(commands as readonly AgentCommand[])],
    };
    return true;
  }

  /** 当前快照是否来自员工的正式 runtime 会话（探测写回的哨兵不算）。 */
  hasRuntimeSessionCommands(): boolean {
    return this.sessionCommands !== null && this.sessionCommands.sessionId !== PROBED_COMMANDS_SESSION_ID;
  }

  resolvePermission(requestId: string, decision: PermissionDecision): boolean {
    const pending = this.pendingPermissionStates.get(requestId);
    if (!pending || !this.canRespond(pending.permission.runId)) return false;
    if (Date.now() >= Date.parse(pending.permission.expiresAt)) {
      this.expirePermission(requestId, pending);
      return false;
    }
    this.processedInteractive.add(requestId);
    this.settlePendingPermission(requestId, pending, decision);
    return true;
  }

  resolveElicitation(requestId: string, response: ElicitationResponse): boolean {
    const pending = this.pendingElicitationStates.get(requestId);
    if (!pending || !this.canRespond(pending.elicitation.runId)) return false;
    if (Date.now() >= Date.parse(pending.elicitation.expiresAt)) {
      this.expireElicitation(requestId, pending);
      return false;
    }
    if (response.action === "accept" && !hasFormAnswer(pending.elicitation, response.content)) return false;
    if (response.action !== "accept") {
      this.recordAbort(pending.elicitation.runId, response.action === "cancel" ? "input_cancelled" : "input_declined",
        pending.elicitation.message);
    }
    this.processedInteractive.add(requestId);
    this.settlePendingElicitation(requestId, pending, response);
    return true;
  }

  private canRespond(runId: string): boolean {
    return this.activeRun?.runId === runId && !this.activeRun.settling && !this.activeRun.cancellationRequested;
  }

  private recordAbort(runId: string, reason: InteractionAbortReason, question?: string): void {
    if (this.activeRun?.runId !== runId) return;
    this.activeRun.abort ??= { reason, question };
  }

  // Freeze before awaiting session persistence or publishing cleanup. Resolving
  // a transport promise is not evidence of a user decision.
  private freezeInteractions(active: ActiveRun): void {
    if (active.settling) return;
    active.settling = true;
    const now = Date.now();
    for (const { elicitation } of this.pendingElicitationStates.values()) {
      if (elicitation.runId === active.runId) {
        active.abort ??= {
          reason: now >= Date.parse(elicitation.expiresAt) ? "input_expired" : "input_unanswered",
          question: elicitation.message,
        };
      }
    }
    for (const { permission } of this.pendingPermissionStates.values()) {
      if (permission.runId === active.runId) {
        active.abort ??= { reason: now >= Date.parse(permission.expiresAt) ? "approval_expired" : "approval_unanswered" };
      }
    }
  }

  private abortedResult(
    abort: NonNullable<ActiveRun["abort"]>, runIndex: number, sessionId: string | null, guarded?: string,
  ): RunResult {
    const { reason, question } = abort;
    const message = interactionAborts[reason];
    // An echoed question may already be redacted at source. Only reuse the
    // answer stream after both delivery guards passed. Never copy rawInput.
    const detail = guarded === undefined
      ? question && this.scrubAgainstProducedBodies(question)
      : question === REJECTED_PLACEHOLDER ? guarded : question;
    const safe = detail && isCleanFinalAnswer(detail) && !containsPrivateRoutingContext(detail)
      ? detail.slice(0, 2000) : "";
    return {
      content: safe ? message + "\n" + safe : message,
      failure: { category: "aborted", reason, message },
      runIndex, sessionId: sessionId ?? undefined,
      ...(guarded !== undefined ? { deliveryGuard: "passed" } : {}),
    };
  }

  private expirePermission(id: string, pending: PendingPermissionState): void {
    this.recordAbort(pending.permission.runId, "approval_expired");
    this.settlePendingPermission(id, pending, "reject", "审批请求已过期，操作未获批准。");
  }

  private expireElicitation(id: string, pending: PendingElicitationState): void {
    this.recordAbort(pending.elicitation.runId, "input_expired", pending.elicitation.message);
    this.settlePendingElicitation(id, pending, { action: "cancel" }, "用户输入请求已过期。");
  }

  private executeRun(
    runId: string,
    prompt: string,
    runIndex: number,
    resumeSessionId?: string,
    attachments?: readonly MessageAttachment[],
    approvalMode: ApprovalMode = "ask",
  ): Promise<RunResult> {
    this.setStatus("running");

    // 本轮的流式输出缓冲：交付判定通过后才放出（被拒绝时直接丢弃）。
    const streamingChunks: string[] = [];
    this.rejectedTexts = [];
    this.producedBodyGroups = new Map();
    this.openProducedGroup = null;
    this.producedBodyChunks = [];
    // 上一轮的审批原始输入缓存必须释放：它只在"本轮内重发"时有意义，
    // 跨轮保留既无用又会累积原文。
    this.permissionRawInputs.clear();
    this.producedProcessTexts = [];
    this.producedDiagnostics = [];
    this.publishedInteractive = [];
    this.processedInteractive = new Set();
    this.pendingActivities = [];
    const flushStreamingChunks = () => {
      for (const text of streamingChunks.splice(0)) {
        this.publish({
          type: "terminal.chunk",
          conversationId: this.options.conversationId,
          agentId: this.id,
          runId,
          text,
        });
      }
    };

    let observedEffect = false;
    let starting = true;
    const handle = this.options.runtime.run({
      agentId: this.id,
      poolKey: `${this.options.conversationId}:${this.id}`,
      cwd: this.options.cwd,
      prompt,
      approvalMode,
      resumeSessionId,
      attachments,
      // 模型偏好（issue #142）：每次运行开始时读最近快照并惰性应用。
      // 读可变字段而非 options，使运行期更新的偏好在下一次运行生效（issue #153）。
      preferredModelId: this.preferredModelId,
      preferredReasoningValue: this.preferredReasoningValue,
      preferredMode: this.preferredMode,
      lastSessionConfig: this.options.modelState?.load(this.id),
      onSessionConfig: (snapshot) => {
        // 原职责不变：更新席位级快照（供下次运行惰性应用）。
        this.options.modelState?.update(snapshot);
        // 另发**本运行**的模型确认事件：此时 runId 已在闭包里，能精确归属到
        // 这一次运行，而不是靠终态后从席位共享快照反填（P1-4）。
        // 只认真实会话确认的模型（source === "session"）；探测值不算确认。
        const model = confirmedModelOf(snapshot);
        if (model === null) return;
        this.publish({
          type: "run.modelConfirmed",
          conversationId: this.options.conversationId,
          agentId: this.id,
          runId,
          model,
        });
      },
      onSessionCommands: (commands, sessionId) => this.rememberCommands(sessionId, commands),
      onCompactionMarker: (info) => {
        this.publish({
          type: "run.compactionMarker",
          conversationId: this.options.conversationId,
          agentId: this.id,
          runId,
          sessionId: info.sessionId,
          ...(info.messageId ? { messageId: info.messageId } : {}),
        });
      },
      requestPermission: async (request, facts) => {
        observedEffect = true;
        if (starting) await Promise.resolve(); // synchronous adapter: wait for activeRun
        return this.requestPermission(runId, request, approvalMode === "ask" ? facts : undefined);
      },
      notePermissionRawInput: (requestId, rawInput) => {
        // 只用于重发时的重新判定，不进入任何对外事件。
        this.permissionRawInputs.set(`${runId}:${requestId}`, rawInput);
      },
      requestElicitation: async (request) => {
        observedEffect = true;
        if (starting) await Promise.resolve(); // synchronous adapter: wait for activeRun
        return this.requestElicitation(runId, request);
      },
      // 本轮已产生正文的快照：交互请求在运行中途发出，源头据此脱敏。
      producedAnswerText: () => this.producedBodyText(),
      // 逐片段提供：ACP 侧清洗必须按消息边界匹配，不能用拼接后的整串。
      producedAnswerFragments: () => this.producedBodyFragments(),
      // 交互请求前把延迟的正文记进快照（只记不输出）。
      noteProducedAnswerText: (text, messageId) => {
        observedEffect = true;
        this.recordProducedOutput(text, messageId);
      },
      onOutput: (text, messageId, hints) => {
        if (!hints?.diagnostic) observedEffect = true;
        // 诊断不是正文：单独收集，绝不追加进正文组。
        if (hints?.diagnostic) {
          this.producedDiagnostics.push(text);
        } else if (hints?.progress) {
          // 过程说明不是交付正文：单独归档，绝不进正文组。
          // 它仍可能内嵌正文副本，清洗时会作为片段参与拦截。
          if (text.trim()) this.producedProcessTexts.push(text);
        } else if (!hints?.alreadyNoted) {
          // 真实边界：同一 messageId 的分块归并为同一条消息；已通过 flushProducedAnswer
          // 记过的延迟分块不再重复追加，以免同一消息组被拼成两遍。
          this.recordProducedOutput(text, messageId);
        }
        // 流式原文可能整段被交付守卫拒绝：先缓冲，等交付判定通过后再逐段放出。
        // 直接 publish 会让 terminal.chunk（以及订阅它的运行日志）在最终守卫
        // 之前就带出被拒原文——这是结算前的发送出口。
        streamingChunks.push(text);
      },
      onActivity: (activity) => {
        observedEffect = true;
        // 过程说明也是正文的一部分（真实形态：说明在前、正式正文在后）。
        // 归档时两者都要拦，不能只记正式正文。
        if (activity.type === "process.text") {
          const text = String((activity as { text?: string }).text ?? "");
          if (text.trim()) this.producedProcessTexts.push(text);
        }
        // **无正文元数据旁路**：工具开始/结束/进展时间只是运行状态的形状，
        // 不含任何正文，因此不受交付守卫缓冲约束、立即发出。
        // 否则长工具在结算前对看板不可见，会被误判卡住（P0-3）。
        const observation = toRunObservationMeta(activity, runId, this.id);
        if (observation !== null) {
          this.publish({
            type: "run.activity",
            conversationId: this.options.conversationId,
            agentId: this.id,
            runId,
            activity: observation,
          });
        }
        // 统一控制：**任何**活动都可能携带正文（process.text、plan 正文、
        // 工具摘要、状态文本、错误消息…）。在交付守卫判定之前，一律缓冲，
        // 判定通过后整批放出；被拒则整批丢弃。不按活动类型逐个判断——
        // 逐类型封口必然漏（历史上已连漏多轮）。
        this.pendingActivities.push(activity);
      },
    });
    const active: ActiveRun = { runId, child: handle.process };
    this.activeRun = active;
    starting = false;
    handle.sessionId.then((sessionId) => {
      if (sessionId && this.activeRun?.runId === runId) {
        this.publish({
          type: "run.sessionId",
          conversationId: this.options.conversationId,
          agentId: this.id,
          runId,
          sessionId,
        });
        this.reconcileCommands(sessionId);
      }
    });

    return handle.result
      .then(async (result) => {
        this.freezeInteractions(active);
        const sessionId = await handle.sessionId;
        if (sessionId) {
          this.persistSession(sessionId);
        }

        this.activeRun = null;
        this.setStatus("idle");
        const guarded = sanitizeAgentVisibleReply(result.trim());
        // 交付守卫的结论以**结构化结果**上送，而不是让下游再按正文文本匹配：
        // 新运行的结果判定只认结构化事件与这份结论，不扫正文。
        const deliveryGuard: DeliveryGuardResult = !isCleanFinalAnswer(guarded)
          ? "final_answer_guard"
          : containsPrivateRoutingContext(result.trim())
            ? "routing_context_guard"
            : "passed";
        // 交付通过才放出流式原文；被拒时丢弃，绝不让它经 terminal.chunk /
        // 运行日志流出去。
        //
        // 顺序很重要（本轮修正）：
        //   1. 只有**被拒**时才按同一 ID 重发清洗版（正常路径不重发，
        //      否则会出现 requested→resolved→requested 的假生命周期）；
        //   2. 重发在前、结算清空在后 —— 先清空会得到"前端 1 / 后端 0"。
        if (deliveryGuard !== "passed") this.republishInteractiveRedacted();
        this.settlePendingPermissions(runId, "reject");
        this.settlePendingElicitations(runId, { action: "cancel" });
        // 本轮已结算：审批原始输入缓存不再需要（重发只在结算前发生）。
        this.permissionRawInputs.clear();

        // 本轮正文归档：重试后仍要拦它的副本（含过程说明）。
        for (const value of this.roundBodyTexts()) this.previousRoundsText.push(value);

        if (deliveryGuard !== "passed") {
          // 来源标记：**这一轮产出的正文**就是被拒内容（含流式片段与最终答案）。
          // 交互请求可能在正文落定之前就发生，所以要在判定后把候选补齐进
          // rejectedTexts —— 之后它们的任何副本都会被出口替换。
          this.rejectedTexts.push(result.trim());
          if (guarded && guarded !== result.trim()) this.rejectedTexts.push(guarded);
        }
        if (deliveryGuard === "passed") {
          flushStreamingChunks();
          for (const activity of this.pendingActivities.splice(0)) {
            this.publish({
              type: "runtime.activity",
              conversationId: this.options.conversationId,
              agentId: this.id,
              runId,
              activity,
            });
          }
        } else {
          streamingChunks.length = 0;
          this.pendingActivities.length = 0;
        }
        // 运行时可能把错误当作「回合正常结束」交回来（正文为空或只剩一段
        // 普通说明），结构化终态必须原样上送，不能只凭正文判断成功。
        const failure = handle.terminalFailure ? await handle.terminalFailure.catch(() => null) : null;
        const rawOutput = handle.rawOutput ? await handle.rawOutput.catch(() => "") : "";
        if (active.abort && (!failure || failure.category?.trim().toLowerCase() === "ok") && deliveryGuard === "passed") {
          return this.abortedResult(active.abort, runIndex, sessionId, guarded);
        }
        return {
          content: guarded,
          sessionId: sessionId ?? undefined,
          runIndex,
          deliveryGuard,
          ...(failure ? { failure } : {}),
          ...(rawOutput ? { rawOutput } : {}),
        };
      })
      .catch(async (error: unknown) => {
        this.freezeInteractions(active);
        // Even on failure, save the sessionId if one was generated.
        // This allows the conversation to continue after errors (e.g., rate limits).
        const sessionId = await handle.sessionId;
        if (sessionId) {
          this.persistSession(sessionId);
        }

        this.settlePendingPermissions(runId, "reject");
        this.settlePendingElicitations(runId, { action: "cancel" });
        // 异常结算同样释放审批原始输入缓存：本轮已经结束，不再有重发机会。
        this.permissionRawInputs.clear();
        const cancellationRequested = this.activeRun?.runId !== runId || this.activeRun.cancellationRequested === true;
        this.activeRun = null;

        // 异常分支同样要归档本轮已产生的正文：抛错后重试时，上一轮正文的
        // 副本仍可能出现在交互请求里，必须能被拦下。
        for (const value of this.roundBodyTexts()) this.previousRoundsText.push(value);
        // 异常分支的流式输出一律丢弃（没有交付判定通过）。
        streamingChunks.length = 0;
        this.pendingActivities.length = 0;

        // ACP reports a rejected permission as a cancelled turn. Keep the
        // agent available for the next task instead of leaving it in error.
        if (isAgentRunCancelledError(error) || cancellationRequested || (active.abort && handle.sendPhase === "response")) {
          this.setStatus("idle");
        } else if (this.status !== "idle") {
          this.setStatus("error");
        }

        // 结构化终态必须贯穿异常结算：runtime 已经明确报告了「这一轮没成功」
        // 的原因（cyber_policy 等）时，把它挂在错误上继续上送，不能退化成
        // 调用方按异常文本猜出来的普通 model_error。
        const failure = handle.terminalFailure ? await handle.terminalFailure.catch(() => null) : null;
        const phase = handle.sendPhase;
        const facts = handle.promptCalls === undefined ? {} : {
          promptCalls: handle.promptCalls,
          bindingChanged: !!sessionId && sessionId !== resumeSessionId,
        };
        const exception = error instanceof Error && Object.isExtensible(error) ? error : new Error(String(error));
        if (failure) {
          throw Object.assign(exception, { terminalFailure: { ...failure, ...facts } });
        }
        if (cancellationRequested || isAgentRunCancelledError(error)) throw error;
        if (active.abort && phase === "response") {
          return this.abortedResult(active.abort, runIndex, sessionId);
        }
        // Restore/model notices are progress frames, not proof of a prompt call.
        if (phase === "setup" && handle.promptCalls === 0) {
          throw Object.assign(exception, { terminalFailure: {
            category: "aborted", reason: "before_send", message: "发送准备中止，未调用 prompt。", ...facts,
          } });
        }
        if (phase === "stale_before_send" && !observedEffect && !sessionId && resumeSessionId) {
          this.options.sessionStore.clear(this.options.runtime.kind, this.options.conversationId, this.id);
          return this.executeRun(runId, prompt, runIndex, undefined, attachments, approvalMode);
        }
        if (phase === "prompt" || phase === undefined || (phase !== "response" && observedEffect)) {
          const message = "发送结果未知，任务可能已执行，请核对后再决定是否重派。";
          // Preserve the exception for callers; settlement publishes only the structured message.
          throw Object.assign(exception, {
            terminalFailure: { reason: "send_unknown", message, category: "aborted", ...facts },
          });
        }
        throw error;
      });
  }

  /**
   * 缓存 runtime 会话最新通告的命令快照并广播（issue #160）。快照整体替换，
   * 空列表同样有效（会话没有命令）。
   */
  private rememberCommands(sessionId: string, commands: readonly AgentCommand[]): void {
    // 命令的 description / inputHint 可能回显正文：发布与缓存前都按**已产生正文**
    // 做深度清洗（redactRunText 只认"被拒文本"，此处正文尚未被拒，必须用前者）。
    const safeCommands = this.redactDeepAgainstProducedBody(commands as readonly AgentCommand[]);
    this.sessionCommands = { sessionId, commands: safeCommands };
    this.publish({
      type: "agent.commands.updated",
      conversationId: this.options.conversationId,
      agentId: this.id,
      // 必须发清洗后的那份：发原始 commands 等于把 description/inputHint 原样广播。
      commands: safeCommands,
    });
  }

  /**
   * 会话 ID 落定后核对命令缓存（issue #160）：恢复失败降级到新会话时，旧
   * 会话通告的命令不再可信，清空并广播；命令随后由新会话重新通告补齐。
   */
  private reconcileCommands(sessionId: string): void {
    const cached = this.sessionCommands;
    if (!cached || cached.sessionId === sessionId) return;
    this.sessionCommands = null;
    this.publish({
      type: "agent.commands.updated",
      conversationId: this.options.conversationId,
      agentId: this.id,
      commands: [],
    });
  }

  private requestPermission(runId: string, request: AgentPermissionRequest, facts?: ApprovalFacts): Promise<PermissionDecision> {
    if (!this.canRespond(runId)) {
      return Promise.resolve("reject");
    }

    const createdAt = new Date();
    const timeoutMs = this.interactionTimeoutMs();
    const permissionId = `${runId}:${request.id}`;
    // 源头脱敏：若 ACP 已在原始 rawInput 上按当前正文构造过 input（登记在
    // permissionRawInputs），不再对已序列化的 input 文本二次猜字节，避免
    // 把正常换行/Windows 路径/JSON 字符串误删（B51.1/B51.2/B51.4）；
    // title、locations 等纯字符串字段照常按真实值清洗（B51.5）。
    const skipFields = this.permissionRawInputs.has(permissionId) ? new Set(["input"]) : undefined;
    const safeRequest = this.redactDeepAgainstProducedBody(request, skipFields) as AgentPermissionRequest;
    const permission: PendingPermission = {
      ...safeRequest,
      id: permissionId,
      conversationId: this.options.conversationId,
      agentId: this.id,
      runId,
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + timeoutMs).toISOString(),
    };
    if (this.pendingPermissionStates.has(permission.id)) {
      return Promise.resolve("reject");
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingPermissionStates.get(permission.id);
        if (!pending) return;
        this.expirePermission(permission.id, pending);
      }, timeoutMs);
      const pending: PendingPermissionState = { permission, resolve, timer, reminders: [] };
      this.pendingPermissionStates.set(permission.id, pending);
      this.publish({
        type: "permission.requested",
        conversationId: this.options.conversationId,
        permission,
      });
      // Preserve the immediate first publication, including for automatic decisions.
      if (this.pendingPermissionStates.get(permission.id) !== pending || !this.canRespond(runId)) return;
      const log = this.options.approvalLog;
      if (log && this.options.workspaceId) {
        const audit = {
          workspaceId: this.options.workspaceId, conversationId: this.options.conversationId,
          agentId: this.id, runId, source: "runtime" as const, approvalRef: approvalRef(permission.id),
        };
        const summary = facts && this.options.runtime.kind === "codebuddy"
          ? approvalSummary(request, facts, workspaceScope(this.options.cwd)) : undefined;
        const now = Date.now();
        if (summary && now < Date.parse(permission.expiresAt) && log.commitApproval({
          ...audit, kind: "permission.approved_by_policy", approvedBy: "policy", summary,
          occurredAt: new Date(now).toISOString(), waitMs: Math.max(0, now - createdAt.getTime()),
        })) {
          this.processedInteractive.add(permission.id);
          this.settlePendingPermission(permission.id, pending, "allow", `策略自动批准：${summary}`);
          this.permissionRawInputs.delete(permission.id);
          return;
        }
        for (const [delay, kind] of [[120_000, "permission.escalated_muse"], [300_000, "permission.escalated_xiaozhi"]] as const) {
          if (delay >= timeoutMs) continue;
          pending.reminders.push(setTimeout(() => {
            if (this.pendingPermissionStates.get(permission.id) !== pending || !this.canRespond(runId)) return;
            const at = Date.now();
            if (at >= Date.parse(permission.expiresAt)) return;
            log.record({ ...audit, kind, occurredAt: new Date(at).toISOString(), waitMs: at - createdAt.getTime() });
          }, Math.max(0, createdAt.getTime() + delay - Date.now())));
        }
      }
      this.publishedInteractive.push({ kind: "permission", payload: permission });
      // 等待态立即可见（交互必需），文本只做兜底清洗。
      this.publish({
        type: "runtime.activity",
        conversationId: this.options.conversationId,
        agentId: this.id,
        runId,
        activity: {
          type: "status",
          // 用已脱敏的 permission.title，并按已产生正文再清洗一次。
          text: this.scrubAgainstProducedBodies(`等待审批：${permission.title ?? ""}`),
          timestamp: permission.createdAt,
        },
      });
    });
  }

  private requestElicitation(runId: string, request: AgentElicitationRequest): Promise<ElicitationResponse> {
    if (!this.canRespond(runId)) {
      return Promise.resolve({ action: "cancel" });
    }

    // 源头脱敏（对所有 runtime 生效）：与本轮**已产生正文**精确相同的片段
    // 在这里就替换成占位。交互请求在运行中途发出，能带出的副本只可能来自
    // 已产生的正文；尚未产生的正文不可能出现在先发的请求里。
    request = this.redactAgainstProducedBody(request);

    const id = `${runId}:elicitation-${++this.elicitationCount}`;
    const createdAt = new Date();
    const timeoutMs = this.interactionTimeoutMs();
    const elicitation: PendingElicitation = {
      ...request,
      id,
      conversationId: this.options.conversationId,
      agentId: this.id,
      runId,
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + timeoutMs).toISOString(),
    };

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingElicitationStates.get(id);
        if (!pending) return;
        this.expireElicitation(id, pending);
      }, timeoutMs);
      this.pendingElicitationStates.set(id, { elicitation, resolve, timer });
      // 交互请求必须立即可见（否则用户无法作答、运行卡到超时）。
      // 与已产生正文相同的副本已在 ACP 生成点被源头脱敏，这里只做兜底清洗。
      // 交互请求**推迟到本轮正文出现后再发布**：只有拿到本轮交付内容，
      // 才能按来源标记判断请求里的哪个字段是它的副本（按长度猜既误伤又漏短文本）。
      // 发布前仍会先按已标记内容清洗一遍。
      // 立即可见（否则用户无法作答、运行卡到超时）：用当前已知候选清洗。
      // 及时发布（交互不能延迟）：正文可能尚未产生，首版会带原文。
      // 判定完成后按**同一 ID** 重发清洗版，前端按 ID 覆盖。
      this.publish({
        type: "elicitation.requested",
        conversationId: this.options.conversationId,
        elicitation: this.redactDeepAgainstProducedBody(elicitation),
      });
      this.publishedInteractive.push({ kind: "elicitation", payload: elicitation });
      // 派生状态活动属于"过程文本"一类，进缓冲，等交付判定再放出。
      // 交互等待状态是交互必需的（不是正文），立即发布，只就地清洗文本。
      // 等待态立即可见（交互必需），文本按当前已知候选清洗。
      this.publish({
        type: "runtime.activity",
        conversationId: this.options.conversationId,
        agentId: this.id,
        runId,
        activity: {
          type: "status",
          // 等待态文字可能内嵌正文：按**已产生正文**清洗（不是"已拒文本"）。
          text: this.scrubAgainstProducedBodies(`等待用户输入：${request.message}`),
          timestamp: elicitation.createdAt,
        },
      });
    });
  }

  private settlePendingPermission(
    requestId: string,
    pending: PendingPermissionState,
    decision: PermissionDecision,
    activityText?: string,
  ): void {
    this.pendingPermissionStates.delete(requestId);
    clearTimeout(pending.timer);
    for (const reminder of pending.reminders) clearTimeout(reminder);
    pending.resolve(decision);
    this.publish({
      type: "permission.resolved",
      conversationId: this.options.conversationId,
      requestId: pending.permission.id,
    });
    this.publish({
      type: "runtime.activity",
      conversationId: this.options.conversationId,
      agentId: this.id,
      runId: pending.permission.runId,
      activity: {
        type: "status",
        text: activityText ?? (decision === "allow" ? "操作已批准，继续执行。" : "操作已拒绝。"),
        timestamp: new Date().toISOString(),
      },
    });
  }

  private settlePendingPermissions(runId: string, decision: PermissionDecision): void {
    for (const [requestId, pending] of this.pendingPermissionStates) {
      if (pending.permission.runId !== runId) continue;
      this.settlePendingPermission(requestId, pending, decision);
    }
  }

  private settlePendingElicitations(runId: string, response: ElicitationResponse): void {
    for (const [requestId, pending] of this.pendingElicitationStates) {
      if (pending.elicitation.runId !== runId) continue;
      this.settlePendingElicitation(requestId, pending, response);
    }
  }

  private settlePendingElicitation(
    requestId: string,
    pending: PendingElicitationState,
    response: ElicitationResponse,
    activityText?: string,
  ): void {
    this.pendingElicitationStates.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(response);
    this.publish({
      type: "elicitation.resolved",
      conversationId: this.options.conversationId,
      requestId,
    });
    if (activityText) {
      this.publish({
        type: "runtime.activity",
        conversationId: this.options.conversationId,
        agentId: this.id,
        runId: pending.elicitation.runId,
        activity: {
          type: "status",
          text: activityText,
          timestamp: new Date().toISOString(),
        },
      });
    }
  }

  private interactionTimeoutMs(): number {
    return Math.max(1, this.options.interactionTimeoutMs ?? DEFAULT_INTERACTION_TIMEOUT_MS);
  }

  private persistSession(sessionId: string): void {
    const prev = this.options.sessionStore.load(
      this.options.runtime.kind, this.options.conversationId, this.id,
    );
    this.options.sessionStore.save(this.options.runtime.kind, this.options.conversationId, this.id, {
      agentId: this.id,
      runtime: this.options.runtime.kind,
      sessionId,
      lastRunAt: new Date().toISOString(),
      runCount: (prev?.runCount ?? 0) + 1,
      ...(this.options.runtime.transport ? { transport: this.options.runtime.transport } : {}),
      ...(this.options.runtime.protocolVersion
        ? { protocolVersion: this.options.runtime.protocolVersion }
        : {}),
    });
  }

  private setStatus(status: AgentStatus): void {
    if (this.status === status) {
      return;
    }

    this.status = status;
    this.publish({
      type: "agent.status",
      conversationId: this.options.conversationId,
      agentId: this.id,
      status,
    });
  }
}
