import { hasFormAnswer } from "../shared/interaction-outcome.ts";
import { reconcileDispatch } from "../core/dispatch-evidence.ts";
import { modelRejection } from "../shared/model-policy.ts";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { configsToProfiles, INTERNAL_SUPERVISOR_ID } from "../core/agent-profiles.ts";
import { disposeAcpConnectionPool, probeAcpModelState } from "../core/acp-runtime.ts";
import { defaultAcpRunnerRegistry } from "../core/acp-runner-registry.ts";
import { AGENT_TEAM_TEMPLATES, AgentConfigStore, validateAgentConfigs } from "../core/agent-config-store.ts";
import { AgentModelStateStore, supervisorStorageKey } from "../core/agent-model-state-store.ts";
import { findStaleSnapshotPreferenceOverwrite } from "../core/agent-model-guard.ts";
import { buildConversationGraph } from "../core/conversation-graph.ts";
import {
  assembleHandoffMaterial,
  checkpointConfigFromEnv,
  checkpointDir,
  checkpointsWriteEnabled,
  claimHandoffOperation,
  createCheckpoint,
  deleteCheckpoint,
  emptyCheckpoints,
  readConversationSnapshot,
  readManifest,
  readOperations,
  sha256Hex,
  stripProblemsText,
  summarizeCheckpoints,
  writeHandoffRecord,
  writeOperation,
  CheckpointError,
  type ConversationSnapshot,
  type CheckpointManifest,
} from "../core/conversation-checkpoints.ts";
import {
  appendEngineEvent,
  buildCompactionDerivation,
  compactionCaptureEnabled,
  COMPACTION_PILOT_RUNTIME,
  ENGINE_EVENTS_SCHEMA_VERSION,
  readEngineEvents,
} from "../core/engine-events.ts";
import { probeAllRuntimes, runtimeKindToCliKey, type RuntimeProbeResult } from "../core/runtime-probe.ts";
import type { AgentConfig } from "../core/agent-config-store.ts";
import { WorkspaceConfigStore } from "../core/workspace-config-store.ts";
import type { WorkspaceConfig } from "../core/workspace-config-store.ts";
import { GlobalConfigStore } from "../core/global-config-store.ts";
import type { GlobalConfig } from "../core/global-config-store.ts";
import { ConversationStore } from "../core/conversation-store.ts";
import { EventBus } from "../core/event-bus.ts";
import { MessageStore } from "../core/message-store.ts";
import { SessionStore } from "../core/session-store.ts";
import { WorkspaceStore } from "../core/workspace-store.ts";
import { initialAgentConfigsForWorkspacePreset } from "../core/workspace-agent-presets.ts";
import { getWorkspacePresets } from "../core/workspace-presets.ts";
import { migrateChannelLayer } from "../core/migrate-channel-layer.ts";
import { cleanupHistory } from "../core/history-retention.ts";
import type { AgentCommandsSnapshot, AgentConfigWithModelState, AgentModelProbeResponse, AgentModelProbeState, AgentModelStateSnapshot, ApprovalMode, Conversation, ConversationGraph, ConversationGraphCheckpoints, ConversationGraphProblems, ConversationGraphSessions, ConversationInfo, ElicitationResponse, InteractionMode, MessagePage, PermissionDecision, RunningSummary, SupervisorConfig, SupervisionAvailability, WorkspaceInfo, AgentId, ChatMessage, RuntimeEvent } from "../shared/types.ts";
import { isAgentRuntimeKind, isInteractionMode } from "../shared/types.ts";
import { ATTACHMENT_LIMITS } from "../shared/types.ts";
import { AttachmentStore } from "../core/attachment-store.ts";
import { buildAttachmentHeaders } from "./attachment-response.ts";
import { canSendMessage } from "../shared/message-validation.ts";
import { resolveSlashSendTarget } from "../core/native-commands.ts";
import { ConversationContext } from "./conversation-context.ts";
import { DefaultAgentOperationRegistry } from "./default-agent-operations.ts";
import { probeAgentCommands } from "./command-probe.ts";
import { ownDataRoot, readLastActive } from "../core/data-safety.ts";
import { readJson, RequestBodyTooLargeError } from "./read-json.ts";
import {
  resolveTargetIds as resolveTargetDetails,
  type RequestTarget,
  type TargetMissingReason,
} from "./request-target.ts";
import { serveStatic } from "./static-server.ts";
import { SseHub } from "./sse-hub.ts";
import { buildWorkspaceWorkAnalysis } from "./workspace-work-analysis.ts";
import { resolveRevealTarget, revealInFileManager } from "./local-path-reveal.ts";
import { buildFilePreview, buildRawPreviewHeaders, previewRoots, readRawPreview } from "./local-path-preview.ts";
import { QuotaCache } from "./quota-cache.ts";
import { isLoopbackHostHeader } from "./request-host.ts";
import { createBrainDoor, type BrainDoor } from "./brain-door.ts";
import { ServiceLog } from "./service-log.ts";
import { approvalRef, BrainEventLog, brainEventsPath } from "../core/brain-event-log.ts";
import { readVersionFacts } from "../core/brain-version.ts";
import { resolveOrbitDataRoot } from "../core/orbit-data-root.ts";
import { RunObserver, observerSnapshotPath } from "../core/run-observer.ts";

const DEFAULT_PORT = 4317;
/** 本地 API 无鉴权，只监听 IPv4 回环；浏览器访问 localhost 会回落到 127.0.0.1。 */
const LOOPBACK_HOST = "127.0.0.1";
const requestedPort = Number(process.env.ORBIT_PORT ?? DEFAULT_PORT);
let activePort = requestedPort;
const UNTITLED_CONVERSATION_NAME = "新会话";
const EMPTY_WORKSPACE: WorkspaceInfo = { id: "", name: "", path: "" };
const EMPTY_CONVERSATION: ConversationInfo = { id: "", name: "", interactionMode: "direct" };

function toActiveConversation(conversation: Conversation | {
  id: string;
  name: string;
  interactionMode?: InteractionMode;
  lastDirectAgentId?: ConversationInfo["lastDirectAgentId"];
  supervisorConfig?: ConversationInfo["supervisorConfig"];
}): ConversationInfo {
  return {
    id: conversation.id,
    name: conversation.name,
    interactionMode: conversation.interactionMode ?? "direct",
    lastDirectAgentId: conversation.lastDirectAgentId,
    supervisorConfig: conversation.supervisorConfig,
  };
}
const execFileAsync = promisify(execFile);

