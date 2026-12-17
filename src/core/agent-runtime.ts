import type { ApprovalFacts } from "./approval-policy.ts";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import type {
  AgentActivityEvent,
  AgentCommand,
  AgentId,
  AgentModelStateSnapshot,
  AgentPermissionRequest,
  AgentRuntimeKind,
  AgentElicitationRequest,
  ApprovalMode,
  ElicitationResponse,
  MessageAttachment,
  PermissionDecision,
  RunTerminalFailure,
} from "../shared/types.ts";

export class AgentRunCancelledError extends Error {
  readonly userMessage: string;

  constructor(message: string, userMessage = "运行已取消。") {
    super(message);
    this.name = "AgentRunCancelledError";
    this.userMessage = userMessage;
  }
}

export function isAgentRunCancelledError(error: unknown): error is AgentRunCancelledError {
  return error instanceof AgentRunCancelledError;
}

/**
 * 异常路径上的结构化终态：runtime 已经明确报告了失败原因（例如
 * cyber_policy），AgentSession 把它挂在错误对象上继续上送。
 */
export type ErrorWithTerminalFailure = Error & { terminalFailure?: RunTerminalFailure };

export function terminalFailureOf(error: unknown): RunTerminalFailure | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = (error as ErrorWithTerminalFailure).terminalFailure;
  return candidate && typeof candidate.reason === "string" ? candidate : undefined;
}

export type AgentRuntimeRunOptions = {
  agentId: AgentId;
  prompt: string;
  cwd: string;
  approvalMode?: ApprovalMode;
  requestPermission?: (request: AgentPermissionRequest, facts?: ApprovalFacts) => Promise<PermissionDecision>;
  /**
   * 审批请求的**原始 rawInput**（未清洗）。会话侧据此在重发时按当时的正文
   * 重新判定清洗是否命中原件；它绝不进入任何对外事件。
   */
  notePermissionRawInput?: (requestId: string, rawInput: unknown) => void;
  requestElicitation?: (request: AgentElicitationRequest) => Promise<ElicitationResponse>;
  /**
   * 本轮**已产生正文**的快照（真实时序依据）。交互请求在运行中途发出，
   * runtime 据此在生成点做源头脱敏：只替换与本轮已产生正文精确相同的片段。
   */
  producedAnswerText?: () => string;
  /**
   * 本轮已产生正文的**全部片段**（按消息边界分开，不拼接）。
   * 清洗必须逐片段匹配：拼成一整串会丢失消息边界，正文副本反而匹配不到。
   */
  producedAnswerFragments?: () => string[];
  /**
   * 把"已到达但尚未落地的正文分块"立即写入快照。
   * 运行时在发起交互请求前调用它：否则请求里的正文副本无法被清洗。
   */
  flushProducedAnswer?: () => void;
  /**
   * 把"已到达但被延迟"的正文记入快照（只记不清洗、不对外输出）。
   * 回放阶段的历史回答绝不能因此提前 emit。
   */
  noteProducedAnswerText?: (text: string, messageId?: string) => void;
  resumeSessionId?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * 流式正文分块。`messageId` 是 runtime 给出的消息边界（同一 messageId 的
   * 多个分块属于同一条消息），用于按消息归并正文快照。
   */
  onOutput?: (text: string, messageId?: string, hints?: { diagnostic?: boolean; progress?: boolean; alreadyNoted?: boolean }) => void;
  onActivity?: (activity: AgentActivityEvent) => void;
  /**
   * 服务端已固化的完整附件元数据（MessageAttachment）。runtime 据此组装
   * ACP 内容块：图片能力开启时图片走原生 image，其余一律 resource_link。
   */
  attachments?: readonly MessageAttachment[];
  /** Stable owner key used to prevent ACP process reuse across conversations. */
  poolKey?: string;
  /** 员工首选模型 ID（issue #142）：会话建立后、prompt 前尽力应用，失败只提示。 */
  preferredModelId?: string;
  /** 员工首选思考强度：模型应用后按会话最新 config options 校验并尽力下发，失败只提示、绝不静默替换。 */
  preferredReasoningValue?: string;
  preferredMode?: string;
  /** 该员工最近一次的模型快照；池复用连接没有响应可读时用它补发偏好。 */
  lastSessionConfig?: AgentModelStateSnapshot;
  /** 模型快照回调：runtime 返回或切换后携带最新模型列表与当前值。 */
  onSessionConfig?: (snapshot: AgentModelStateSnapshot) => void;
  /**
   * 斜杠命令回调（issue #160）：runtime 会话通告 ACP
   * `available_commands_update` 时携带完整命令列表与会话 ID。
   */
  onSessionCommands?: (commands: readonly AgentCommand[], sessionId: string) => void;
  /**
   * 已观测压缩标记回调（第三步试点）：运行时在主链分类点旁路观测到引擎的
   * 压缩内部帧时调用，只携带元数据（会话/消息 id），不携带摘要正文。
   * 仅接入的引擎定义会触发；回调抛错不得影响运行。
   */
  onCompactionMarker?: (info: { sessionId: string; messageId?: string }) => void;
};

export type AgentRuntimeRunHandle = {
  /** Only an explicit stale binding before any prompt permits a legacy retry.
   * ACP performs its own recovery and never requests that retry. */
  readonly promptCalls?: 0 | 1;
  readonly sendPhase?: "setup" | "stale_before_send" | "prompt" | "response";
  process: {
    kill: () => void;
    pid: number;
    /** Request cancellation; ACP runtimes may terminate the process tree as a fallback. */
    interrupt: () => void;
  };
  result: Promise<string>;
  sessionId: Promise<string | null>;
  /**
   * 运行时结构化终态（可选）：runtime 明确报告「这一轮没有成功」时填写。
   * 这是判定运行结果的最高优先级来源——模型/安全层会把错误当「回合正常
   * 结束」交回，正文可能只剩普通文字甚至为空，只凭正文判断会误判成功。
   */
  terminalFailure?: Promise<RunTerminalFailure | null>;
  /** runtime 交回的完整原始输出（含结构化事件流），仅供判定，不落给用户看。 */
  rawOutput?: Promise<string>;
};

export interface AgentRuntime {
  readonly kind: AgentRuntimeKind;
  readonly transport?: "cli" | "acp";
  readonly protocolVersion?: number;
  run(input: AgentRuntimeRunOptions): AgentRuntimeRunHandle;
}