// Ownership precedes every writable singleton, recovery, sampling and retention.
try {
  process.env.ORBIT_DATA_ROOT = ownDataRoot(resolveOrbitDataRoot());
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

// The LaunchAgent opts into an allowlisted rotating sink, not raw stdio.
const serviceLog = process.env.ORBIT_SERVICE_LOG === "1" ? new ServiceLog(resolveOrbitDataRoot()) : undefined;
serviceLog?.write("starting");
process.once("exit", () => serviceLog?.write("stopping"));

// --- Shared singletons ---
const eventBus = new EventBus();

/** 大脑正门 v1：运行观察 + 事件账本，与事件总线单向接线（只读订阅）。 */
const brainObserver = new RunObserver(observerSnapshotPath(resolveOrbitDataRoot()));
const brainEventLog = new BrainEventLog(brainEventsPath(resolveOrbitDataRoot()));
let brainDoor: BrainDoor | null = null;
const sseHub = new SseHub();
/** 默认接收人变更的操作登记（Dot 0096 终结屏障）：按会话串行并记录终结状态。 */
const defaultAgentOperations = new DefaultAgentOperationRegistry();
const quotaCache = new QuotaCache();
const workspaceStore = new WorkspaceStore();
const configStore = new AgentConfigStore();
const agentModelStateStore = new AgentModelStateStore();
const workspaceConfigStore = new WorkspaceConfigStore();
const globalConfigStore = new GlobalConfigStore();
const attachmentStore = new AttachmentStore(resolveOrbitDataRoot());

// --- Runtime availability ---
const PROBE_INTERVAL_MS = Number(process.env.ORBIT_RUNTIME_PROBE_INTERVAL_MS ?? 60000);
const AUTO_PORT_RETRY_LIMIT = 10;
const SHUTDOWN_FORCE_EXIT_MS = 2000;
let runtimeAvailability: Map<string, RuntimeProbeResult> = new Map();
let probeTimer: ReturnType<typeof setInterval> | null = null;
let shuttingDown = false;
const modelProbeStates = new Map<string, Map<AgentConfig["runtime"], AgentModelProbeState>>();
// 斜杠命令主动探测去重（issue #160 收尾）：多页面同时打开 "/" 菜单时只拉起
// 一次 runtime 探测，同一会话同一员工的并发请求共享同一个 Promise。
const commandProbeInFlight = new Map<string, Promise<AgentCommandsSnapshot>>();

async function probeRuntimes(): Promise<void> {
  const results = await probeAllRuntimes();
  let changed = false;
  for (const result of results) {
    const previous = runtimeAvailability.get(result.runtime);
    if (!previous || previous.available !== result.available) {
      changed = true;
    }
    runtimeAvailability.set(result.runtime, result);
  }
  console.log(
    "[orbit] runtime availability: " +
    results.map((r) => `${r.runtime}=${r.available ? "found" : "missing"}`).join(", "),
  );
  if (changed) {
    sseHub.publish({ type: "runtime.availability.updated", availability: getRuntimeAvailabilityArray() });
  }
}

// 模型探针在飞去重：同一工作区同一运行时的并发请求共享一次真实探测。
// 昂贵的是 app-server 冷启动与首个 session/new（实测热态 3–6s、冷态 14–20s），
// 重复并发只会互相拖慢。只共享探测本身；每个调用方仍按自己的目标与存储键
// 回写快照，currentValueSource 与会话优先等既有合同不变。
const modelProbeInFlight = new Map<string, Promise<AgentModelStateSnapshot | null>>();

function sharedModelProbe(
  workspaceId: string,
  definition: Parameters<typeof probeAcpModelState>[0],
  agentId: string,
  cwd: string,
): Promise<AgentModelStateSnapshot | null> {
  const key = `${workspaceId}\n${definition.kind}`;
  const inFlight = modelProbeInFlight.get(key);
  if (inFlight) return inFlight;
  const promise = probeAcpModelState(definition, { agentId, cwd });
  modelProbeInFlight.set(key, promise);
  const cleanup = () => {
    if (modelProbeInFlight.get(key) === promise) modelProbeInFlight.delete(key);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

async function probeConfiguredAgentModels(
  force = false,
  runtimeFilter?: AgentConfig["runtime"],
  targetAgentId?: string,
  targetWorkspaceId?: string,
  targetConversationId?: string,
): Promise<void> {
  const workspaceId = targetWorkspaceId || activeWorkspaceId;
  if (!workspaceId) return;
  const workspace = workspaceStore.get(workspaceId);
  if (!workspace) return;

  const existing = agentModelStateStore.load(workspaceId);
  const targetsByRuntime = new Map<AgentConfig["runtime"], Array<Pick<AgentConfig, "id" | "runtime">>>();
  if (runtimeFilter && targetAgentId) {
    targetsByRuntime.set(runtimeFilter, [{ id: targetAgentId, runtime: runtimeFilter }]);
    if (!force) {
      // 定点非强制（监工面板打开等）且已有同运行时快照：先返回快照、后台刷新
      // （stale-while-revalidate）。冷探针实测 3–20s，让界面干等没有收益；
      // 刷新完成后经既有 SSE agent.model_state 回推新快照，updatedAt 仍以真实
      // 探针完成时刻为准，不做假刷新。无快照时仍同步探测（无旧数据可先行展示）。
      const storageKey = targetAgentId === INTERNAL_SUPERVISOR_ID && targetConversationId !== undefined
        ? supervisorStorageKey(targetConversationId)
        : targetAgentId;
      if (existing[storageKey]?.runtimeKind === runtimeFilter) {
        void executeModelProbes(workspaceId, workspace, targetsByRuntime, targetConversationId).catch(() => {});
        return;
      }
    }
  } else {
    for (const config of configStore.load(workspaceId)) {
      if (runtimeFilter && config.runtime !== runtimeFilter) continue;
      const snapshot = existing[config.id];
      const probeState = modelProbeStates.get(workspaceId)?.get(config.runtime);
      if (!force && snapshot?.runtimeKind === config.runtime && probeState?.status !== "error") continue;
      const targets = targetsByRuntime.get(config.runtime) ?? [];
      targets.push(config);
      targetsByRuntime.set(config.runtime, targets);
    }
  }

  await executeModelProbes(workspaceId, workspace, targetsByRuntime, targetConversationId);
}

async function executeModelProbes(
  workspaceId: string,
  workspace: Pick<WorkspaceInfo, "path">,
  targetsByRuntime: Map<AgentConfig["runtime"], Array<Pick<AgentConfig, "id" | "runtime">>>,
  targetConversationId?: string,
): Promise<void> {
  const existing = agentModelStateStore.load(workspaceId);
  await Promise.all([...targetsByRuntime.entries()].map(async ([runtimeKind, targets]) => {
    const registration = defaultAcpRunnerRegistry.get(runtimeKind);
    if (!registration) {
      setModelProbeState(workspaceId, runtimeKind, {
        runtimeKind,
        status: "error",
        message: "该运行时不可用。",
      });
      return;
    }
    setModelProbeState(workspaceId, runtimeKind, { runtimeKind, status: "loading" });
    try {
      const first = targets[0]!;
      const snapshot = await sharedModelProbe(workspaceId, registration.definition, first.id, workspace.path);
      if (!snapshot) {
        setModelProbeState(workspaceId, runtimeKind, {
          runtimeKind,
          status: "unsupported",
          message: "该运行时未提供可选模型列表。",
        });
        return;
      }
      setModelProbeState(workspaceId, runtimeKind, {
        runtimeKind,
        status: snapshot.choices.length > 0 ? "ready" : "unsupported",
        ...(snapshot.choices.length === 0 ? { message: "该运行时未提供可选模型列表。" } : {}),
        updatedAt: snapshot.updatedAt,
      });
      for (const target of targets) {
        // 监工快照按会话隔离（issue #153）：存储键带会话后缀，
        // 事件带 conversationId 以便 SSE 按页面过滤。
        const isSupervisor = target.id === INTERNAL_SUPERVISOR_ID && targetConversationId !== undefined;
        const storageKey = isSupervisor ? supervisorStorageKey(targetConversationId!) : target.id;
        const previous = existing[storageKey];
        const hasSessionValue = previous?.runtimeKind === runtimeKind && previous.currentValueSource === "session";
        // 探针只是预览（Dot 0055 合同）：已有会话确认状态时，探针写回不得
        // 覆盖会话已确认的思考强度当前值，也不得把变体快照降级回基础
        // 模型形态——两处都与 currentValue 一样以会话值为准（复核 P1/P2）。
        const reasoning = hasSessionValue && previous.reasoning && snapshot.reasoning?.configId === previous.reasoning.configId
          ? { ...snapshot.reasoning, currentValue: previous.reasoning.currentValue, currentValueSource: "session" as const }
          : hasSessionValue && previous.reasoning && !snapshot.reasoning
            ? previous.reasoning
            : snapshot.reasoning;
        const keepVariant = hasSessionValue &&
          previous.modelApplyPath === "session_model" &&
          snapshot.modelApplyPath !== "session_model";
        const targetSnapshot = {
          ...snapshot,
          agentId: target.id,
          currentValue: hasSessionValue ? previous.currentValue : undefined,
          currentValueSource: hasSessionValue ? "session" as const : "probe" as const,
          ...(reasoning ? { reasoning } : {}),
          ...(hasSessionValue && previous.mode && previous.mode.configId === snapshot.mode?.configId
            ? { mode: { ...snapshot.mode, currentValue: previous.mode.currentValue, currentValueSource: "session" as const } }
            : {}),
          ...(keepVariant
            ? { choices: previous.choices, configId: previous.configId, modelApplyPath: "session_model" as const }
            : {}),
        };
        agentModelStateStore.update(workspaceId, targetSnapshot, storageKey);
        sseHub.publish({
          type: "agent.model_state",
          workspaceId,
          agentId: target.id,
          modelState: targetSnapshot,
          ...(isSupervisor ? { conversationId: targetConversationId! } : {}),
        });
      }
    } catch (error) {
      setModelProbeState(workspaceId, runtimeKind, {
        runtimeKind,
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      });
      console.warn(
        `[orbit] model discovery failed for ${registration.definition.displayName}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }));
}

function setModelProbeState(workspaceId: string, runtime: AgentConfig["runtime"], state: AgentModelProbeState): void {
  const states = modelProbeStates.get(workspaceId) ?? new Map<AgentConfig["runtime"], AgentModelProbeState>();
  states.set(runtime, state);
  modelProbeStates.set(workspaceId, states);
}

function modelProbeStateFor(
  workspaceId: string,
  runtime: AgentConfig["runtime"],
  snapshot?: AgentModelWithState,
): AgentModelProbeState {
  const known = modelProbeStates.get(workspaceId)?.get(runtime);
  if (known) return known;
  if (snapshot?.runtimeKind === runtime) {
    return {
      runtimeKind: runtime,
      status: snapshot.choices.length > 0 ? "ready" : "unsupported",
      ...(snapshot.choices.length === 0 ? { message: "该运行时未提供可选模型列表。" } : {}),
      updatedAt: snapshot.updatedAt,
    };
  }
  return { runtimeKind: runtime, status: "idle" };
}

type AgentModelWithState = NonNullable<AgentConfigWithModelState["modelState"]>;

function configsWithModelState(workspaceId: string): AgentConfigWithModelState[] {
  const modelStates = agentModelStateStore.load(workspaceId);
  return configStore.load(workspaceId).map((config) => ({
    ...config,
    modelState: modelStates[config.id],
    modelProbe: modelProbeStateFor(workspaceId, config.runtime, modelStates[config.id]),
  }));
}

function startPeriodicProbe(): void {
  if (probeTimer) return;
  probeTimer = setInterval(() => {
    probeRuntimes().catch((err) => {
      serviceLog?.write("probe_failed");
      console.warn("[orbit] periodic runtime probe failed:", err instanceof Error ? err.message : String(err));
    });
  }, PROBE_INTERVAL_MS);
  // Prevent timer from keeping the process alive during tests
  if (probeTimer && typeof probeTimer === "object" && "unref" in probeTimer) {
    (probeTimer as NodeJS.Timeout).unref();
  }
}

function stopPeriodicProbe(): void {
  if (probeTimer) {
    clearInterval(probeTimer);
    probeTimer = null;
  }
}

function getRuntimeAvailabilityArray(): RuntimeProbeResult[] {
  return Array.from(runtimeAvailability.values());
}

function runtimeAvailable(runtime: string): boolean {
  const result = runtimeAvailability.get(runtimeKindToCliKey(runtime));
  return result?.available ?? false;
}

// Add the owning workspace at the server boundary so older core components can
// keep publishing conversation events without knowing transport concerns.
eventBus.subscribe((event) => {
  if (event.type === "runtime.activity") return;
  let scopedEvent = event;
  if (event.type !== "events.gap" && "conversationId" in event && event.workspaceId === undefined) {
    // agent.model_state 的 conversationId 是可选的（issue #153），缺失时不做推断。
    const eventConversationId = event.conversationId;
    if (eventConversationId !== undefined) {
      const matches = [...contextMap.keys()].filter((key) => key.endsWith(`:${eventConversationId}`));
      // An unscoped legacy event is safe to infer only when the conversation id
      // is unique in this process. Otherwise dropping it is safer than leaking
      // one workspace's activity into another page.
      if (matches.length === 1) {
        const key = matches[0]!;
        scopedEvent = { ...event, workspaceId: key.slice(0, key.length - eventConversationId.length - 1) };
      } else if (matches.length > 1) {
        return;
      }
    }
  }
  sseHub.publish(scopedEvent);
  // After agent.status events, push running.updated if summaries changed
  if (event.type === "agent.status") {
    pushRunningSummaries();
  }
  // 大脑正门 v1：运行观察 + 事件账本。
  // **必须与 run 生命周期隔离**：EventBus 的订阅是同步的，这里一旦抛错会
  // 沿 publish 传回 RunManager，把已成功结算的运行改写成 model_error（P1-3）。
  // 观察器的异常只影响看板数据，账本写失败的只影响事件可读性，都不许波及运行。
  try {
    brainObserver.observe(scopedEvent);
  } catch (error) {
    reportBrainDegradation("observer", error);
  }
  try {
    recordBrainEvent(scopedEvent);
  } catch (error) {
    reportBrainDegradation("event-log", error);
  }
  // 模型归属不再在终态回填：改由 `run.modelConfirmed` 事件在**运行期间**登记，
  // 精确绑定该 run（P1-4）。终态后从席位共享快照取值既读错时间，也读错归属。
});


/**
 * 大脑侧降级报告：只记一次日志，不抛、不改运行终态。
 *
 * 账本写失败会让事件缺失，因此必须可见（打到 stderr），
 * 但不许把这条路径的异常回抛给 RunManager。
 */
const reportedBrainDegradations = new Set<string>();
function reportBrainDegradation(part: string, _error: unknown): void {
  if (reportedBrainDegradations.has(part)) return;
  reportedBrainDegradations.add(part);
  serviceLog?.write(part === "observer" ? "observer_failed" : "events_failed");
  console.error(`[orbit] brain ${part} degraded`);
}

/**
 * 把 run 生命周期写入持久事件账本。
 *
 * 只写四类：完成、失败、取消、待审批。其余（心跳、availability、model_state）
 * 不进账本，避免噪声淹没真正需要 Muse 看见的事件。
 */
function recordBrainEvent(event: RuntimeEvent): void {
  const base = {
    workspaceId: "workspaceId" in event && typeof event.workspaceId === "string" ? event.workspaceId : "",
    conversationId: "conversationId" in event && typeof event.conversationId === "string" ? event.conversationId : "",
    occurredAt: new Date().toISOString(),
    source: "runtime" as const,
  };
  switch (event.type) {
    case "run.completed":
      brainEventLog.record({ ...base, kind: "run.completed", agentId: event.agentId, runId: event.runId });
      return;
    case "run.failed":
      brainEventLog.record({
        ...base, kind: "run.failed", agentId: event.agentId, runId: event.runId,
        reasonCode: event.reasonCode ?? event.runOutcome ?? "failed",
        promptCalls: event.promptCalls, bindingChanged: event.bindingChanged,
      });
      return;
    case "run.cancelled":
      brainEventLog.record({ ...base, kind: "run.cancelled", agentId: event.agentId, runId: event.runId });
      return;
    case "permission.requested":
      brainEventLog.record({
        ...base, kind: "permission.requested", agentId: event.permission.agentId,
        runId: event.permission.runId,
        approvalRef: approvalRef(event.permission.id),
        reasonCode: event.permission.kind ?? "permission",
      });
      return;
    default:
      return;
  }
}

let lastRunningSummariesJson = "";

function pushRunningSummaries(): void {
  const summaries = buildRunningSummaries();
  const json = JSON.stringify(summaries);
  if (json !== lastRunningSummariesJson) {
    lastRunningSummariesJson = json;
    sseHub.publish({ type: "running.updated", summaries });
  }
}

// --- Last-active persistence ---
type LastActive = { workspaceId: string; conversationId: string };
const lastActivePath = path.join(resolveOrbitDataRoot(), "last-active.json");

function loadLastActive(): LastActive | null {
  return readLastActive(lastActivePath) ?? null;
}

function saveLastActive(workspaceId: string, conversationId: string): void {
  loadLastActive();
  const dir = path.dirname(lastActivePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = lastActivePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ workspaceId, conversationId }, null, 2) + os.EOL);
  fs.renameSync(tmp, lastActivePath);
}

function clearLastActive(): void {
  loadLastActive();
  try {
    fs.rmSync(lastActivePath, { force: true });
  } catch {
    // best effort
  }
}

// --- Active context state ---
let activeWorkspaceId = "";
let activeConversationId = "";
let activeWorkspace: WorkspaceInfo = EMPTY_WORKSPACE;
let activeConversation: ConversationInfo = EMPTY_CONVERSATION;
let allConfigs: AgentConfig[] = [];
let conversationStore: ConversationStore;
let sessionStore: SessionStore | null = null;

// --- Context map (multi-conversation parallel support) ---
const MAX_ACTIVE_CONTEXTS = 10;
const contextMap = new Map<string, ConversationContext>();
const contextLru: string[] = [];

function contextKey(workspaceId: string, conversationId: string): string {
  return `${workspaceId}:${conversationId}`;
}

/** Resolve page-owned context. Query parameters are the public API contract;
 * the active pointers are retained only as a compatibility fallback for old clients. */
function resolveTargetDetailed(url: URL, requireConversation = true) {
  return resolveTargetDetails(
    url,
    { activeWorkspaceId, activeConversationId },
    {
      workspace: (id) => Boolean(workspaceStore.get(id)),
      conversation: (ws, conv) => Boolean(conversationStore.get(ws, conv)),
    },
    requireConversation,
  );
}

function resolveTarget(url: URL, requireConversation = true): RequestTarget | null {
  return resolveTargetDetailed(url, requireConversation).target;
}

/** 上传类端点的目标缺失文案：未知会话是 404（与 /api/messages 一致），
 * 无会话/无工作区是 409（调用方补齐上下文后可重试）。 */
const TARGET_MISSING_MESSAGES: Record<TargetMissingReason, string> = {
  missing_workspace: "请先选择或创建工作区，再上传附件。",
  missing_conversation: "当前没有可接收附件的会话，请先创建或选择一个会话。",
  unknown_conversation: "会话不存在或已被删除。",
};

function contextForTarget(target: RequestTarget | null): ConversationContext | null {
  if (!target) return null;
  if (!target.workspaceId || !target.conversationId) return null;
  if (!workspaceStore.get(target.workspaceId) || !conversationStore.get(target.workspaceId, target.conversationId)) return null;
  return getOrCreateContext(target.workspaceId, target.conversationId);
}

function conversationStoreFor(workspaceId: string): ConversationStore {
  return workspaceId === activeWorkspaceId ? conversationStore : new ConversationStore();
}

function getOrCreateContext(workspaceId: string, conversationId: string): ConversationContext {
  const key = contextKey(workspaceId, conversationId);
  const existing = contextMap.get(key);
  if (existing) {
    touchLru(key);
    return existing;
  }
  evictIfNeeded();
  const ctx = createContext(workspaceId, conversationId);
  contextMap.set(key, ctx);
  noteCompactionCoverageStart(workspaceId, conversationId);
  touchLru(key);
  return ctx;
}

function touchLru(key: string): void {
  const idx = contextLru.indexOf(key);
  if (idx !== -1) contextLru.splice(idx, 1);
  contextLru.push(key);
}

function evictIfNeeded(): void {
  while (contextMap.size >= MAX_ACTIVE_CONTEXTS) {
    let evicted = false;
    for (const key of contextLru) {
      const ctx = contextMap.get(key);
      if (ctx && !ctx.hasRunningOrQueued()) {
        ctx.dispose();
        contextMap.delete(key);
        const idx = contextLru.indexOf(key);
        if (idx !== -1) contextLru.splice(idx, 1);
        evicted = true;
        break;
      }
    }
    if (!evicted) {
      console.warn("[orbit] LRU eviction skipped: all active contexts have running agents");
      break;
    }
  }
}

function disposeContext(workspaceId: string, conversationId: string): void {
  const key = contextKey(workspaceId, conversationId);
  const ctx = contextMap.get(key);
  if (ctx) {
    ctx.dispose();
    contextMap.delete(key);
    const idx = contextLru.indexOf(key);
    if (idx !== -1) contextLru.splice(idx, 1);
  }
}

function disposeWorkspaceContexts(workspaceId: string): void {
  const keysToRemove: string[] = [];
  for (const key of contextMap.keys()) {
    if (key.startsWith(`${workspaceId}:`)) {
      keysToRemove.push(key);
    }
  }
  for (const key of keysToRemove) {
    contextMap.get(key)?.dispose();
    contextMap.delete(key);
    const idx = contextLru.indexOf(key);
    if (idx !== -1) contextLru.splice(idx, 1);
  }
}

function createContext(workspaceId: string, conversationId: string): ConversationContext {
  const configs = configStore.load(workspaceId);
  const enabledConfigs = configs.filter((c) => c.enabled);
  const ws = workspaceStore.get(workspaceId);
  const profiles = configsToProfiles(enabledConfigs, ws!.path);
  const sessStore = new SessionStore(workspaceStore.sessionsDir(workspaceId));
  const workspaceConfig = workspaceConfigStore.load(workspaceId);
  const conversation = conversationStoreFor(workspaceId).get(workspaceId, conversationId);
  return new ConversationContext({
    approvalLog: brainEventLog,
    workspaceId,
    conversationId,
    profiles,
    eventBus,
    sessionStore: sessStore,
    workspaceStore,
    workspaceConfig,
    globalConfig: globalConfigStore.load(),
    interactionMode: conversation?.interactionMode,
    supervisorConfig: conversation?.supervisorConfig,
    lastDirectAgentId: conversation?.lastDirectAgentId,
    // 模型快照桥（issue #142）：runtime 返回的模型列表/当前值写穿到 workspace
    // 级存储，同时广播给 UI；读取供池复用捷径补发偏好。
    // 监工按会话隔离（issue #153）：所有会话共用 agentId "supervisor"，
    // 存储键须带会话后缀，事件须带 conversationId 才能按页面过滤。
    modelState: {
      load: (agentId) => agentModelStateStore.get(
        workspaceId,
        agentId === INTERNAL_SUPERVISOR_ID ? supervisorStorageKey(conversationId) : agentId,
      ),
      update: (snapshot) => {
        const isSupervisor = snapshot.agentId === INTERNAL_SUPERVISOR_ID;
        agentModelStateStore.update(
          workspaceId,
          snapshot,
          isSupervisor ? supervisorStorageKey(conversationId) : snapshot.agentId,
        );
        sseHub.publish({
          type: "agent.model_state",
          workspaceId,
          agentId: snapshot.agentId,
          modelState: snapshot,
          ...(isSupervisor ? { conversationId } : {}),
        });
      },
    },
    onConversationPatch: (patch) => {
      try {
        const store = workspaceId === activeWorkspaceId ? conversationStore : new ConversationStore();
        const updated = store.update(workspaceId, conversationId, patch);
        if (workspaceId === activeWorkspaceId && conversationId === activeConversationId) {
          activeConversation = toActiveConversation(updated);
        }
        return true;
      } catch {
        // 持久化失败不阻断路由流程；模式仍在本会话上下文中生效。
        // 返回 false 供显式设置默认接收人的路径回滚内存并报错（Dot
        // 0096：此前静默吞掉落盘失败，会让内存已改、磁盘未改而响应
        // 仍报成功）；其余调用方忽略返回值，行为不变。
        return false;
      }
    },
  });
}

function getActiveContext(): ConversationContext | null {
  if (!activeWorkspaceId || !activeConversationId) return null;
  return contextMap.get(contextKey(activeWorkspaceId, activeConversationId)) ?? null;
}

function buildRunningSummaries(): RunningSummary[] {
  const summaries: RunningSummary[] = [];
  for (const [key, ctx] of contextMap) {
    const running = ctx.agents.states().filter((s) => s.status === "running").map((s) => s.id);
    if (running.length > 0) {
      const separatorIdx = key.indexOf(":");
      const wsId = key.slice(0, separatorIdx);
      const convId = key.slice(separatorIdx + 1);
      summaries.push({ workspaceId: wsId, conversationId: convId, runningAgentIds: running });
    }
  }
  return summaries;
}

// --- Context lifecycle ---

function initActiveContext(): void {
  conversationStore = new ConversationStore();

  const last = loadLastActive();
  if (!last) {
    return;
  }

  const ws = workspaceStore.get(last.workspaceId);
  if (!ws) {
    clearLastActive();
    return;
  }

  activeWorkspaceId = ws.id;
  activeWorkspace = { id: ws.id, name: ws.name, path: ws.path };
  workspaceStore.touchLastOpened(activeWorkspaceId);
  sessionStore = new SessionStore(workspaceStore.sessionsDir(activeWorkspaceId));
  allConfigs = configStore.load(activeWorkspaceId);

  const conversation = last.conversationId ? conversationStore.get(activeWorkspaceId, last.conversationId) : null;
  if (conversation) {
    activateConversation(conversation);
  } else {
    activeConversationId = "";
    activeConversation = EMPTY_CONVERSATION;
    saveLastActive(activeWorkspaceId, activeConversationId);
  }
}

function activateConversation(conversation: Conversation, shouldTouchLastOpened = true): void {
  // No dispose of old context — it stays alive in the map for parallel execution
  activeConversationId = conversation.id;
  activeConversation = toActiveConversation(conversation);

  // Issue #77: Only touch lastOpenedAt when creating a conversation or first opening it,
  // not when switching between existing conversations. This prevents the conversation
  // list from reordering when the user simply clicks to view a different conversation.
  if (shouldTouchLastOpened) {
    conversationStore.touchLastOpened(activeWorkspaceId, activeConversationId);
  }

  saveLastActive(activeWorkspaceId, activeConversationId);
  // Ensure context exists in map (creates lazily if needed)
  getOrCreateContext(activeWorkspaceId, activeConversationId);
}

function switchWorkspace(workspaceId: string): void {
  if (workspaceId === activeWorkspaceId) return;
  // No running-agent check — agents continue in background

  const ws = workspaceStore.get(workspaceId);
  if (!ws) throw new Error(`Workspace not found: ${workspaceId}`);

  activeWorkspaceId = workspaceId;
  activeWorkspace = { id: ws.id, name: ws.name, path: ws.path };
  workspaceStore.touchLastOpened(workspaceId);

  sessionStore = new SessionStore(workspaceStore.sessionsDir(activeWorkspaceId));
  conversationStore = new ConversationStore();
  allConfigs = configStore.load(activeWorkspaceId);

  activeConversationId = "";
  activeConversation = EMPTY_CONVERSATION;
  saveLastActive(activeWorkspaceId, activeConversationId);

  // 切到新工作区后后台补齐缺失的模型快照，面板打开时不必冷等（非强制语义）。
  void probeConfiguredAgentModels(false, undefined, undefined, workspaceId).catch(() => {});
}

function refreshEnabledAgentsForWorkspace(workspaceId: string, configs: AgentConfig[]): void {
  const workspace = workspaceStore.get(workspaceId);
  if (!workspace) return;
  const enabledConfigs = configs.filter((c) => c.enabled);
  const profiles = configsToProfiles(enabledConfigs, workspace.path);

  // Refresh profiles for ALL contexts in the same workspace, not just the active one
  for (const [key, ctx] of contextMap) {
    if (key.startsWith(`${workspaceId}:`)) {
      ctx.refreshProfiles(profiles);
    }
  }
}

function clearActiveContext(): void {
  disposeWorkspaceContexts(activeWorkspaceId);
  activeWorkspaceId = "";
  activeConversationId = "";
  activeWorkspace = EMPTY_WORKSPACE;
  activeConversation = EMPTY_CONVERSATION;
  allConfigs = [];
  sessionStore = null;
  clearLastActive();
}

function clearActiveConversation(): void {
  // Don't dispose — just clear the active pointer
  activeConversationId = "";
  activeConversation = EMPTY_CONVERSATION;
  saveLastActive(activeWorkspaceId, activeConversationId);
}

/**
 * 附件下载名：优先使用会话消息历史里记录的用户原始文件名；存储文件名是
 * `<id>.<ext>`，直接下发会让"用户说明.txt"下载成 UUID 名。
 *
 * 展示文件名存在附件目录的索引里（commit 时写入），下载只读这个小文件；
 * 早于索引的历史附件才扫描一次历史并回填，避免每次下载都同步读取全部
 * 历史分片（长会话单次上百毫秒，一条多图消息会阻塞事件循环）。
 */
async function resolveAttachmentFilename(
  workspaceId: string,
  conversationId: string,
  attachmentId: string,
): Promise<string | null> {
  const indexed = await attachmentStore.attachmentFilename(workspaceId, conversationId, attachmentId);
  if (indexed) return indexed;

  const ctx = contextMap.get(contextKey(workspaceId, conversationId));
  const scanned = ctx
    ? ctx.messages.attachmentFilename(attachmentId)
    // 该会话当前没有活动上下文：只读打开消息历史，不做任何写入。
    : new MessageStore(
      path.join(workspaceStore.channelsDir(workspaceId, conversationId), "messages.json"),
      { historyRead: true },
    ).attachmentFilename(attachmentId);
  if (scanned) {
    await attachmentStore.rememberAttachmentFilename(workspaceId, conversationId, attachmentId, scanned);
  }
  return scanned;
}

function currentAgentStates() {
  const ctx = getActiveContext();
  if (ctx) {
    return ctx.agents.states().map((s) => ({
      ...s,
      runtimeAvailable: runtimeAvailable(s.runtime),
    }));
  }
  return allConfigs
    .filter((config) => config.enabled)
    .map((config, index) => ({
      id: config.id,
      label: config.name,
      runtime: config.runtime,
      status: "idle" as const,
      selected: index === 0,
      runtimeAvailable: runtimeAvailable(config.runtime),
    }));
}


// --- 检查点（第二步 v1）：独立端点组 + 独立开关；只读聚合经 graph DTO 旁路。 ---

const checkpointConfig = checkpointConfigFromEnv();
const handoffLocks = new Map<string, Promise<void>>();

async function withCheckpointLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = handoffLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  handoffLocks.set(key, previous.then(() => current));
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * 压缩标记捕获的覆盖起点（第三步试点）：捕获开启时，每个会话在本进程内
 * 首次被触及时记一条 coverage_start，派生层据此给出覆盖区间。落盘失败只
 * 影响覆盖记录，绝不阻断上下文创建。
 */
const compactionCoverageStarted = new Set<string>();
function noteCompactionCoverageStart(workspaceId: string, conversationId: string): void {
  if (!compactionCaptureEnabled()) return;
  const key = `${workspaceId}:${conversationId}`;
  if (compactionCoverageStarted.has(key)) return;
  compactionCoverageStarted.add(key);
  try {
    appendEngineEvent(workspaceStore.channelsDir(workspaceId, conversationId), {
      kind: "coverage_start",
      runtime: COMPACTION_PILOT_RUNTIME,
      observedAt: new Date().toISOString(),
      schemaVersion: ENGINE_EVENTS_SCHEMA_VERSION,
    });
  } catch { /* 旁路落盘失败不伤主链 */ }
}

/** 已观测压缩标记的落盘：AgentSession 经事件总线发来元数据，服务端在此落旁路文件。 */
eventBus.subscribe((event) => {
  if (event.type !== "run.compactionMarker") return;
  if (!compactionCaptureEnabled()) return;
  if (!event.workspaceId) return;
  try {
    appendEngineEvent(workspaceStore.channelsDir(event.workspaceId, event.conversationId), {
      kind: "compaction_marker",
      runtime: COMPACTION_PILOT_RUNTIME,
      agentId: event.agentId,
      runId: event.runId,
      sessionId: event.sessionId,
      ...(event.messageId ? { messageId: event.messageId } : {}),
      observedAt: new Date().toISOString(),
      schemaVersion: ENGINE_EVENTS_SCHEMA_VERSION,
    });
  } catch { /* 旁路落盘失败只置覆盖降级，绝不伤 run */ }
});

/**
 * 把「已观测压缩标记」派生并入会话状态 DTO（第三步试点）。捕获关闭、会话
 * 状态关闭或从未产生事件文件时不挂任何字段——DTO 与试点前逐字段一致。
 * 派生失败只缺省，不拖垮 graph。
 */
function attachCompactionToGraph(graph: ConversationGraph, workspaceId: string, conversationId: string): void {
  if (!graph.sessions.enabled || !compactionCaptureEnabled()) return;
  try {
    const read = readEngineEvents(workspaceStore.channelsDir(workspaceId, conversationId));
    if (!read.exists) return;
    const { coverage, byAgent } = buildCompactionDerivation({ read, agents: graph.sessions.agents });
    graph.sessions.compactionCoverage = coverage;
    for (const agent of graph.sessions.agents) {
      // 事件文件里只会有试点引擎的标记（唯一生产者），按 agentId 挂载即可，
      // 不依赖 DTO 里 runtime 是否在场（历史员工在冷进程下可能没有 runtime）。
      const view = byAgent.get(agent.agentId);
      if (view) {
        agent.compaction = view;
        continue;
      }
      if (agent.runtime === COMPACTION_PILOT_RUNTIME && coverage.intervals.length > 0) {
        agent.compaction = { markerSegmentCount: 0, unassignedSegmentCount: 0, segments: [] };
      }
    }
  } catch { /* 派生失败只缺省 */ }
}

function checkpointsBlockFor(workspaceId: string, conversationId: string, enabled: boolean): ConversationGraphCheckpoints {
  const writeEnabled = checkpointsWriteEnabled();
  if (!enabled) return emptyCheckpoints(false, writeEnabled, false, checkpointConfig);
  try {
    const conversationDir = workspaceStore.channelsDir(workspaceId, conversationId);
    return summarizeCheckpoints({
      conversationDir,
      workspaceConversationsRoot: path.dirname(conversationDir),
      writeEnabled,
      config: checkpointConfig,
    });
  } catch {
    return emptyCheckpoints(true, writeEnabled, true, checkpointConfig);
  }
}

function sendCheckpointError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof CheckpointError) {
    const status = error.code === "cap-count" || error.code === "cap-bytes" || error.code === "snapshot-changed" || error.code === "excerpt-stale"
      ? 409
      : error.code === "not-found" || error.code === "snapshot-missing"
        ? 404
        : error.code === "invalid-id"
          ? 400
          : 422;
    sendJson(res, status, { ok: false, code: error.code, message: error.message });
    return;
  }
  sendJson(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) });
}

/** 以同一份落盘快照派生第一步会话状态与问题台（与 graph DTO 同一实现）。 */
function checkpointDerivations(
  target: RequestTarget,
  ctx: ConversationContext,
  snapshot: ConversationSnapshot,
): { sessions: ConversationGraphSessions; problems: ConversationGraphProblems } {
  const agentLabels = new Map<AgentId, string>();
  const agentRuntimes = new Map<AgentId, string>();
  for (const agentState of ctx.agents.states()) {
    agentLabels.set(agentState.id, agentState.label);
    agentRuntimes.set(agentState.id, agentState.runtime);
  }
  const graph = buildConversationGraph({
    workspaceId: target.workspaceId,
    conversationId: target.conversationId,
    messages: snapshot.messages,
    agentLabels,
    agentRuntimes,
    includeProblems: true,
    includeSessions: true,
  });
  return { sessions: graph.sessions, problems: graph.problems };
}

function handoffMaterialFor(
  target: RequestTarget,
  ctx: ConversationContext,
  conversationDir: string,
  manifest: CheckpointManifest,
) {
  const snapshot = readConversationSnapshot(conversationDir);
  const { sessions, problems } = checkpointDerivations(target, ctx, snapshot);
  const material = assembleHandoffMaterial({
    checkpointId: manifest.checkpointId,
    checkpointCreatedAt: manifest.createdAt,
    contentKey: manifest.contentKey,
    sourceConversationId: target.conversationId,
    sourceConversationName: conversationStoreFor(target.workspaceId).get(target.workspaceId, target.conversationId)?.name,
    messageCount: snapshot.messages.length,
    sourceFrom: snapshot.messages[0]?.createdAt,
    sourceTo: snapshot.messages.at(-1)?.createdAt,
    segmentCount: sessions.agents.reduce((sum, agent) => sum + agent.segmentCount, 0),
    switchCount: sessions.agents.reduce((sum, agent) => sum + agent.switchCount, 0),
    problemItems: problems.items.map((item) => ({ id: item.id, kind: item.kind, text: item.text, createdAt: item.createdAt })),
    recentMessages: snapshot.messages,
  });
  return { snapshot, material };
}

/**
 * 启动恢复：交接操作若停在 entry_written/verified，先回读新会话的入口
 * 消息核对（id + 内容 hash + 检查点标识），对得上才补写 handoff.json 并
 * 标 done；对不上或会话已建未写入口的保持原状态，留待下次交接请求续步。
 */
function reconcileHandoffOperationsAtStartup(): void {
  try {
    for (const workspace of workspaceStore.list()) {
      const store = conversationStoreFor(workspace.id);
      for (const conversation of store.list(workspace.id)) {
        const conversationDir = workspaceStore.channelsDir(workspace.id, conversation.id);
        let names: string[] = [];
        try {
          names = fs.readdirSync(path.join(conversationDir, "archives"), { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && entry.name.startsWith("ckpt-"))
            .map((entry) => entry.name);
        } catch {
          continue;
        }
        for (const name of names) {
          const packageDir = path.join(conversationDir, "archives", name);
          for (const op of readOperations(packageDir)) {
            if (op.state !== "entry_written" && op.state !== "verified") continue;
            if (!op.newConversationId || !op.entryMessageId || !op.entryTextSha256) continue;
            try {
              const history = new MessageStore(
                path.join(workspaceStore.channelsDir(workspace.id, op.newConversationId), "messages.json"),
                { historyRead: true },
              );
              const found = history.historySince(0).find((message) => message.id === op.entryMessageId);
              if (found && sha256Hex(found.content) === op.entryTextSha256 && found.content.includes(op.checkpointId)) {
                writeHandoffRecord(packageDir, {
                  checkpointId: op.checkpointId,
                  operationId: op.operationId,
                  newConversationId: op.newConversationId,
                  entryMessageId: op.entryMessageId,
                  completedAt: new Date().toISOString(),
                });
                writeOperation(packageDir, { ...op, state: "done" });
              }
            } catch { /* 单个操作恢复失败不阻断启动 */ }
          }
        }
      }
    }
  } catch { /* 恢复扫描失败不阻断启动 */ }
}

// --- Initialize ---
migrateChannelLayer();
initActiveContext();

/**
 * 初始化大脑正门 v1。
 *
 * 依赖全部取自既有事实源：workspaceStore / conversationStore / agentConfigStore /
 * runtimeAvailability / agentModelStateStore。新增能力不复制这些状态。
 */
function initBrainDoor(): void {
  brainDoor = createBrainDoor({
    baseDir: resolveOrbitDataRoot(),
    getWorkspace: (workspaceId) => {
      const workspace = workspaceStore.get(workspaceId);
      return workspace ? { id: workspace.id, path: workspace.path } : null;
    },
    hasConversation: (workspaceId, conversationId) => Boolean(conversationStore.get(workspaceId, conversationId)),
    listAgents: (workspaceId) => configStore.load(workspaceId),
    modelFacts: (workspaceId, agentId) => {
      const snapshot = agentModelStateStore.get(workspaceId, agentId);
      const configured = configStore.load(workspaceId).find((agent) => agent.id === agentId);
      const probeStatus = configured && modelProbeStates.get(workspaceId)?.get(configured.runtime)?.status;
      const stale = configured?.runtime === "antigravity" && (probeStatus === "error" || probeStatus === "unsupported");
      const choices = !stale && snapshot?.runtimeKind === configured?.runtime && Array.isArray(snapshot?.choices)
        ? snapshot!.choices.map((choice) => String((choice as { value?: unknown }).value ?? choice))
        : [];
      // 首选模型读**配置**里的 preferredModelId（AgentConfig，issue #142），
      // 这是"这一席位应当用哪个模型"的权威值。会话快照只说明上次跑过什么，
      // 不能替代配置意图。
      const configuredModel = configured?.model?.runtimeKind === configured?.runtime
        ? configured?.model?.preferredModelId : undefined;
      // **配置意图**：只有显式配置过才算。未配置就是 null，绝不用列表首项或
      // 上次会话值代填——那会让"未配置"绕过预检的 MODEL_NOT_SELECTED（P0-2）。
      // 配置意图与观测值（上次用过什么、有哪些可选）是三件事，互不代写。
      const preferred = typeof configuredModel === "string" && configuredModel.trim().length > 0
        ? configuredModel.trim()
        : null;
      return { preferredModelId: preferred, choices };
    },
    runtimeAvailable: (kind) => {
      // runtimeAvailability 以 runner 标识为键（如 codex-acp），
      // 而席位配置里是 AgentRuntimeKind（如 codex）。两者不同名，需显式映射。
      const probe = runtimeAvailability.get(kind) ?? runtimeAvailability.get(runtimeKindToCliKey(kind));
      return probe?.available === true;
    },
    versions: async (runtimeKind) => {
      // 真实来源：package.json / node_modules 实际安装的适配器包 / CLI --version。
      // 带 5 分钟缓存与 5 秒超时；读不到的单项返回 null（标 unknown，不阻断执行）。
      const facts = await readVersionFacts({
        projectRoot: process.cwd(),
        runtimeKind: runtimeKind || undefined,
        cliCommand: runtimeKind === "workbuddy" || runtimeKind === "antigravity"
          ? defaultAcpRunnerRegistry.get(runtimeKind)?.resolveProbeCommand() ?? null
          : runtimeKind === "claude-code" ? null : runtimeKind || null,
      });
      return {
        orbitBuildId: facts.orbitBuildId,
        adapterVersion: facts.adapterVersion,
        cliVersion: facts.cliVersion,
      };
    },
    createConversation: (workspaceId, name) => {
      const created = conversationStore.create(workspaceId, name);
      return { id: created.id };
    },
    reconcile: (intent) => {
      if (!workspaceStore.get(intent.workspaceId)) return;
      return reconcileDispatch(intent, conversationStoreFor(intent.workspaceId).list(intent.workspaceId)
        .map(({ id }) => ({ id, dir: workspaceStore.channelsDir(intent.workspaceId, id) })));
    },
    dispatchRun: ({ workspaceId, conversationId, agentId, content, approvalMode, operationId, reservedRunId }) => {
      const ctx = getOrCreateContext(workspaceId, conversationId);
      // 正门不解析 @ 文本：content 直接作为 prompt，agentId 显式给定。
      // 复用既有消息存储与 run 队列，因此回执/观察/账本全部沿用现有链路。
      const message = ctx.messages.add({
        kind: "user", content, status: "sent", approvalMode, operationId,
      });
      eventBus.publish({ type: "message.created", conversationId, message });
      const run = ctx.runManager.enqueueDispatch(agentId, content, message, reservedRunId);
      // A task row alone predates enqueue. Only a post-enqueue witness can
      // repair an interrupted receipt after restart.
      try {
        ctx.messages.markSeatReceipts(message.id, [{ name: agentId, agentId, state: "dispatched", runId: run.id }]);
      } catch { /* The run exists even if the redundant witness could not be saved. */ }
      return { runId: run.id };
    },
    observer: brainObserver,
    eventLog: brainEventLog,
    serviceLog,
  });
}

initBrainDoor();
// 启动即采一次基线，之后由 brainDoor 的定时器接管（P0-5：不依赖读 now）。
if (brainDoor !== null) (brainDoor as BrainDoor).sample();
reconcileHandoffOperationsAtStartup();
// 第三步试点：捕获开启时，为既有会话补记压缩标记覆盖起点（每进程每会话一次）。
if (compactionCaptureEnabled()) {
  try {
    for (const workspace of workspaceStore.list()) {
      for (const conversation of conversationStoreFor(workspace.id).list(workspace.id)) {
        noteCompactionCoverageStart(workspace.id, conversation.id);
      }
    }
  } catch { /* 覆盖起点补记失败不阻断启动 */ }
}
runHistoryCleanup();
runAttachmentDraftCleanup();

/**
 * 解析并校验监工配置（issue #153）。
 *
 * 模型取值不在当前列表里时不拒绝保存：运行时会在应用时提示并回退，
 * 提前拒绝会让用户在模型列表刷新不出来时无法保存其他改动。
 */
function parseSupervisorConfig(input: { runtime?: unknown; model?: unknown }):
  { config: SupervisorConfig } | { error: string } {
  if (!isAgentRuntimeKind(input.runtime)) {
    return { error: "监工运行时必须是 claude-code、codex、codebuddy、dsh、workbuddy 或 antigravity。" };
  }
  const runtime = input.runtime;
  if (input.model === undefined || input.model === null) return { config: { runtime } };
  if (typeof input.model !== "object" || Array.isArray(input.model)) {
    return { error: "监工模型配置格式不正确。" };
  }
  const model = input.model as { preferredModelId?: unknown; preferredReasoningValue?: unknown; preferredMode?: unknown; runtimeKind?: unknown };
  if (model.runtimeKind !== undefined && !isAgentRuntimeKind(model.runtimeKind)) {
    return { error: "监工模型配置格式不正确。" };
  }
  if (model.preferredModelId !== undefined
    && model.preferredModelId !== null
    && typeof model.preferredModelId !== "string") {
    return { error: "监工模型配置格式不正确。" };
  }
  if (model.preferredReasoningValue !== undefined
    && model.preferredReasoningValue !== null
    && typeof model.preferredReasoningValue !== "string") {
    return { error: "监工模型配置格式不正确。" };
  }
  const preferredModelId = typeof model.preferredModelId === "string"
    ? model.preferredModelId.trim()
    : "";
  const rejection = modelRejection(runtime, preferredModelId);
  if (rejection) return { error: rejection };
  if (preferredModelId.length > 512) {
    return { error: "监工模型标识过长。" };
  }
  const preferredReasoningValue = typeof model.preferredReasoningValue === "string"
    ? model.preferredReasoningValue.trim()
    : "";
  if (preferredReasoningValue.length > 512) {
    return { error: "监工思考强度标识过长。" };
  }
  if (model.preferredMode !== undefined && (runtime !== "antigravity" || typeof model.preferredMode !== "string"
    || !model.preferredMode.trim() || model.preferredMode.length > 128)) return { error: "无效的监工运行模式。" };
  const preferredMode = model.preferredMode?.trim();
  if (!preferredModelId && !preferredReasoningValue && !preferredMode) return { config: { runtime } };
  return {
    config: {
      runtime,
      model: {
        ...(preferredModelId ? { preferredModelId } : {}),
        ...(preferredMode ? { preferredMode } : {}),
        ...(preferredReasoningValue ? { preferredReasoningValue } : {}),
        runtimeKind: isAgentRuntimeKind(model.runtimeKind) ? model.runtimeKind : runtime,
      },
    },
  };
}

/**
 * 预览路由的授权根（PR #169 审查修复）：请求必须指明工作区，且只允许读它。
 * 缺参返回 400，工作区未知返回 403——都不回退到"全部工作区"。
 */
function previewRequestRoots(
  searchParams: URLSearchParams,
): { roots: string[] } | { status: 400 | 403; message: string } {
  const workspaceId = searchParams.get("workspaceId");
  if (!workspaceId) return { status: 400, message: "workspaceId is required." };
  const roots = previewRoots(workspaceId, workspaceStore.list());
  if (!roots) return { status: 403, message: "无法预览：该工作区不存在。" };
  return { roots };
}

// --- HTTP Server (created before probe to avoid blocking setup) ---
const server = http.createServer(async (req, res) => {
  try {
    // 无鉴权的本地 API 只服务本机页面（PR #169 审查修复）：绑定 127.0.0.1 之后
    // 仍存在 DNS rebinding——恶意页面用攻击者域名解析到回环地址，浏览器按同源
    // 发送请求，Host 却是攻击者域名。校验 Host 才能关掉这条读取路径。
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { ok: false, message: "Orbit 仅接受来自本机的请求。" });
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (url.pathname === "/api/quotas") {
      res.setHeader("Cache-Control", "private, no-store");
      if (req.method !== "GET" || req.headers["x-orbit-panel"] !== "quota"
        || (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)) {
        sendJson(res, 403, { ok: false });
        return;
      }
      sendJson(res, 200, await quotaCache.snapshot(url.searchParams.get("refresh") === "1"));
      return;
    }

    // SSE
    if (req.method === "GET" && url.pathname === "/events") {
      const lastEventId = Number(req.headers["last-event-id"]);
      sseHub.add(res, {
        workspaceId: url.searchParams.get("workspaceId") || undefined,
        conversationId: url.searchParams.get("conversationId") || undefined,
      }, Number.isFinite(lastEventId) ? lastEventId : undefined);
      return;
    }

    // 大脑正门 v1（结构化派活 / 现在看板 / 事件账本 / 证据采集）。
    // 放在同步路由链之前：这些端点需要 await，且路径前缀唯一，不会吞掉既有路由。
    if (brainDoor && url.pathname.startsWith("/api/brain/")) {
      try {
        if (await brainDoor.handle(req, url, res, sendJson)) return;
      } catch (error) {
        sendJson(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) });
        return;
      }
    }

    // State
    if (req.method === "GET" && url.pathname === "/api/state") {
      const target = resolveTarget(url, false);
      const ctx = target?.conversationId ? contextForTarget(target) : null;
      const workspace = target ? workspaceStore.get(target.workspaceId) : null;
      const conversation = target?.conversationId ? conversationStoreFor(target.workspaceId).get(target.workspaceId, target.conversationId) : null;
      const messages = ctx?.messages.list() ?? [];
      sendJson(res, 200, {
        workspace: workspace ? { id: workspace.id, name: workspace.name, path: workspace.path } : EMPTY_WORKSPACE,
        conversation: conversation ? toActiveConversation(conversation) : EMPTY_CONVERSATION,
        agents: ctx ? ctx.agents.states().map((s) => ({ ...s, runtimeAvailable: runtimeAvailable(s.runtime) })) : (target ? configsWithModelState(target.workspaceId).filter((c) => c.enabled).map((c, i) => ({ id: c.id, label: c.name, runtime: c.runtime, status: "idle" as const, selected: i === 0, runtimeAvailable: runtimeAvailable(c.runtime) })) : currentAgentStates()),
        messages: ctx?.runManager.projectLiveProcessState(messages) ?? messages,
        messageHistory: ctx?.messages.historyState() ?? emptyMessageHistory(),
        terminal: ctx?.transcripts.all() ?? {},
        runningSummaries: buildRunningSummaries(),
        runtimeAvailability: getRuntimeAvailabilityArray(),
        pendingPermissions: ctx?.pendingPermissions() ?? [],
        pendingElicitations: ctx?.pendingElicitations() ?? [],
        // 斜杠命令快照（issue #160）：只含已通告（runtime 通告或探测写回）的
        // 员工；未通告的员工缺 key，前端据此在菜单打开时主动探测一次。
        // 会话级监督可用性：监督启动不了（未配置/未注册/已停止/额度用尽）
        // 必须能被查到并显示，不能静默。null 表示本会话从未尝试监督。
        supervision: ctx ? resolveSupervisionAvailability(conversation, ctx.channelWatch.supervisionAvailability()) : null,
        agentCommands: ctx
          ? Object.fromEntries(
              Object.entries(ctx.availableCommands()).map(([agentId, commands]) => [
                agentId,
                { status: "ready" as const, commands } satisfies AgentCommandsSnapshot,
              ]),
            )
          : {},
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/work-analysis") {
      const workspaceId = url.searchParams.get("workspaceId") || activeWorkspaceId;
      if (!workspaceId || !workspaceStore.get(workspaceId)) {
        sendJson(res, 409, { ok: false, message: "Create or select a workspace before viewing work analysis." });
        return;
      }
      const requestedDays = Number(url.searchParams.get("days") ?? 30);
      const days = Number.isFinite(requestedDays) ? Math.max(1, Math.min(365, Math.floor(requestedDays))) : 30;
      sendJson(res, 200, buildWorkspaceWorkAnalysis({
        workspaceId,
        days,
        workspaceStore,
        conversationStore: conversationStoreFor(workspaceId),
        agentConfigStore: configStore,
      }));
      return;
    }

    // 指令链导图（工作树）：把会话落盘消息整形成父子链森林 DTO。
    // 历史以落盘为准：historySince(0) 读全部 shard，再以内存现势覆盖同 id；
    // 在跑状态与当前 plan 步经 RunManager 现势投影叠加（与 /api/state 同口径）。
    if (req.method === "GET" && url.pathname.startsWith("/api/conversations/") && url.pathname.endsWith("/graph")) {
      const parts = url.pathname.split("/");
      const convId = parts[3];
      if (!convId) { sendJson(res, 400, { ok: false, message: "Missing conversation id." }); return; }
      const target = resolveTarget(url);
      if (!target || target.conversationId !== convId) {
        sendJson(res, 409, { ok: false, message: "workspaceId and conversationId are required." });
        return;
      }
      const includeProblems = url.searchParams.get("problems") !== "0";
      const includeSessions = url.searchParams.get("sessions") !== "0";
      const includeCheckpoints = url.searchParams.get("checkpoints") !== "0";
      const ctx = contextForTarget(target);
      if (!ctx) {
        sendJson(res, 200, {
          workspaceId: target.workspaceId,
          conversationId: convId,
          generatedAt: new Date().toISOString(),
          roots: [],
          nodes: [],
          edges: [],
          problems: { enabled: includeProblems, items: [], clusters: [], totalItems: 0, truncated: false, dataIncomplete: false },
          sessions: { enabled: includeSessions, agents: [], hasUnknownIntervals: false },
          checkpoints: checkpointsBlockFor(target.workspaceId, convId, includeCheckpoints),
        });
        return;
      }
      const byId = new Map<string, ChatMessage>();
      for (const message of ctx.messages.historySince(0)) byId.set(message.id, message);
      for (const message of ctx.messages.list()) byId.set(message.id, message);
      const merged = [...byId.values()].sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      );
      const projected = ctx.runManager.projectLiveProcessState(merged);
      const agentLabels = new Map<AgentId, string>();
      const agentRuntimes = new Map<AgentId, string>();
      for (const agentState of ctx.agents.states()) {
        agentLabels.set(agentState.id, agentState.label);
        agentRuntimes.set(agentState.id, agentState.runtime);
      }
      const graphDto = buildConversationGraph({
        workspaceId: target.workspaceId,
        conversationId: convId,
        messages: projected,
        agentLabels,
        agentRuntimes,
        includeProblems,
        includeSessions,
        checkpoints: checkpointsBlockFor(target.workspaceId, convId, includeCheckpoints),
      });
      attachCompactionToGraph(graphDto, target.workspaceId, convId);
      sendJson(res, 200, graphDto);
      return;
    }


    // 压缩标记捕获状态（第三步试点）：供「会话状态」页签呈现开关与接入状态。
    if (req.method === "GET" && url.pathname.startsWith("/api/conversations/") && url.pathname.endsWith("/engine-events/status")) {
      const parts = url.pathname.split("/");
      const convId = parts[3];
      const target = convId ? resolveTarget(url) : null;
      if (!convId || !target || target.conversationId !== convId) {
        sendJson(res, 409, { ok: false, message: "workspaceId and conversationId are required." });
        return;
      }
      const captureEnabled = compactionCaptureEnabled();
      const ctx = contextForTarget(target);
      const agents = ctx ? ctx.agents.states().map((state) => ({
        agentId: state.id,
        runtime: state.runtime,
        state: state.runtime === COMPACTION_PILOT_RUNTIME
          ? (captureEnabled ? "enabled" : "disabled")
          : "unsupported",
      })) : [];
      sendJson(res, 200, { ok: true, captureEnabled, pilotRuntime: COMPACTION_PILOT_RUNTIME, agents });
      return;
    }

    // 检查点（第二步 v1）：生成 / 删除 / 交接预览 / 交接。写端点组有独立
    // 开关，关闭时服务端直接拒绝写操作；只读聚合走 graph DTO 的旁路块。
    if (url.pathname.startsWith("/api/conversations/") && url.pathname.includes("/checkpoints")) {
      const parts = url.pathname.split("/");
      const convId = parts[3];
      const checkpointId = parts[5];
      const action = parts[6];
      const target = convId ? resolveTarget(url) : null;
      if (!convId || !target || target.conversationId !== convId) {
        sendJson(res, 409, { ok: false, message: "workspaceId and conversationId are required." });
        return;
      }
      if (req.method !== "GET" && !checkpointsWriteEnabled()) {
        sendJson(res, 403, { ok: false, code: "checkpoints-disabled", message: "检查点写操作已关闭（ORBIT_CHECKPOINTS=0）。" });
        return;
      }
      const conversationDir = workspaceStore.channelsDir(target.workspaceId, convId);
      try {
        if (req.method === "POST" && parts.length === 5) {
          const ctx = contextForTarget(target);
          if (!ctx) { sendJson(res, 409, { ok: false, message: "Conversation is not available." }); return; }
          const snapshot = readConversationSnapshot(conversationDir);
          const { sessions, problems } = checkpointDerivations(target, ctx, snapshot);
          const conversation = conversationStoreFor(target.workspaceId).get(target.workspaceId, convId);
          if (!conversation) { sendJson(res, 404, { ok: false, message: "Conversation not found." }); return; }
          const result = createCheckpoint({
            conversationDir,
            workspaceConversationsRoot: path.dirname(conversationDir),
            snapshot,
            sessions,
            problems: stripProblemsText(problems),
            conversation,
            config: checkpointConfig,
          });
          sendJson(res, 200, { ok: true, created: result.created, checkpointId: result.checkpointId, contentKey: result.contentKey });
          return;
        }
        if (req.method === "DELETE" && checkpointId && parts.length === 6) {
          deleteCheckpoint(conversationDir, checkpointId);
          sendJson(res, 200, { ok: true, checkpointId });
          return;
        }
        if (req.method === "GET" && checkpointId && action === "handoff-preview" && parts.length === 7) {
          const packageDir = checkpointDir(conversationDir, checkpointId);
          const manifest = readManifest(packageDir);
          if (!manifest) { sendJson(res, 404, { ok: false, message: "检查点不存在或已删除。" }); return; }
          const ctx = contextForTarget(target);
          if (!ctx) { sendJson(res, 409, { ok: false, message: "Conversation is not available." }); return; }
          const { material } = handoffMaterialFor(target, ctx, conversationDir, manifest);
          sendJson(res, 200, { ok: true, checkpointId, ...material });
          return;
        }
        if (req.method === "POST" && checkpointId && action === "handoff" && parts.length === 7) {
          const input = (await readJson(req)) as { excerptHash?: unknown };
          const excerptHash = typeof input.excerptHash === "string" ? input.excerptHash : "";
          if (!excerptHash) { sendJson(res, 400, { ok: false, message: "excerptHash is required." }); return; }
          const packageDir = checkpointDir(conversationDir, checkpointId);
          const manifest = readManifest(packageDir);
          if (!manifest) { sendJson(res, 404, { ok: false, message: "检查点不存在或已删除。" }); return; }
          const ctx = contextForTarget(target);
          if (!ctx) { sendJson(res, 409, { ok: false, message: "Conversation is not available." }); return; }
          const { material } = handoffMaterialFor(target, ctx, conversationDir, manifest);
          if (material.excerptHash !== excerptHash) {
            sendJson(res, 409, { ok: false, code: "excerpt-stale", message: "源会话在预览后发生变化，请重新预览并确认摘录。" });
            return;
          }
          const outcome = await withCheckpointLock(`${target.workspaceId}:${convId}:${checkpointId}`, async () => {
            const claim = claimHandoffOperation(packageDir, checkpointId);
            let op = claim.operation;
            if (op.state === "done") {
              return { alreadyDone: true, operationId: op.operationId, newConversationId: op.newConversationId };
            }
            try {
              if (!op.newConversationId) {
                let newConversationId = claim.reusableConversationId;
                if (newConversationId) {
                  const existing = conversationStoreFor(target.workspaceId).get(target.workspaceId, newConversationId);
                  const existingCtx = existing ? getOrCreateContext(target.workspaceId, newConversationId) : null;
                  if (!existing || !existingCtx || existingCtx.messages.list().length > 0) newConversationId = undefined;
                }
                if (!newConversationId) {
                  const source = conversationStoreFor(target.workspaceId).get(target.workspaceId, convId);
                  const created = conversationStoreFor(target.workspaceId).create(
                    target.workspaceId,
                    conversationTitle(`交接：${source?.name ?? convId}`),
                  );
                  newConversationId = created.id;
                  getOrCreateContext(target.workspaceId, newConversationId);
                }
                op = { ...op, newConversationId, state: "session_created", excerptHash };
                writeOperation(packageDir, op);
              }
              const newCtx = getOrCreateContext(target.workspaceId, op.newConversationId!);
              if (op.entryMessageId) {
                const stored = newCtx.messages.get(op.entryMessageId);
                if (!stored || sha256Hex(stored.content) !== op.entryTextSha256 || !stored.content.includes(checkpointId)) {
                  if (op.state === "entry_written" || op.state === "verified") {
                    op = { ...op, state: "failed", error: "entry-missing-or-mismatch" };
                    writeOperation(packageDir, op);
                    throw new CheckpointError("entry-missing", "交接入口消息缺失或内容不符，操作已置失败；请重新交接。");
                  }
                  op = { ...op, entryMessageId: undefined, entryTextSha256: undefined };
                }
              }
              if (!op.entryMessageId) {
                // 只导入上下文：直接经消息存储落盘，不经消息路由，不触发 agent 执行。
                const storedMessage = newCtx.messages.append({ kind: "system", content: material.fullText });
                op = { ...op, entryMessageId: storedMessage.id, entryTextSha256: sha256Hex(material.fullText), state: "entry_written" };
                writeOperation(packageDir, op);
              }
              const verify = newCtx.messages.get(op.entryMessageId!);
              if (!verify || sha256Hex(verify.content) !== op.entryTextSha256 || !verify.content.includes(checkpointId)) {
                op = { ...op, state: "failed", error: "entry-verify-failed" };
                writeOperation(packageDir, op);
                throw new CheckpointError("entry-verify-failed", "交接入口消息回读校验失败。");
              }
              op = { ...op, state: "verified" };
              writeOperation(packageDir, op);
              writeHandoffRecord(packageDir, {
                checkpointId,
                operationId: op.operationId,
                newConversationId: op.newConversationId!,
                entryMessageId: op.entryMessageId!,
                completedAt: new Date().toISOString(),
              });
              op = { ...op, state: "done" };
              writeOperation(packageDir, op);
              return { alreadyDone: false, operationId: op.operationId, newConversationId: op.newConversationId };
            } catch (error) {
              if (op.state !== "done" && op.state !== "failed") {
                try {
                  writeOperation(packageDir, { ...op, state: "failed", error: error instanceof Error ? error.message : String(error) });
                } catch { /* 失败记录写不下时不掩盖原错误 */ }
              }
              throw error;
            }
          });
          sendJson(res, 200, { ok: true, ...outcome });
          return;
        }
      } catch (error) {
        sendCheckpointError(res, error);
        return;
      }
      sendJson(res, 404, { ok: false, message: "Unknown checkpoints route." });
      return;
    }

    // Messages
    if (req.method === "GET" && url.pathname === "/api/messages") {
      const target = resolveTarget(url);
      const ctx = target?.conversationId ? contextForTarget(target) : null;
      if (!ctx) {
        sendJson(res, 200, emptyMessagePage());
        return;
      }
      const before = url.searchParams.get("before");
      const limit = Number(url.searchParams.get("limit") ?? 50);
      sendJson(res, 200, ctx.messages.listBefore(before, Number.isFinite(limit) ? limit : 50));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/messages") {
      await handlePostMessage(req, res, url);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/permissions/resolve") {
      const input = (await readJson(req)) as { requestId?: unknown; decision?: unknown };
      const requestId = typeof input.requestId === "string" ? input.requestId : "";
      const decision = input.decision === "allow" || input.decision === "reject"
        ? input.decision as PermissionDecision
        : null;
      if (!requestId || !decision) {
        sendJson(res, 400, { ok: false, message: "A valid requestId and decision are required." });
        return;
      }
      const ctx = contextForTarget(resolveTarget(url));
      if (!ctx?.resolvePermission(requestId, decision)) {
        sendJson(res, 404, { ok: false, message: "Permission request is no longer pending." });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/elicitations/resolve") {
      const input = await readJson(req);
      const requestId = isRecord(input) && typeof input.requestId === "string" ? input.requestId : "";
      const response = parseElicitationResponse(input);
      if (!requestId || !response) {
        sendJson(res, 400, { ok: false, message: "A valid requestId and elicitation response are required." });
        return;
      }
      const ctx = contextForTarget(resolveTarget(url));
      if (response.action === "accept") {
        const pending = ctx?.pendingElicitations().find(item => item.id === requestId);
        if (pending && !hasFormAnswer(pending, response.content)) {
          sendJson(res, 400, { ok: false, message: "Please submit a valid answer." });
          return;
        }
      }
      if (!ctx?.resolveElicitation(requestId, response)) {
        sendJson(res, 404, { ok: false, message: "Elicitation request is no longer pending." });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // Interrupt current auto-collaboration chain
    if (req.method === "POST" && url.pathname === "/api/conversation/interrupt") {
      const ctx = contextForTarget(resolveTarget(url));
      if (!ctx) {
        sendJson(res, 409, { ok: false, message: "No active conversation." });
        return;
      }
      const result = ctx.interrupt();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    // --- Attachment endpoints ---

    if (req.method === "POST" && url.pathname === "/api/attachments/drafts") {
      // 目标来自请求 query 快照（#155 页面上下文契约）：上传进行中切换
      // 会话时，文件仍保存到发起上传的会话目录，不会错投到新会话。
      const resolution = resolveTargetDetailed(url);
      if (!resolution.target) {
        // #7：未知会话是 404（与 /api/messages 一致），没有会话/工作区是 409。
        sendJson(res, resolution.reason === "unknown_conversation" ? 404 : 409, {
          ok: false,
          message: TARGET_MISSING_MESSAGES[resolution.reason],
        });
        return;
      }
      const target = resolution.target;
      const input = (await readJson(req)) as {
        data?: unknown;
        mimeType?: unknown;
        filename?: unknown;
      };
      const base64Data = typeof input.data === "string" ? input.data : "";
      const mimeType = typeof input.mimeType === "string" ? input.mimeType : "";
      const filename = typeof input.filename === "string" ? input.filename : "";

      if (!base64Data) {
        sendJson(res, 400, { ok: false, message: "附件内容为空，请重新选择文件。" });
        return;
      }

      const buffer = Buffer.from(base64Data, "base64");
      const validation = AttachmentStore.validateUpload(buffer, mimeType, filename);
      if (!validation.valid) {
        sendJson(res, 400, { ok: false, message: validation.error });
        return;
      }
      const validated = validation.attachment;

      // Issue #88: 计数与写入在同一段互斥区内完成，并发上传无法绕过上限。
      const saved = await attachmentStore.saveDraftWithinLimit({
        workspaceId: target.workspaceId,
        conversationId: target.conversationId,
        data: buffer,
        ext: validated.ext,
        filename: validated.filename,
      });
      if (!saved.ok) {
        sendJson(res, 400, {
          ok: false,
          message: `待上传附件过多（上限 ${saved.limit} 个），请先发送或删除已有附件。`,
        });
        return;
      }

      sendJson(res, 200, {
        ok: true,
        attachment: {
          id: saved.id,
          kind: validated.kind,
          mimeType: validated.mimeType,
          filename: validated.filename,
          size: saved.size,
          ...(validated.kind === "image"
            ? { previewUrl: `/api/attachments/drafts/${target.workspaceId}/${target.conversationId}/${saved.id}` }
            : {}),
        },
      });
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/attachments/drafts/")) {
      const parts = url.pathname.split("/");
      // /api/attachments/drafts/:workspaceId/:conversationId/:id
      const wsId = parts[4];
      const convId = parts[5];
      const draftId = parts[6];
      if (!wsId || !convId || !draftId) {
        sendJson(res, 400, { ok: false, message: "Missing draft parameters." });
        return;
      }
      const deleted = await attachmentStore.deleteDraft(wsId, convId, draftId);
      sendJson(res, 200, { ok: true, deleted });
      return;
    }

    // GET draft attachments for preview in composer
    if (req.method === "GET" && url.pathname.startsWith("/api/attachments/drafts/")) {
      const parts = url.pathname.split("/");
      // /api/attachments/drafts/:workspaceId/:conversationId/:id
      const wsId = parts[4];
      const convId = parts[5];
      const draftId = parts[6];
      if (!wsId || !convId || !draftId) {
        sendJson(res, 400, { ok: false, message: "Missing draft parameters." });
        return;
      }
      const draft = await attachmentStore.getDraft(wsId, convId, draftId);
      if (!draft) {
        sendJson(res, 404, { ok: false, message: "Draft not found." });
        return;
      }
      res.writeHead(200, buildAttachmentHeaders(draft));
      res.end(draft.data);
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/attachments/")) {
      const parts = url.pathname.split("/");
      // /api/attachments/:workspaceId/:conversationId/:id
      const wsId = parts[3];
      const convId = parts[4];
      const attachId = parts[5];
      if (!wsId || !convId || !attachId) {
        sendJson(res, 400, { ok: false, message: "Missing attachment parameters." });
        return;
      }
      const attachment = await attachmentStore.getAttachment(wsId, convId, attachId);
      if (!attachment) {
        sendJson(res, 404, { ok: false, message: "Attachment not found." });
        return;
      }
      const displayFilename = await resolveAttachmentFilename(wsId, convId, attachId) ?? attachment.filename;
      res.writeHead(200, buildAttachmentHeaders({ ...attachment, filename: displayFilename }));
      res.end(attachment.data);
      return;
    }

    // Cancel run (queued or running)
    if (req.method === "POST" && url.pathname.startsWith("/api/runs/") && url.pathname.endsWith("/cancel")) {
      const parts = url.pathname.split("/");
      const runId = parts[3];
      if (!runId) {
        sendJson(res, 400, { ok: false, message: "Missing run id." });
        return;
      }

      // 定向取消：只作用于本页面的会话上下文，不再遍历全部上下文
      const target = resolveTarget(url);
      if (!target) {
        sendJson(res, 409, { ok: false, message: "workspaceId and conversationId are required." });
        return;
      }
      const ctx = contextForTarget(target);
      const result: { ok: boolean; reason?: string } = ctx?.runManager.cancel(runId) ?? { ok: false, reason: "not_found" };
      if (!result.ok) {
        if (result.reason === "not_cancellable") {
          sendJson(res, 409, { ok: false, reason: "not_cancellable", message: "This run has already finished and cannot be cancelled." });
        } else {
          sendJson(res, 404, { ok: false, reason: "not_found", message: "Run not found." });
        }
        return;
      }

      sendJson(res, 200, { ok: true });
      return;
    }

    // Agents
    if (req.method === "GET" && url.pathname === "/api/agents") {
      // 合并 workspace 级模型快照（issue #142）：模型列表/当前值由 runtime 在
      // 运行时写入独立存储，agents.json 只保存用户偏好。
      const workspaceId = url.searchParams.get("workspaceId") || activeWorkspaceId;
      sendJson(res, 200, workspaceId ? configsWithModelState(workspaceId) : allConfigs);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/agents/probe-models") {
      const runtimeParam = url.searchParams.get("runtime");
      const runtimeFilter = runtimeParam as AgentConfig["runtime"] | null;
      const targetAgentId = url.searchParams.get("agentId")?.trim();
      if (runtimeFilter && !defaultAcpRunnerRegistry.get(runtimeFilter)) {
        sendJson(res, 400, { ok: false, message: "未知的运行时。" });
        return;
      }
      if (targetAgentId && (!runtimeFilter || !/^[a-zA-Z0-9_-]{1,128}$/.test(targetAgentId))) {
        sendJson(res, 400, { ok: false, message: "刷新指定员工模型时需要有效的员工 ID 和运行时。" });
        return;
      }
      const targetConversationId = url.searchParams.get("conversationId")?.trim() || undefined;
      // 监工是内部保留 ID，所有会话共用；缺会话维度会读写到别的会话的快照。
      if (targetAgentId === INTERNAL_SUPERVISOR_ID && !targetConversationId) {
        sendJson(res, 400, { ok: false, message: "刷新监工模型列表时需要会话 ID。" });
        return;
      }
      await probeConfiguredAgentModels(
        url.searchParams.get("force") === "1",
        runtimeFilter ?? undefined,
        targetAgentId,
        url.searchParams.get("workspaceId") || undefined,
        targetConversationId,
      );
      const workspaceId = url.searchParams.get("workspaceId") || activeWorkspaceId;
      const configs = workspaceId ? configsWithModelState(workspaceId) : allConfigs;
      const response: AgentModelProbeResponse = { configs };
      if (workspaceId && runtimeFilter && targetAgentId) {
        const snapshot = agentModelStateStore.get(
          workspaceId,
          targetAgentId === INTERNAL_SUPERVISOR_ID && targetConversationId
            ? supervisorStorageKey(targetConversationId)
            : targetAgentId,
        );
        const matchingSnapshot = snapshot?.runtimeKind === runtimeFilter ? snapshot : undefined;
        response.target = {
          agentId: targetAgentId,
          runtimeKind: runtimeFilter,
          modelState: matchingSnapshot ?? null,
          modelProbe: modelProbeStateFor(workspaceId, runtimeFilter, matchingSnapshot),
        };
      }
      sendJson(res, 200, response);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/agents/probe-commands") {
      const target = resolveTarget(url);
      const agentId = url.searchParams.get("agentId")?.trim();
      if (!target?.conversationId || !agentId) {
        sendJson(res, 400, { ok: false, message: "刷新斜杠命令时需要有效的会话与员工 ID。" });
        return;
      }
      const workspace = workspaceStore.get(target.workspaceId);
      const config = workspace ? configStore.load(target.workspaceId).find((c) => c.id === agentId && c.enabled) : undefined;
      const registration = config ? defaultAcpRunnerRegistry.get(config.runtime) : undefined;
      if (!workspace || !config || !registration) {
        sendJson(res, 400, { ok: false, message: "该员工不存在、未启用或运行时不可用。" });
        return;
      }
      const probeKey = `${target.workspaceId}:${target.conversationId}:${agentId}`;
      let pending = commandProbeInFlight.get(probeKey);
      if (!pending) {
        // 探测逻辑在 command-probe.ts：写回被拒（正式通告先到）时由它保证
        // 不广播探测结果、响应改答权威快照。
        pending = probeAgentCommands(
          contextForTarget(target),
          target.workspaceId,
          target.conversationId,
          agentId,
          registration.definition,
          workspace.path,
          { publish: (event) => sseHub.publish(event) },
        ).finally(() => {
          commandProbeInFlight.delete(probeKey);
        });
        commandProbeInFlight.set(probeKey, pending);
      }
      const snapshot = await pending;
      sendJson(res, 200, { ok: true, agentId, snapshot });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/agent-teams") {
      sendJson(res, 200, AGENT_TEAM_TEMPLATES);
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/agents") {
      await handlePutAgents(req, res, url);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/agents/reset") {
      const workspaceId = url.searchParams.get("workspaceId") || activeWorkspaceId;
      if (!workspaceId || !workspaceStore.get(workspaceId)) {
        sendJson(res, 409, { ok: false, message: "Create or select a workspace before resetting agents." });
        return;
      }
      if ([...contextMap].some(([key, value]) => key.startsWith(`${workspaceId}:`) && value.hasRunningOrQueued())) {
        sendJson(res, 409, { ok: false, message: "Cannot reset while an agent is running. Wait for it to finish." });
        return;
      }
      const configs = configStore.reset(workspaceId);
      refreshEnabledAgentsForWorkspace(workspaceId, configs);
      sendJson(res, 200, configs);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/agents/apply-team") {
      const workspaceId = url.searchParams.get("workspaceId") || activeWorkspaceId;
      if (!workspaceId || !workspaceStore.get(workspaceId)) {
        sendJson(res, 409, { ok: false, message: "Create or select a workspace before applying a team." });
        return;
      }
      if ([...contextMap].some(([key, value]) => key.startsWith(`${workspaceId}:`) && value.hasRunningOrQueued())) {
        sendJson(res, 409, { ok: false, message: "Cannot change the team while an agent is running." });
        return;
      }
      const input = (await readJson(req)) as { teamId?: unknown };
      const template = AGENT_TEAM_TEMPLATES.find((item) => item.id === input.teamId);
      if (!template) {
        sendJson(res, 400, { ok: false, message: "Unknown team template." });
        return;
      }
      // 数字员工尽量使用本地实际可用的不同运行时（按 AGENT_RUNTIME_PRIORITY 轮流分配）。
      const configs = initialAgentConfigsForWorkspacePreset(template.id, getRuntimeAvailabilityArray()) ?? [];
      configStore.save(workspaceId, configs);
      refreshEnabledAgentsForWorkspace(workspaceId, configs);
      sendJson(res, 200, configs);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/runtimes/probe") {
      await probeRuntimes();
      sendJson(res, 200, { ok: true, availability: getRuntimeAvailabilityArray() });
      return;
    }

    // --- Workspace config ---
    if (req.method === "GET" && url.pathname === "/api/workspace-presets") {
      sendJson(res, 200, getWorkspacePresets());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/workspace-config") {
      const workspaceId = url.searchParams.get("workspaceId") || activeWorkspaceId;
      if (!workspaceId || !workspaceStore.get(workspaceId)) {
        sendJson(res, 200, { systemPrompt: "", rules: [] });
        return;
      }
      sendJson(res, 200, workspaceConfigStore.load(workspaceId));
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/workspace-config") {
      const workspaceId = url.searchParams.get("workspaceId") || activeWorkspaceId;
      if (!workspaceId || !workspaceStore.get(workspaceId)) {
        sendJson(res, 409, { ok: false, message: "Create or select a workspace before saving workspace config." });
        return;
      }
      const input = (await readJson(req)) as WorkspaceConfig;
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        sendJson(res, 400, { ok: false, message: "Request body must be a JSON object." });
        return;
      }
      if (input.rules !== undefined) {
        if (!Array.isArray(input.rules) || input.rules.some((r) => typeof r !== "string")) {
          sendJson(res, 400, { ok: false, message: "rules must be an array of strings." });
          return;
        }
      }
      if (input.systemPrompt !== undefined && typeof input.systemPrompt !== "string") {
        sendJson(res, 400, { ok: false, message: "systemPrompt must be a string." });
        return;
      }
      workspaceConfigStore.save(workspaceId, input);
      const resolved = workspaceConfigStore.load(workspaceId);
      // Update all active contexts for this workspace so the next agent run
      // immediately uses the new config.
      for (const [key, ctx] of contextMap) {
        if (key.startsWith(`${workspaceId}:`)) {
          ctx.updateWorkspaceConfig(resolved);
        }
      }
      sendJson(res, 200, resolved);
      return;
    }

    // --- Global config ---

    if (req.method === "GET" && url.pathname === "/api/global-config") {
      sendJson(res, 200, globalConfigStore.load());
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/global-config") {
      const input = (await readJson(req)) as GlobalConfig;
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        sendJson(res, 400, { ok: false, message: "Request body must be a JSON object." });
        return;
      }
      if (input.enableRunLogs !== undefined && typeof input.enableRunLogs !== "boolean") {
        sendJson(res, 400, { ok: false, message: "enableRunLogs must be a boolean." });
        return;
      }
      globalConfigStore.save(input);
      const resolved = globalConfigStore.load();
      // Update all active contexts so they use the new config
      for (const ctx of contextMap.values()) {
        ctx.updateGlobalConfig(resolved);
      }
      sendJson(res, 200, resolved);
      return;
    }

    // --- Workspace endpoints ---

    // 消息里的本地路径入口点击后在此定位（issue #143）。仅允许已配置工作区
    // 内的路径；resolve 逻辑在 local-path-reveal.ts 中独立可测。
    if (req.method === "POST" && url.pathname === "/api/local-path/reveal") {
      const input = (await readJson(req)) as { path?: unknown };
      if (typeof input.path !== "string") {
        sendJson(res, 400, { ok: false, message: "path is required." });
        return;
      }
      const roots = workspaceStore.list().map((ws) => ws.path);
      const resolution = await resolveRevealTarget(input.path, roots);
      if (!resolution.ok) {
        sendJson(res, resolution.status, { ok: false, message: resolution.message });
        return;
      }
      try {
        await revealInFileManager(resolution.target, resolution.isDirectory);
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 500, { ok: false, message: `无法打开资源管理器：${err instanceof Error ? err.message : String(err)}` });
      }
      return;
    }

    // 消息里的本地路径入口默认打开只读预览面板（issue #165）。元数据接口
    // 返回类型分级与文本内容；字节接口只放行图片与 PDF，MIME 由扩展名白
    // 名单精确映射。两条路径都复用 reveal 的解析与工作区边界校验。
    if (req.method === "GET" && url.pathname === "/api/local-path/preview") {
      const rawPath = url.searchParams.get("path");
      if (!rawPath) {
        sendJson(res, 400, { ok: false, message: "path is required." });
        return;
      }
      const scoped = previewRequestRoots(url.searchParams);
      if ("status" in scoped) {
        sendJson(res, scoped.status, { ok: false, message: scoped.message });
        return;
      }
      const resolution = await resolveRevealTarget(rawPath, scoped.roots);
      if (!resolution.ok) {
        sendJson(res, resolution.status, { ok: false, message: resolution.message });
        return;
      }
      if (resolution.isDirectory) {
        sendJson(res, 200, { ok: true, kind: "directory", target: resolution.target });
        return;
      }
      try {
        const preview = await buildFilePreview(resolution.target);
        sendJson(res, 200, { ok: true, ...preview });
      } catch (err) {
        sendJson(res, 500, { ok: false, message: `无法读取该文件：${err instanceof Error ? err.message : String(err)}` });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/local-path/preview/raw") {
      const rawPath = url.searchParams.get("path");
      if (!rawPath) {
        sendJson(res, 400, { ok: false, message: "path is required." });
        return;
      }
      const scoped = previewRequestRoots(url.searchParams);
      if ("status" in scoped) {
        sendJson(res, scoped.status, { ok: false, message: scoped.message });
        return;
      }
      const resolution = await resolveRevealTarget(rawPath, scoped.roots);
      if (!resolution.ok) {
        sendJson(res, resolution.status, { ok: false, message: resolution.message });
        return;
      }
      if (resolution.isDirectory) {
        sendJson(res, 400, { ok: false, message: "该路径是目录，请在资源管理器中打开。" });
        return;
      }
      try {
        const raw = await readRawPreview(resolution.target);
        if (!raw.ok) {
          sendJson(res, raw.status, { ok: false, message: raw.message });
          return;
        }
        res.writeHead(200, buildRawPreviewHeaders(raw.mimeType, raw.buffer.length));
        res.end(raw.buffer);
      } catch (err) {
        sendJson(res, 500, { ok: false, message: `无法读取该文件：${err instanceof Error ? err.message : String(err)}` });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/workspaces/pick-directory") {
      try {
        const directory = await pickDirectory();
        sendJson(res, 200, { path: directory });
      } catch {
        sendJson(res, 200, { path: null });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/workspaces") {
      sendJson(res, 200, workspaceStore.list());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/workspaces") {
      const input = (await readJson(req)) as { name?: unknown; path?: unknown; presetId?: unknown };
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const wsPath = typeof input.path === "string" ? input.path.trim() : "";
      const presetId = typeof input.presetId === "string" ? input.presetId.trim() : "";
      if (!wsPath) {
        sendJson(res, 400, { ok: false, message: "path is required." });
        return;
      }
      const allPresets = getWorkspacePresets();
      if (presetId && !allPresets.some((p) => p.id === presetId)) {
        sendJson(res, 400, { ok: false, message: `Unknown presetId: "${presetId}".` });
        return;
      }
      try {
        const ws = workspaceStore.create(name, wsPath);
        // Apply the requested preset's prompt/rules when a valid preset id is given.
        // The "empty" preset just writes empty values, which the config resolver
        // treats as "no injection" — equivalent to not saving.
        if (presetId) {
          const preset = allPresets.find((p) => p.id === presetId)!;
          workspaceConfigStore.save(ws.id, {
            systemPrompt: preset.systemPrompt,
            rules: preset.rules,
          });
          // 预置数字员工团队：仅当模板关联了团队时写入；空白工作区不写 agents.json，
          // 加载时回落到全禁用的默认配置，即"没有数字员工"。
          const agentConfigs = initialAgentConfigsForWorkspacePreset(preset.id, getRuntimeAvailabilityArray());
          if (agentConfigs) {
            configStore.save(ws.id, agentConfigs);
          }
        }
        sendJson(res, 200, ws);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        sendJson(res, 409, { ok: false, message: msg });
      }
      return;
    }

    if (req.method === "PUT" && url.pathname.startsWith("/api/workspaces/")) {
      const parts = url.pathname.split("/");
      const wsId = parts[3];
      if (!wsId) { sendJson(res, 400, { ok: false, message: "Missing workspace id." }); return; }
      const input = (await readJson(req)) as { name?: unknown };
      const name = typeof input.name === "string" ? input.name.trim() : undefined;
      try {
        const ws = workspaceStore.update(wsId, { name });
        sendJson(res, 200, ws);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        sendJson(res, 404, { ok: false, message: msg });
      }
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/workspaces/")) {
      const parts = url.pathname.split("/");
      const wsId = parts[3];
      if (!wsId) { sendJson(res, 400, { ok: false, message: "Missing workspace id." }); return; }
      // Check if ANY context for this workspace has running agents
      let hasRunning = false;
      for (const [key, ctx] of contextMap) {
        if (key.startsWith(`${wsId}:`) && ctx.hasRunningOrQueued()) {
          hasRunning = true;
          break;
        }
      }
      if (hasRunning) {
        sendJson(res, 409, { ok: false, message: "Cannot delete workspace with running agents." });
        return;
      }
      try {
        const wasActiveWorkspace = wsId === activeWorkspaceId;
        disposeWorkspaceContexts(wsId);
        attachmentStore.deleteWorkspaceDrafts(wsId).catch(() => { /* best effort */ });
        workspaceStore.delete(wsId);
        if (wasActiveWorkspace) {
          const nextWorkspace = workspaceStore.list()[0];
          if (nextWorkspace) {
            switchWorkspace(nextWorkspace.id);
          } else {
            clearActiveContext();
          }
        }
        sendJson(res, 200, { ok: true });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        sendJson(res, 404, { ok: false, message: msg });
      }
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/api/workspaces/") && url.pathname.endsWith("/switch")) {
      const parts = url.pathname.split("/");
      const wsId = parts[3];
      if (!wsId) { sendJson(res, 400, { ok: false, message: "Missing workspace id." }); return; }
      try {
        switchWorkspace(wsId);
        sendJson(res, 200, { ok: true, workspace: activeWorkspace, conversation: activeConversation });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        sendJson(res, 409, { ok: false, message: msg });
      }
      return;
    }

    // --- Conversation endpoints ---

    if (req.method === "GET" && url.pathname === "/api/conversations") {
      const workspaceId = url.searchParams.get("workspaceId") || activeWorkspaceId;
      if (!workspaceId || !workspaceStore.get(workspaceId)) {
        sendJson(res, 200, []);
        return;
      }
      sendJson(res, 200, conversationStoreFor(workspaceId).list(workspaceId));
      return;
    }

    if (req.method === "GET" && url.pathname.match(/^\/api\/workspaces\/[^/]+\/conversations$/)) {
      const parts = url.pathname.split("/");
      const wsId = parts[3];
      if (!wsId) { sendJson(res, 400, { ok: false, message: "Missing workspace id." }); return; }
      try {
        const store = conversationStoreFor(wsId);
        sendJson(res, 200, store.list(wsId));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        sendJson(res, 404, { ok: false, message: msg });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/conversations") {
      // 创建会话只创建并返回资源，不激活它；页面随后通过显式上下文决定是否切换。
      const workspaceParam = url.searchParams.get("workspaceId");
      const wsId = workspaceParam === null ? activeWorkspaceId : workspaceParam.trim();
      if (!wsId) {
        sendJson(res, 409, { ok: false, message: "Create or select a workspace before creating a conversation." });
        return;
      }
      const input = (await readJson(req)) as { name?: unknown };
      const name = conversationTitle(typeof input.name === "string" ? input.name : "");
      if (!workspaceStore.get(wsId)) {
        sendJson(res, 404, { ok: false, message: "Workspace not found." });
        return;
      }
      const conv = conversationStoreFor(wsId).create(wsId, name);
      getOrCreateContext(wsId, conv.id);
      sendJson(res, 200, conv);
      return;
    }

    if (req.method === "PUT" && url.pathname.startsWith("/api/conversations/") && url.pathname.endsWith("/interaction-mode")) {
      const parts = url.pathname.split("/");
      const convId = parts[3];
      if (!convId) { sendJson(res, 400, { ok: false, message: "Missing conversation id." }); return; }
      const target = resolveTarget(url);
      if (!target || target.conversationId !== convId) {
        sendJson(res, 409, { ok: false, message: "workspaceId and conversationId are required." });
        return;
      }
      const input = (await readJson(req)) as { mode?: unknown; runtime?: unknown };
      if (!isInteractionMode(input.mode)) {
        sendJson(res, 400, { ok: false, message: "A valid interaction mode (direct | collaborative | supervised) is required." });
        return;
      }
      const mode = input.mode;
      const ctx = contextForTarget(target);
      if (!ctx) { sendJson(res, 409, { ok: false, message: "No active conversation context." }); return; }
      try {
        const current = conversationStoreFor(target.workspaceId).get(target.workspaceId, convId);
        if (!current) throw new Error("Conversation not found.");
        // runtime 参数仅用于兼容旧调用方；内部统一以 supervisorConfig 为准。
        const runtime = typeof input.runtime === "string"
          ? input.runtime as import("../shared/types.ts").AgentRuntimeKind
          : current.supervisorConfig?.runtime;
        if (mode === "supervised" && (!runtime || !runtimeAvailable(runtimeKindToCliKey(runtime)))) {
          sendJson(res, 409, { ok: false, message: "Choose an available runtime before enabling supervised collaboration." });
          return;
        }
        // setInteractionMode 通过 onConversationPatch 持久化模式与监工配置
        ctx.setInteractionMode(mode, runtime);
        const updated = conversationStoreFor(target.workspaceId).get(target.workspaceId, convId) ?? current;
        sendJson(res, 200, { ok: true, conversation: updated });
      } catch (error) {
        sendJson(res, 409, { ok: false, message: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    // 监工配置（issue #153）：显式页面上下文，可在任意协作模式下修改，
    // 不依赖全局 active 指针。
    if (req.method === "PUT" && url.pathname.startsWith("/api/conversations/") && url.pathname.endsWith("/supervisor-config")) {
      const parts = url.pathname.split("/");
      const convId = parts[3];
      if (!convId) { sendJson(res, 400, { ok: false, message: "Missing conversation id." }); return; }
      const target = resolveTarget(url);
      if (!target || target.conversationId !== convId) {
        sendJson(res, 409, { ok: false, message: "workspaceId and conversationId are required." });
        return;
      }
      const input = (await readJson(req)) as { runtime?: unknown; model?: unknown };
      const parsed = parseSupervisorConfig(input);
      if ("error" in parsed) {
        sendJson(res, 400, { ok: false, message: parsed.error });
        return;
      }
      if (!runtimeAvailable(runtimeKindToCliKey(parsed.config.runtime))) {
        sendJson(res, 409, { ok: false, message: "所选运行时当前不可用，请先安装或换一个运行时。" });
        return;
      }
      const ctx = contextForTarget(target);
      if (!ctx) { sendJson(res, 409, { ok: false, message: "No active conversation context." }); return; }
      try {
        if (!conversationStoreFor(target.workspaceId).get(target.workspaceId, convId)) {
          throw new Error("Conversation not found.");
        }
        ctx.setSupervisorConfig(parsed.config);
        const updated = conversationStoreFor(target.workspaceId).get(target.workspaceId, convId);
        sendJson(res, 200, { ok: true, conversation: updated ? toActiveConversation(updated) : undefined });
      } catch (error) {
        sendJson(res, 409, { ok: false, message: error instanceof Error ? error.message : String(error) });
      }
      return;
    }


    // 默认接收员工（Dot 0076）：普通对话模式下无 @ 消息的固定收件人。
    // 只改会话记录，不发送任何消息；agentId 必须是本工作区员工，null 为清除。
    // 终结屏障（Dot 0096）：客户端每次变更带唯一 operationId，服务端按
    // 会话串行执行（DefaultAgentOperationRegistry.runExclusive），并把该
    // 操作登记为 pending → committed / failed。committed 的判据是落盘后
    // 读回的持久值与目标一致；持久化失败时上下文回滚内存状态并抛错
    // （见 ConversationContext.setDefaultDirectAgent），因此错误响应
    // 重新成为「未提交」的可信信号。客户端在 PUT 结果不确定时凭操作号
    // 查操作状态裁决终结，不再以单次重读的值解锁。
    if (req.method === "PUT" && url.pathname.startsWith("/api/conversations/") && url.pathname.endsWith("/default-agent")) {
      const parts = url.pathname.split("/");
      const convId = parts[3];
      if (!convId) { sendJson(res, 400, { ok: false, message: "Missing conversation id." }); return; }
      const target = resolveTarget(url);
      if (!target || target.conversationId !== convId) {
        sendJson(res, 409, { ok: false, message: "workspaceId and conversationId are required." });
        return;
      }
      const input = (await readJson(req)) as { agentId?: unknown; operationId?: unknown };
      if (input.agentId !== null && typeof input.agentId !== "string") {
        sendJson(res, 400, { ok: false, message: "agentId (string or null) is required." });
        return;
      }
      const ctx = contextForTarget(target);
      if (!ctx) { sendJson(res, 409, { ok: false, message: "No active conversation context." }); return; }
      const agentId = input.agentId as AgentId | null;
      const operationId = typeof input.operationId === "string" && input.operationId.length > 0
        ? input.operationId
        : null;
      const operationKey = `${target.workspaceId}\n${convId}`;
      await defaultAgentOperations.runExclusive(operationKey, async () => {
        if (operationId) defaultAgentOperations.begin(operationKey, operationId, agentId);
        try {
          const current = conversationStoreFor(target.workspaceId).get(target.workspaceId, convId);
          if (!current) throw new Error("Conversation not found.");
          ctx.setDefaultDirectAgent(agentId);
          const updated = conversationStoreFor(target.workspaceId).get(target.workspaceId, convId) ?? current;
          if ((updated.lastDirectAgentId ?? null) !== agentId) {
            // 读回的持久值与目标不一致：不得把这次变更报成已提交。
            // 内存以读回的持久值为准对齐（其落盘值即当前磁盘值），
            // 操作记为失败，客户端按未提交处理。
            try {
              ctx.setDefaultDirectAgent(updated.lastDirectAgentId ?? null);
            } catch {
              // 读回值对应的员工已不存在时保持内存现状，仍按失败上报。
            }
            throw new Error("Failed to persist the default direct agent.");
          }
          const operation = operationId
            ? defaultAgentOperations.commit(operationKey, operationId, agentId)
            : undefined;
          sendJson(res, 200, { ok: true, conversation: updated, ...(operation ? { operation } : {}) });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const operation = operationId
            ? defaultAgentOperations.fail(operationKey, operationId, message)
            : undefined;
          sendJson(res, 409, { ok: false, message, ...(operation ? { operation } : {}) });
        }
      });
      return;
    }

    // 默认接收人变更的操作状态查询（Dot 0096 终结屏障）：客户端在 PUT
    // 结果不确定时凭 operationId 查询该次变更是否已终结。查不到记录
    //（服务端重启后操作表为空）返回 operation: null——重启后不存在
    // 仍在途的 PUT，客户端可改以状态重读值作为终局权威值。
    if (req.method === "GET" && url.pathname.startsWith("/api/conversations/") && url.pathname.endsWith("/default-agent-operation")) {
      const parts = url.pathname.split("/");
      const convId = parts[3];
      if (!convId) { sendJson(res, 400, { ok: false, message: "Missing conversation id." }); return; }
      const target = resolveTarget(url);
      if (!target || target.conversationId !== convId) {
        sendJson(res, 409, { ok: false, message: "workspaceId and conversationId are required." });
        return;
      }
      const operationId = url.searchParams.get("operationId");
      const operation = operationId
        ? defaultAgentOperations.get(`${target.workspaceId}\n${convId}`, operationId)
        : undefined;
      sendJson(res, 200, { ok: true, operation: operation ?? null });
      return;
    }

    if (req.method === "PUT" && url.pathname.startsWith("/api/conversations/")) {
      const parts = url.pathname.split("/");
      const convId = parts[3];
      if (!convId) { sendJson(res, 400, { ok: false, message: "Missing conversation id." }); return; }
      const wsId = url.searchParams.get("workspaceId") || activeWorkspaceId;
      if (!wsId) { sendJson(res, 409, { ok: false, message: "No active workspace." }); return; }
      const input = (await readJson(req)) as { name?: unknown };
      const name = typeof input.name === "string" ? input.name.trim() : undefined;
      try {
        const store = conversationStoreFor(wsId);
        const conv = store.update(wsId, convId, { name });
        if (convId === activeConversationId && wsId === activeWorkspaceId) {
          activeConversation = toActiveConversation(conv);
        }
        sendJson(res, 200, conv);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        sendJson(res, 404, { ok: false, message: msg });
      }
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/conversations/")) {
      const parts = url.pathname.split("/");
      const convId = parts[3];
      if (!convId) { sendJson(res, 400, { ok: false, message: "Missing conversation id." }); return; }
      const wsId = url.searchParams.get("workspaceId") || activeWorkspaceId;
      if (!wsId) {
        sendJson(res, 409, { ok: false, message: "No active workspace." });
        return;
      }
      const targetCtx = contextMap.get(contextKey(wsId, convId));
      if (targetCtx?.hasRunningOrQueued()) {
        sendJson(res, 409, { ok: false, message: "Cannot delete a conversation with running agents." });
        return;
      }
      try {
        const wasActiveConversation = wsId === activeWorkspaceId && convId === activeConversationId;
        disposeContext(wsId, convId);
        const store = conversationStoreFor(wsId);
        store.delete(wsId, convId);
        if (wasActiveConversation) {
          const nextConversation = conversationStore.list(activeWorkspaceId)[0];
          if (nextConversation) {
            activateConversation(nextConversation);
          } else {
            clearActiveConversation();
          }
        }
        sendJson(res, 200, { ok: true });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        sendJson(res, 404, { ok: false, message: msg });
      }
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/api/conversations/") && url.pathname.endsWith("/switch")) {
      const parts = url.pathname.split("/");
      const convId = parts[3];
      if (!convId) { sendJson(res, 400, { ok: false, message: "Missing conversation id." }); return; }
      try {
        const wsId = url.searchParams.get("workspaceId") || activeWorkspaceId;
        const conversation = wsId ? conversationStoreFor(wsId).get(wsId, convId) : null;
        const workspace = wsId ? workspaceStore.get(wsId) : null;
        if (!wsId || !conversation || !workspace) throw new Error("Conversation not found.");
        getOrCreateContext(wsId, convId);
        sendJson(res, 200, { ok: true, workspace: { id: workspace.id, name: workspace.name, path: workspace.path }, conversation: toActiveConversation(conversation) });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        sendJson(res, 409, { ok: false, message: msg });
      }
      return;
    }

    // Static files
    if (req.method === "GET" && serveStatic(url.pathname, res)) {
      return;
    }

    sendJson(res, 404, { ok: false, message: "Not found." });
  } catch (error) {
    // 请求体超限返回 413：客户端原本只能看到连接被掐断（fetch failed）。
    if (error instanceof RequestBodyTooLargeError) {
      sendJson(res, 413, { ok: false, message: error.message });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    sendJson(res, 500, { ok: false, message });
  }
});

// Probe runtimes before accepting connections to avoid startup race
(async () => {
  await probeRuntimes().catch((err) => {
    console.warn("[orbit] runtime probe failed:", err instanceof Error ? err.message : String(err));
  });
  await startServerWithRecovery();
  startPeriodicProbe();
  // 后台预热模型快照：非强制语义只补缺失/出错的运行时，让首次打开设置面板
  // 时已有清单可用，不必等冷探针；不阻塞启动，失败只记日志不影响服务。
  void probeConfiguredAgentModels(false).catch(() => {});
})();

async function startServerWithRecovery(): Promise<void> {
  try {
    await listenOnce(activePort);
    logStarted();
  } catch (error) {
    if (!isAddressInUseError(error)) {
      throw error;
    }
    // An occupied port conveys no authority to stop another data root's writer.
    if (process.env.ORBIT_STRICT_PORT !== "1" && await tryFallbackPorts()) return;
    printPortInUseHelp();
    process.exit(1);
  }
}

async function tryFallbackPorts(): Promise<boolean> {
  if (process.env.ORBIT_PORT) {
    return false;
  }
  for (let nextPort = requestedPort + 1; nextPort <= requestedPort + AUTO_PORT_RETRY_LIMIT; nextPort++) {
    try {
      activePort = nextPort;
      await listenOnce(activePort);
      console.warn(`[orbit] 端口 ${requestedPort} 已被占用，已自动改用端口 ${activePort}。`);
      logStarted();
      return true;
    } catch (error) {
      if (!isAddressInUseError(error)) {
        throw error;
      }
    }
  }
  activePort = requestedPort;
  return false;
}

function listenOnce(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    // 只监听 IPv4 回环（PR #169 审查修复）：API 无鉴权，默认监听全部网卡会让
    // 同一局域网内的任何人都能枚举工作区路径并读取文件内容。产品文档一直只
    // 承诺 http://localhost:<port>，因此这个收紧不改变对外契约。
    server.listen(port, LOOPBACK_HOST);
  });
}

function isAddressInUseError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "EADDRINUSE";
}

function printPortInUseHelp(): void {
  serviceLog?.write("port_busy");
  console.error(`[orbit] 启动失败：端口 ${requestedPort} 已被占用。`);
  console.error("[orbit] 请先关闭正在运行的 Orbit 窗口或占用该端口的程序，然后重新执行 orbit。");
  console.error(`[orbit] 如果你需要临时换一个端口，可以执行：set ORBIT_PORT=4318 && orbit`);
}

function logStarted(): void {
  serviceLog?.write("ready");
  console.log(`[orbit] Orbit 已启动。请在浏览器中打开：http://localhost:${activePort}`);
}

// --- Helpers ---

async function handlePostMessage(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  // 请求入口一次性快照 active 指针（PR #147 M1）：目标优先取 query 参数
  // （#155 页面上下文契约，读取请求体前即固定），旧调用回退入口快照，
  // 读取请求体、提交附件或任何后续 await 期间切换会话都不会改变本条
  // 消息按入口时刻会话的归属。
  const entryActiveWorkspaceId = activeWorkspaceId;
  const entryActiveConversationId = activeConversationId;
  const input = (await readJson(req)) as {
    content?: unknown;
    draftAttachments?: unknown;
    approvalMode?: unknown;
    clientMessageId?: unknown;
  };
  const content = typeof input.content === "string" ? input.content.trim() : "";
  const approvalMode: ApprovalMode = input.approvalMode === "full-access" ? "full-access" : "ask";

  const draftAttachments = Array.isArray(input.draftAttachments)
    ? input.draftAttachments as Array<{ id: string; mimeType: string; filename: string; size: number }>
    : [];

  if (!canSendMessage(content, draftAttachments.length)) {
    sendJson(res, 400, { ok: false, message: "Message cannot be empty." });
    return;
  }

  const workspaceParam = url.searchParams.get("workspaceId");
  const workspaceId = workspaceParam === null ? entryActiveWorkspaceId : workspaceParam.trim();
  const conversationParam = url.searchParams.get("conversationId");
  const requestedConversationId = conversationParam === null ? "" : conversationParam.trim();
  if (!workspaceId || !workspaceStore.get(workspaceId)) {
    sendJson(res, 409, { ok: false, message: "Create or select a workspace before sending a message." });
    return;
  }

  let conversation = requestedConversationId
    ? conversationStoreFor(workspaceId).get(workspaceId, requestedConversationId)
    : null;
  if (requestedConversationId && !conversation) {
    sendJson(res, 404, { ok: false, message: "Conversation not found." });
    return;
  }
  let context = conversation ? getOrCreateContext(workspaceId, conversation.id) : null;

  if (!context) {
    // 无目标会话：合法的首条消息场景，仅在目标工作区内新建（PR #147 M1）。
    conversation = conversationStoreFor(workspaceId).create(workspaceId, conversationTitle(content));
    conversationStoreFor(workspaceId).touchLastOpened(workspaceId, conversation.id);
    context = getOrCreateContext(workspaceId, conversation.id);
    // Compare-and-set（PR #147 M1）：仅当实时 active 指针仍等于入口快照
    // （读取请求体期间用户未切换）且新会话建在入口工作区时才写回，
    // 否则不打断用户已切换到的会话。判定与写回之间无 await 穿插。
    const legacyRequest = workspaceParam === null;
    if (legacyRequest
      && workspaceId === entryActiveWorkspaceId
      && activeWorkspaceId === entryActiveWorkspaceId
      && activeConversationId === entryActiveConversationId) {
      activeConversationId = conversation.id;
      activeConversation = toActiveConversation(conversation);
      saveLastActive(workspaceId, conversation.id);
    }
  } else if (conversation?.name === UNTITLED_CONVERSATION_NAME) {
    conversation = conversationStoreFor(workspaceId).update(workspaceId, conversation.id, { name: conversationTitle(content) });
    if (workspaceId === activeWorkspaceId && conversation.id === activeConversationId) activeConversation = toActiveConversation(conversation);
  }

  if (!context || !conversation) {
    sendJson(res, 500, { ok: false, message: "Conversation context was not initialized." });
    return;
  }

  // 原生斜杠命令（issue #160 + review）：是否按命令投递、投递给谁、发什么
  // 文本，全部由服务端从消息原文推导——协作模式、@员工: 前缀与权威命令
  // 快照共同决定，客户端不提交投递标记。这样频道历史保留的 content 与
  // runtime 实际执行的命令文本同源，审计上不可能再分叉；命令词不在目标
  // 员工通告列表里时按普通消息走路由。
  const delivery = resolveSlashSendTarget(
    content,
    conversation.interactionMode ?? "direct",
    conversation.lastDirectAgentId,
    context.agents.states().map((state) => ({ id: state.id, label: state.label })),
    context.availableCommands(),
  );
  // 命令直达 runtime 的 prompt 通道，没有承载附件的路径；带附件时拒绝
  // 而不是丢弃附件，避免用户以为附件已随命令送达。
  if (delivery && draftAttachments.length > 0) {
    sendJson(res, 400, { ok: false, message: "原生命令消息不支持附件，请先移除附件再发送命令。" });
    return;
  }

  const clientMessageId = typeof input.clientMessageId === "string" ? input.clientMessageId.trim() : "";
  await context.withMessageMutation(async () => {
    if (clientMessageId) {
      const existing = context.messages.findByClientMessageId(clientMessageId);
      if (existing) {
        sendJson(res, 200, { ok: true, messageId: existing.id, workspaceId, conversationId: conversation!.id, deduplicated: true });
        return;
      }
    }
    // Commit draft attachments if present
    let attachments: import("../shared/types.ts").MessageAttachment[] | undefined;
    if (draftAttachments.length > 0) {
      // Enforce max files per message
      if (draftAttachments.length > ATTACHMENT_LIMITS.MAX_FILES_PER_MESSAGE) {
        sendJson(res, 400, {
          ok: false,
          message: `附件数量过多（${draftAttachments.length} 个），每条消息最多 ${ATTACHMENT_LIMITS.MAX_FILES_PER_MESSAGE} 个。`,
        });
        return;
      }
      try {
        attachments = await attachmentStore.commitDrafts({
          workspaceId,
          conversationId: conversation!.id,
          draftAttachments,
        });
      } catch (error) {
        // 草稿缺失/过期/校验失败：整条消息不发送，保留可恢复状态。
        const message = error instanceof Error ? error.message : String(error);
        sendJson(res, 400, { ok: false, message });
        return;
      }
    }

    // 模式快照：每条用户消息在发送时记录当轮 interaction mode，
    // 后续员工运行、转交、监工检查都继承该值，不读取执行时的全局模式。
    const userMessage = context.messages.add({
      kind: "user",
      ...(clientMessageId ? { clientMessageId } : {}),
      content,
      status: "sent",
      attachments,
      approvalMode,
      interactionMode: conversation!.interactionMode ?? "direct",
    });
    eventBus.publish({ type: "message.created", workspaceId, conversationId: conversation!.id, message: userMessage });
    // 原生斜杠命令（issue #160）：绕过指派路由直通员工，下发的是从 content
    // 推导出的命令文本；普通消息维持路由。
    if (delivery) {
      context.runManager.enqueueNativeCommand(delivery.agentId, delivery.commandText, userMessage);
    } else {
      context.messageRouter.process(userMessage);
    }

    sendJson(res, 200, { ok: true, messageId: userMessage.id, workspaceId, conversationId: conversation!.id });
  });
}

/**
 * 会话级监督可用性（P1-5 收尾）：除了 ChannelWatch 记录的运行时状态，还要覆盖
 * 「配置了监督但从来没有触发点」这种从未运行的静默情形——那是「配置了却
 * 一次都没跑」，同样必须显式可见。
 */
function resolveSupervisionAvailability(
  conversation: Conversation | null,
  observed: SupervisionAvailability | null,
): SupervisionAvailability | null {
  if (observed) return observed;
  const configured = conversation?.supervisorConfig ?? (conversation?.supervisionRuntime
    ? { runtime: conversation.supervisionRuntime }
    : undefined);
  if (!configured) return null;
  return {
    available: false,
    state: "unconfigured",
    message: "本会话已配置监督，但尚未发生任何可触发监督的变动；监督还没有运行过。",
    agentId: INTERNAL_SUPERVISOR_ID,
    updatedAt: new Date().toISOString(),
    skippedCount: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseElicitationResponse(input: unknown): ElicitationResponse | null {
  if (!isRecord(input) || typeof input.action !== "string") return null;
  if (input.action === "decline") return { action: "decline" };
  if (input.action === "cancel") return { action: "cancel" };
  if (input.action !== "accept") return null;

  if (input.content === undefined) return { action: "accept" };
  if (!isRecord(input.content)) return null;

  const content: Record<string, string | number | boolean | string[]> = {};
  for (const [key, value] of Object.entries(input.content)) {
    if (typeof value === "string" || typeof value === "boolean") {
      content[key] = value;
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      content[key] = value;
      continue;
    }
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      content[key] = value;
      continue;
    }
    return null;
  }
  return { action: "accept", content };
}

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function emptyMessageHistory() {
  return { hasOlderMessages: false, olderCursor: null };
}

function emptyMessagePage(): MessagePage {
  return { messages: [], hasOlderMessages: false, olderCursor: null };
}

function runHistoryCleanup(): void {
  try {
    const result = cleanupHistory({
      activeConversations: activeWorkspaceId && activeConversationId
        ? [{ workspaceId: activeWorkspaceId, conversationId: activeConversationId }]
        : [],
    });
    // 附件随分片回收而删除，静默发生时无从诊断，故清理有结果就记一行。
    if (result.deletedMessageShards > 0 || result.deletedTranscriptSegments > 0 || result.deletedAttachments > 0) {
      console.log(
        `[orbit] history cleanup removed ${result.deletedMessageShards} message shard(s), `
        + `${result.deletedTranscriptSegments} transcript segment(s) and `
        + `${result.deletedAttachments} orphaned attachment(s)`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[orbit] history cleanup skipped: ${message}`);
  }
}

function runAttachmentDraftCleanup(): void {
  attachmentStore.cleanupExpiredDrafts().then((count) => {
    if (count > 0) {
      console.log(`[orbit] cleaned up ${count} expired attachment draft(s)`);
    }
  }).catch((err) => {
    console.warn("[orbit] attachment draft cleanup failed:", err instanceof Error ? err.message : String(err));
  });

  // Periodic cleanup every hour
  const interval = setInterval(() => {
    attachmentStore.cleanupExpiredDrafts().catch(() => { /* best effort */ });
  }, 60 * 60 * 1000);
  if (typeof interval === "object" && "unref" in interval) {
    (interval as NodeJS.Timeout).unref();
  }
}

function conversationTitle(content: string): string {
  const title = content.replace(/\s+/g, " ").trim();
  if (!title) {
    return UNTITLED_CONVERSATION_NAME;
  }
  return title.length > 24 ? `${title.slice(0, 24)}...` : title;
}

async function pickWindowsDirectory(): Promise<string> {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.TopMost = $true",
    "$owner.ShowInTaskbar = $false",
    "$owner.StartPosition = 'CenterScreen'",
    "$owner.Width = 1",
    "$owner.Height = 1",
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$dialog.Description = 'Select workspace folder'",
    "$dialog.ShowNewFolderButton = $true",
    "$owner.Add_Shown({ $owner.Activate() })",
    "if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {",
    "  Write-Output $dialog.SelectedPath",
    "}",
    "$owner.Dispose()",
  ].join("; ");
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-STA", "-Command", script], {
    windowsHide: false,
  });
  return stdout.trim();
}

async function pickMacDirectory(): Promise<string> {
  const { stdout } = await execFileAsync("osascript", [
    "-e",
    'POSIX path of (choose folder with prompt "Select workspace folder")',
  ]);
  return stdout.trim();
}

async function pickDirectory(): Promise<string> {
  switch (process.platform) {
    case "win32":
      return pickWindowsDirectory();
    case "darwin":
      return pickMacDirectory();
    default:
      throw new Error(`Directory picker is not supported on ${process.platform}.`);
  }
}

async function handlePutAgents(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const workspaceId = url.searchParams.get("workspaceId") || activeWorkspaceId;
  if (!workspaceId || !workspaceStore.get(workspaceId)) {
    sendJson(res, 409, { ok: false, message: "Create or select a workspace before saving agents." });
    return;
  }
  if ([...contextMap].some(([key, ctx]) => key.startsWith(`${workspaceId}:`) && ctx.hasRunningOrQueued())) {
    sendJson(res, 409, { ok: false, message: "Cannot save while an agent is running. Wait for it to finish." });
    return;
  }

  const input = (await readJson(req)) as AgentConfigWithModelState[];
  if (!Array.isArray(input)) {
    sendJson(res, 400, { ok: false, message: "Request body must be an array of agent configs." });
    return;
  }

  const errors = validateAgentConfigs(input);
  if (errors.length > 0) {
    sendJson(res, 400, { ok: false, message: errors.join(" ") });
    return;
  }

  // modelState 是 GET 响应合并的运行时快照，保存前剥离，避免污染 agents.json。
  const configs = input.map(({ modelState: _modelState, modelProbe: _modelProbe, ...config }) => config);
  // 设置页保存防护：载荷偏好若恰好等于过期会话快照的当前值、且与库内已保存
  // 偏好不同，拒绝保存，避免把较新的模型偏好静默盖回旧值。注意：刷新模型
  // 列表不会自动解开拦截——mergeProbedConfigs 保留本地未保存的选择；解开
  // 靠关闭面板不保存、重开后改回已保存偏好，或改选新值（Dot 0094 口径，
  // 详见 agent-model-guard.ts）。
  for (const config of configs) {
    if (!config.model || config.runtime !== config.model.runtimeKind) continue;
    const rejection = modelRejection(config.runtime, config.model.preferredModelId);
    if (rejection) {
      sendJson(res, 409, { ok: false, code: "MODEL_RETIRED", message: config.name + "：" + rejection });
      return;
    }
  }
  const staleOverwrite = findStaleSnapshotPreferenceOverwrite(
    configStore.load(workspaceId),
    configs,
    agentModelStateStore.load(workspaceId),
  );
  if (staleOverwrite) {
    sendJson(res, 409, {
      ok: false,
      message: `员工「${staleOverwrite.agentName}」的${staleOverwrite.field === "model" ? "模型" : staleOverwrite.field === "mode" ? "运行模式" : "思考强度"}偏好已拒绝保存：提交的值与一份较早的会话记录相同，可能来自过期的模型列表，保存会覆盖较新的偏好。解开方法：关闭设置面板且不要保存，重新打开设置面板后直接保存（重新打开时当前选中项即已保存的偏好，未保存的更改会丢失）；或改选一个不等于该旧记录值的新偏好。注意：点「刷新模型列表」只会更新可选列表，不会自动把已修改的选择改回已保存偏好。本拦截只针对这一种过期值覆盖（特定签名），并非通用的并发保存保护。`,
    });
    return;
  }
  configStore.save(workspaceId, configs);
  refreshEnabledAgentsForWorkspace(workspaceId, configs);
  if (workspaceId === activeWorkspaceId) allConfigs = configs;
  sendJson(res, 200, configsWithModelState(workspaceId));
}

function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  stopPeriodicProbe();
  sseHub.closeAll();
  for (const ctx of contextMap.values()) {
    ctx.dispose();
  }
  contextMap.clear();
  contextLru.length = 0;
  disposeAcpConnectionPool();
  const forceExitTimer = setTimeout(() => {
    process.exit(0);
  }, SHUTDOWN_FORCE_EXIT_MS);
  if (typeof forceExitTimer === "object" && "unref" in forceExitTimer) {
    forceExitTimer.unref();
  }
  server.closeAllConnections?.();
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);
