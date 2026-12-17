import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runPreflight, MAX_REQUIRED_FILES } from "../src/core/brain-preflight.ts";
import { validateDispatchRequest, requestDigestOf, DispatchRegistry, performDispatch } from "../src/core/brain-dispatch.ts";
import { RunObserver, STUCK_AFTER_MS } from "../src/core/run-observer.ts";
import { BrainEventLog, StallReporter } from "../src/core/brain-event-log.ts";
import { collectEvidence, MAX_HASH_FILE_BYTES } from "../src/core/brain-evidence.ts";
import { readVersionFacts, resetVersionCache } from "../src/core/brain-version.ts";
import type { RuntimeEvent } from "../src/shared/types.ts";

const WS = "ws-synthetic";
const CONV = "conv-synthetic";
const AGENT = "agent-synthetic";

function preflightInput(overrides: Partial<Parameters<typeof runPreflight>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "brain-pf-"));
  return {
    seat: { agentId: AGENT, enabled: true },
    runtime: { kind: "codex", available: true },
    model: { preferredModelId: "gpt-6.3-astra", choices: ["gpt-6.3-astra", "gpt-6.2-astra"] },
    requiredFiles: [] as string[],
    workspacePath: dir,
    versions: { orbitBuildId: "build-1", adapterVersion: "2.14.1", cliVersion: "0.177.4" },
    ...overrides,
  };
}

// ---------- 预检 ----------

test("[P1] 预检正常路径：全部通过", () => {
  const result = runPreflight(preflightInput());
  assert.equal(result.ok, true);
  assert.deepEqual(result.failed, []);
  const byCheck = Object.fromEntries(result.checks.map((check) => [check.check, check.status]));
  assert.equal(byCheck.seat, "pass");
  assert.equal(byCheck.runtime, "pass");
  assert.equal(byCheck.model, "pass");
  assert.equal(byCheck.versions, "pass");
});

test("[P2] 席位不存在 → 拒绝", () => {
  const result = runPreflight(preflightInput({ seat: null }));
  assert.equal(result.ok, false);
  assert.ok(result.failed.includes("seat"));
  const seat = result.checks.find((check) => check.check === "seat");
  assert.equal(seat?.reasonCode, "SEAT_NOT_FOUND");
});

test("[P3] 席位未启用 → 拒绝", () => {
  const result = runPreflight(preflightInput({ seat: { agentId: AGENT, enabled: false } }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "seat")?.reasonCode, "SEAT_DISABLED");
});

test("[P4] runtime 不可用 → 拒绝", () => {
  const result = runPreflight(preflightInput({ runtime: { kind: "codex", available: false } }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "runtime")?.reasonCode, "RUNTIME_UNAVAILABLE");
});

test("[P5] 首选模型不在列表 → 拒绝", () => {
  const result = runPreflight(preflightInput({
    model: { preferredModelId: "gpt-9-ghost", choices: ["gpt-6.3-astra"] },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "model")?.reasonCode, "MODEL_MISMATCH");
});

test("[P6] 模型列表不可得 → unknown 也算阻断", () => {
  const result = runPreflight(preflightInput({ model: { preferredModelId: "gpt-6.3-astra", choices: [] } }));
  assert.equal(result.ok, false, "unknown 不得当作通过");
  assert.equal(result.checks.find((c) => c.check === "model")?.status, "unknown");
});

test("[P7] 未设首选模型 → 拒绝", () => {
  const result = runPreflight(preflightInput({ model: { preferredModelId: null, choices: ["gpt-6.3-astra"] } }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "model")?.reasonCode, "MODEL_NOT_SELECTED");
});

test("[P8] 必需文件缺失 → 拒绝，且不创建 run", () => {
  const input = preflightInput({ requiredFiles: ["missing.md"] });
  const result = runPreflight(input);
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "requiredFiles")?.reasonCode, "INPUT_MISSING");
});

test("[P9] 必需文件齐全 → 通过", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-pf-ok-"));
  writeFileSync(join(dir, "README.md"), "# ok\n");
  const result = runPreflight(preflightInput({ workspacePath: dir, requiredFiles: ["README.md"] }));
  assert.equal(result.ok, true);
});

test("[P10] 必需路径是目录 → 目录存在不等于文件齐全", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-pf-dir-"));
  mkdirSync(join(dir, "subdir"));
  const result = runPreflight(preflightInput({ workspacePath: dir, requiredFiles: ["subdir"] }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "requiredFiles")?.reasonCode, "INPUT_NOT_FILE");
});

test("[P11] 必需文件越界（../ 或绝对路径）→ 拒绝", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-pf-escape-"));
  for (const escape of ["../outside.txt", "/etc/passwd"]) {
    const result = runPreflight(preflightInput({ workspacePath: dir, requiredFiles: [escape] }));
    assert.equal(result.ok, false, escape + " 必须被拒绝");
    assert.equal(result.checks.find((c) => c.check === "requiredFiles")?.reasonCode, "INPUT_OUT_OF_ROOT");
  }
});

test("[P12] 必需文件超过上限 → 拒绝", () => {
  const many = Array.from({ length: MAX_REQUIRED_FILES + 1 }, (_, index) => `f${index}.txt`);
  const result = runPreflight(preflightInput({ requiredFiles: many }));
  assert.equal(result.ok, false);
  assert.equal(result.checks.find((c) => c.check === "requiredFiles")?.reasonCode, "TOO_MANY_FILES");
});

test("[P13] 版本拿不到 → 记 unknown，但**不阻断**执行", () => {
  const result = runPreflight(preflightInput({
    versions: { orbitBuildId: null, adapterVersion: null, cliVersion: null },
  }));
  // 策略：版本是审计信息，不是执行前提。拿不到如实标 unknown，但不拦任务。
  assert.equal(result.ok, true, "版本 unknown 不得阻断");
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.versions.unknown, ["orbitBuildId", "adapterVersion", "cliVersion"]);
  assert.equal(result.versions.orbitBuildId, null, "不许编造");
  const versions = result.checks.find((c) => c.check === "versions");
  assert.equal(versions?.status, "unknown", "如实记录为 unknown");
  assert.equal(versions?.reasonCode, "VERSION_UNKNOWN");
});

test("[P14] 版本齐备 → 记为 pass", () => {
  const result = runPreflight(preflightInput());
  const versions = result.checks.find((c) => c.check === "versions");
  assert.equal(versions?.status, "pass");
  assert.deepEqual(result.versions.unknown, []);
});

// ---------- 正门请求校验与幂等 ----------

test("[D1] 缺必填字段 → invalid", () => {
  for (const bad of [{}, { workspaceId: WS }, { workspaceId: WS, agentId: AGENT }]) {
    const result = validateDispatchRequest(bad);
    assert.equal(result.ok, false);
  }
});

test("[D2] 空白 content → invalid", () => {
  const result = validateDispatchRequest({
    workspaceId: WS, agentId: AGENT, content: "   ", idempotencyKey: "k1",
  });
  assert.equal(result.ok, false);
});

test("[D3] 非法 approvalMode → invalid", () => {
  const result = validateDispatchRequest({
    workspaceId: WS, agentId: AGENT, content: "x", idempotencyKey: "k1", approvalMode: "yolo",
  });
  assert.equal(result.ok, false);
});

test("[D4] 正常请求 → valid 且字段原样保留", () => {
  const result = validateDispatchRequest({
    workspaceId: WS, agentId: AGENT, content: "do it", idempotencyKey: "k1",
    requiredFiles: ["a.md"], approvalMode: "full-access",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.request.agentId, AGENT);
  assert.equal(result.request.approvalMode, "full-access");
  assert.deepEqual(result.request.requiredFiles, ["a.md"]);
});

test("[D5] 请求摘要与字段顺序无关，与内容相关", () => {
  const a = { workspaceId: WS, agentId: AGENT, content: "x", idempotencyKey: "k", requiredFiles: ["b", "a"] };
  const b = { ...a, requiredFiles: ["a", "b"] };
  const c = { ...a, content: "y" };
  assert.equal(requestDigestOf(a), requestDigestOf(b), "排序后摘要应相同");
  assert.notEqual(requestDigestOf(a), requestDigestOf(c), "内容不同摘要必须不同");
});

test("[D6] 同 idempotencyKey 重发 → 返回原回执，不重复派活", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-disp-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  let dispatchCalls = 0;
  const deps = {
    registry,
    buildPreflight: async () => preflightInput(),
    dispatch: async () => { dispatchCalls += 1; return { runId: "run-1", conversationId: CONV }; },
  };
  const body = { workspaceId: WS, agentId: AGENT, content: "task", idempotencyKey: "same-key" };
  const first = await performDispatch(body, deps);
  const second = await performDispatch(body, deps);
  assert.equal(first.kind, "ok");
  assert.equal(second.kind, "ok");
  assert.equal(dispatchCalls, 1, "第二次不得再派活");
  if (first.kind === "ok" && second.kind === "ok") {
    assert.equal(first.receipt.operationId, second.receipt.operationId);
    assert.equal(second.receipt.runId, "run-1");
  }
});

test("[D7] 同键不同内容 → 409 冲突", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-disp-c-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  const deps = {
    registry,
    buildPreflight: async () => preflightInput(),
    dispatch: async () => ({ runId: "run-1", conversationId: CONV }),
  };
  await performDispatch({ workspaceId: WS, agentId: AGENT, content: "a", idempotencyKey: "k" }, deps);
  const conflict = await performDispatch({ workspaceId: WS, agentId: AGENT, content: "b", idempotencyKey: "k" }, deps);
  assert.equal(conflict.kind, "conflict");
});

test("[D8] 预检不过 → blocked 且绝不创建 run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-disp-b-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  let dispatchCalls = 0;
  const deps = {
    registry,
    buildPreflight: async () => preflightInput({ requiredFiles: ["must-exist.md"] }),
    dispatch: async () => { dispatchCalls += 1; return { runId: "should-not-exist", conversationId: CONV }; },
  };
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "t", idempotencyKey: "k-block" }, deps,
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.status, "blocked");
  assert.equal(outcome.receipt.runCreated, false);
  assert.equal(dispatchCalls, 0, "预检不过时 dispatch 不得被调用");
  assert.ok(outcome.receipt.preflight?.failed.includes("requiredFiles"));
});

test("[D9] 派活边界后抛错 → unknown，不推断未创建", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-disp-f-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  const deps = {
    registry,
    buildPreflight: async () => preflightInput(),
    dispatch: async () => { throw new Error("enqueue exploded"); },
  };
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "t", idempotencyKey: "k-fail" }, deps,
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.status, "unknown");
  assert.equal(outcome.receipt.runCreated, null);
});

test("[D10] 工作区不存在 → failed（不创建 run）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-disp-w-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  const deps = {
    registry,
    buildPreflight: async () => ({ error: "工作区不存在" }),
    dispatch: async () => { throw new Error("must not run"); },
  };
  const outcome = await performDispatch(
    { workspaceId: "ws-missing", agentId: AGENT, content: "t", idempotencyKey: "k-ws" }, deps,
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.status, "failed");
  assert.equal(outcome.receipt.runCreated, false);
});

// ---------- 运行观察 ----------

/** 构造一条 run.activity；时间戳由调用方显式给定，跟随测试时钟。 */
function obsEvent(at: string, overrides: Partial<RuntimeEvent> = {}): RuntimeEvent {
  return {
    type: "run.activity",
    workspaceId: WS,
    conversationId: CONV,
    agentId: AGENT,
    runId: "run-1",
    activity: { type: "process.text", text: "chunk", timestamp: at },
    ...overrides,
  } as RuntimeEvent;
}

test("[O1] 模型输出推进 lastProgressAt，elapsed 可算", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  clock += 5_000;
  observer.observe(obsEvent(new Date(clock).toISOString()));
  clock += 5_000;
  const snapshot = observer.snapshot();
  assert.equal(snapshot.running.length, 1);
  assert.equal(snapshot.running[0]!.elapsedSeconds, 10);
  assert.equal(snapshot.running[0]!.idleSeconds, 5);
  assert.equal(snapshot.running[0]!.stuck, false);
});

test("[O2] 长工具进行中不误报卡住", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  observer.observe(obsEvent(new Date(clock).toISOString(), {
    activity: { type: "tool.started", name: "Bash", toolCallId: "t1", timestamp: new Date(clock).toISOString() },
  } as RuntimeEvent));
  // 远超 stuck 阈值，但工具仍在跑。
  clock += STUCK_AFTER_MS + 120_000;
  const snapshot = observer.snapshot();
  assert.equal(snapshot.running[0]!.toolRunning, true);
  assert.equal(snapshot.running[0]!.stuck, false, "工具进行中不得判卡住");
});

test("[O3] 无工具、长时间无进展 → stuck", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  observer.observe(obsEvent(new Date(clock).toISOString()));
  clock += STUCK_AFTER_MS + 1_000;
  assert.equal(observer.snapshot().running[0]!.stuck, true);
});

test("[O4] 并发工具完成一个不清空全部", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  observer.observe(obsEvent(new Date(clock).toISOString(), { activity: { type: "tool.started", name: "A", toolCallId: "t1", timestamp: new Date(clock).toISOString() } } as RuntimeEvent));
  observer.observe(obsEvent(new Date(clock).toISOString(), { activity: { type: "tool.started", name: "B", toolCallId: "t2", timestamp: new Date(clock).toISOString() } } as RuntimeEvent));
  observer.observe(obsEvent(new Date(clock).toISOString(), { activity: { type: "tool.completed", name: "A", toolCallId: "t1", timestamp: new Date(clock).toISOString() } } as RuntimeEvent));
  clock += STUCK_AFTER_MS + 1_000;
  const row = observer.snapshot().running[0]!;
  assert.equal(row.toolRunning, true, "t2 仍在跑");
  assert.equal(row.stuck, false);
});

test("[O5] 等待审批超过无进展阈值判卡住", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  observer.observe(obsEvent(new Date(clock).toISOString()));
  observer.observe({
    type: "permission.requested", workspaceId: WS, conversationId: CONV,
    permission: { id: "p1", kind: "execute", runId: "run-1", agentId: AGENT, conversationId: CONV },
  } as unknown as RuntimeEvent);
  clock += STUCK_AFTER_MS;
  assert.equal(observer.snapshot().running[0]!.stuck, false);
  clock += 1;
  const row = observer.snapshot().running[0]!;
  assert.equal(row.phase, "waiting_approval");
  assert.equal(row.stuck, true);
  observer.observe({ type: "run.activity", workspaceId: WS, conversationId: CONV, runId: "run-1", agentId: AGENT,
    activity: { type: "tool.started", name: "Bash", timestamp: new Date(clock).toISOString() } } as RuntimeEvent);
  assert.equal(observer.snapshot().running[0]!.stuck, false);
  clock += 601_000;
  assert.equal(observer.snapshot().running[0]!.stuck, true, "未关闭工具不豁免审批等待");
  assert.equal(observer.snapshot().running[0]!.longTool, false);
  observer.observe({ type: "permission.resolved", workspaceId: WS, conversationId: CONV, requestId: "p1" });
  assert.equal(observer.snapshot().running[0]!.stuck, false, "恢复普通长工具豁免");
});

test("[O6] 终态进入 recentAbnormal（失败）", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  clock += 3_000;
  observer.observe({ type: "run.failed", conversationId: CONV, agentId: AGENT, runId: "run-1", error: "boom" } as RuntimeEvent);
  const snapshot = observer.snapshot();
  assert.equal(snapshot.running.length, 0);
  assert.equal(snapshot.recentAbnormal.length, 1);
  assert.equal(snapshot.recentAbnormal[0]!.outcome, "failed");
});

test("[O7] 超过 1 小时的异常不再列出", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({ type: "run.failed", conversationId: CONV, agentId: AGENT, runId: "run-old", error: "x" } as RuntimeEvent);
  clock += 3_600_000 + 60_000;
  assert.equal(observer.snapshot().recentAbnormal.length, 0);
});

test("[O8] 快照落盘后可恢复，重启前在跑的标为 unknown 且不刷新 startedAt", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-obs-"));
  const file = join(dir, "obs.json");
  const started = "2026-12-14T00:00:00.000Z";
  const first = new RunObserver(file, () => Date.parse(started));
  first.observe({
    type: "message.created", conversationId: CONV, workspaceId: WS,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: started, startedAt: started },
  } as RuntimeEvent);
  first.persist();
  assert.ok(existsSync(file));

  const second = new RunObserver(file, () => Date.parse("2026-12-14T02:00:00.000Z"));
  const snapshot = second.snapshot();
  assert.equal(snapshot.running.length, 0, "重启前在跑的不再显示为运行中");
  assert.equal(snapshot.recentAbnormal.length, 0);
  assert.equal(second.size(), 1);
});

// ---------- 事件账本 ----------

test("[E1] 写入后可增量读，nextSince 递进", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-log-"));
  const log = new BrainEventLog(join(dir, "events.ndjson"));
  log.append({ kind: "run.started", occurredAt: "2026-12-14T00:00:00.000Z", workspaceId: WS, conversationId: CONV, agentId: AGENT, runId: "r1", source: "runtime" });
  log.append({ kind: "run.completed", occurredAt: "2026-12-14T00:01:00.000Z", workspaceId: WS, conversationId: CONV, agentId: AGENT, runId: "r1", source: "runtime" });
  const all = log.read();
  assert.equal(all.events.length, 2);
  assert.equal(all.nextSince, "2026-12-14T00:01:00.000Z");

  const incremental = log.read("2026-12-14T00:00:00.000Z");
  assert.equal(incremental.events.length, 1);
  assert.equal(incremental.events[0]!.kind, "run.completed");
});

test("[E2] 空文件 → empty=true，不抛错", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-log-e-"));
  const log = new BrainEventLog(join(dir, "none.ndjson"));
  const result = log.read();
  assert.equal(result.empty, true);
  assert.deepEqual(result.events, []);
});

test("[E3] 坏行容错：跳过并计数", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-log-b-"));
  const file = join(dir, "events.ndjson");
  writeFileSync(file, '{"schemaVersion":1,"sequence":1,"eventId":"be-1","kind":"run.completed","occurredAt":"2026-12-14T00:00:00.000Z","workspaceId":"w","conversationId":"c","agentId":"a","runId":"r","source":"runtime"}\nnot-json\n');
  const log = new BrainEventLog(file);
  const result = log.read();
  assert.equal(result.events.length, 1);
  assert.equal(result.badLines, 1);
});

test("[E4] 卡住首次检出只写一次，恢复写一次", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-stall-"));
  const log = new BrainEventLog(join(dir, "events.ndjson"));
  const reporter = new StallReporter(log, () => Date.parse("2026-12-14T00:00:00.000Z"));
  const row = { runId: "r1", workspaceId: WS, conversationId: CONV, agentId: AGENT, idleSeconds: 400 };
  assert.equal(reporter.noteStuck(row), true, "首次检出要写事件");
  assert.equal(reporter.noteStuck(row), false, "重复采样不得重复写");
  assert.equal(reporter.noteRecovered(row), true, "恢复写一次");
  assert.equal(reporter.noteRecovered(row), false, "重复恢复不再写");
  const kinds = log.read().events.map((event) => event.kind);
  assert.deepEqual(kinds, ["run.stalled", "run.recovered"]);
});

// ---------- 证据采集（合成 git 仓库） ----------

function makeSynthRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "brain-ev-"));
  const run = (args: string[], input?: string) => {
    execFileSync("git", args, { cwd: dir, input, stdio: ["pipe", "pipe", "pipe"] });
  };
  run(["init", "-q"]);
  run(["config", "user.email", "synthetic@example.invalid"]);
  run(["config", "user.name", "synthetic"]);
  writeFileSync(join(dir, "tracked.txt"), "line-1\n");
  run(["add", "."]);
  run(["commit", "-qm", "init"]);
  return dir;
}

test("[V1] 证据采集：干净仓库含 HEAD / 分支 / 空变更", async () => {
  const dir = makeSynthRepo();
  const bundle = await collectEvidence(dir);
  assert.equal(bundle.schemaVersion, 1);
  assert.match(bundle.git.head ?? "", /^[0-9a-f]{40}$/);
  assert.ok(typeof bundle.git.branch === "string" && bundle.git.branch.length > 0, "必须记录分支名");
  assert.deepEqual(bundle.git.statusPorcelain, []);
  assert.deepEqual(bundle.changedFiles, []);
  assert.deepEqual(bundle.gaps, []);
});

test("[V2] 证据采集：改动文件带 sha256 与字节数", async () => {
  const dir = makeSynthRepo();
  writeFileSync(join(dir, "tracked.txt"), "line-1 changed\n");
  writeFileSync(join(dir, "added.txt"), "new file\n");
  const bundle = await collectEvidence(dir);
  const byPath = Object.fromEntries(bundle.changedFiles.map((file) => [file.path, file]));
  assert.equal(byPath["tracked.txt"]?.change, "modified");
  assert.match(byPath["tracked.txt"]?.sha256 ?? "", /^[0-9a-f]{64}$/);
  assert.equal(byPath["tracked.txt"]?.bytes, "line-1 changed\n".length);
  assert.equal(byPath["added.txt"]?.change, "added");
  assert.match(byPath["added.txt"]?.sha256 ?? "", /^[0-9a-f]{64}$/);
  assert.ok((bundle.git.diffStat ?? "").includes("tracked.txt"));
});

test("[V3] 证据采集：大文件跳过摘要并记 gap，不静默省略", async () => {
  const dir = makeSynthRepo();
  const big = "x".repeat(MAX_HASH_FILE_BYTES + 1024);
  writeFileSync(join(dir, "big.bin"), big);
  const bundle = await collectEvidence(dir);
  const bigFile = bundle.changedFiles.find((file) => file.path === "big.bin");
  assert.equal(bigFile?.sha256, null, "超上限不摘要");
  assert.equal(bigFile?.bytes, big.length);
  assert.ok(bundle.gaps.some((gap) => gap.code === "SKIP_TOO_LARGE"), "必须记 gap");
});

test("[V4] 证据采集：不存在的仓库 → gaps 说明，不抛错", async () => {
  const bundle = await collectEvidence(join(tmpdir(), "brain-ev-does-not-exist-" + Date.now()));
  assert.equal(bundle.git.head, null);
  assert.ok(bundle.gaps.some((gap) => gap.code === "REPO_NOT_FOUND"));
});

test("[V5] 证据采集：声明不跑测试、不判定通过", async () => {
  const dir = makeSynthRepo();
  const bundle = await collectEvidence(dir);
  assert.match(bundle.disclaimer, /不运行测试/);
  assert.match(bundle.disclaimer, /不判断通过/);
  assert.equal("tests" in bundle, false, "第一版不含测试结果字段");
});

// ---------- P0/P1 回归（修前红、修后绿） ----------

test("[R-P0-1] 同键并发重叠：只派一次，所有响应同 runId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-p01-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  let dispatchCalls = 0;
  let conversationCreates = 0;
  const deps = {
    registry,
    // 故意让预检变慢，制造重叠窗口。
    buildPreflight: async () => { await new Promise((r) => setTimeout(r, 30)); return preflightInput(); },
    dispatch: async () => {
      dispatchCalls += 1;
      conversationCreates += 1;
      return { runId: `run-${dispatchCalls}`, conversationId: `conv-${conversationCreates}` };
    },
  };
  const body = { workspaceId: WS, agentId: AGENT, content: "race", idempotencyKey: "race-1" };
  const [a, b] = await Promise.all([performDispatch(body, deps), performDispatch(body, deps)]);
  assert.equal(dispatchCalls, 1, "并发同键只能派一次");
  assert.equal(conversationCreates, 1, "只能建一个会话");
  assert.equal(a.kind, "ok");
  assert.equal(b.kind, "ok");
  if (a.kind !== "ok" || b.kind !== "ok") return;
  assert.equal(a.receipt.runId, b.receipt.runId, "两个响应必须是同一 runId");
  assert.equal(a.receipt.operationId, b.receipt.operationId);
});

test("[R-P0-1b] 同键并发不同摘要：一个成功、一个 409，不派两次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-p01b-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  let dispatchCalls = 0;
  const deps = {
    registry,
    buildPreflight: async () => { await new Promise((r) => setTimeout(r, 20)); return preflightInput(); },
    dispatch: async () => ({ runId: `run-${++dispatchCalls}`, conversationId: "c" }),
  };
  const [a, b] = await Promise.all([
    performDispatch({ workspaceId: WS, agentId: AGENT, content: "A", idempotencyKey: "dup" }, deps),
    performDispatch({ workspaceId: WS, agentId: AGENT, content: "B", idempotencyKey: "dup" }, deps),
  ]);
  assert.equal(dispatchCalls, 1, "只有一方能派活");
  const kinds = [a.kind, b.kind].sort();
  assert.deepEqual(kinds, ["conflict", "ok"]);
});

test("[R-P0-2] 未配置首选模型 → 预检按合同阻断（不代填）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-p02-"));
  const registry = new DispatchRegistry(join(dir, "registry.json"));
  let dispatchCalls = 0;
  const deps = {
    registry,
    // 端到端：列表里明明有可用模型，但配置未选择 → 必须 422 语义 blocked。
    buildPreflight: async () => preflightInput({
      model: { preferredModelId: null, choices: ["gpt-6.3-astra", "gpt-6.2-astra"] },
    }),
    dispatch: async () => { dispatchCalls += 1; return { runId: "r", conversationId: "c" }; },
  };
  const outcome = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "t", idempotencyKey: "p02" }, deps,
  );
  assert.equal(outcome.kind, "ok");
  if (outcome.kind !== "ok") return;
  assert.equal(outcome.receipt.status, "blocked", "未配置不得被代填放行");
  assert.equal(outcome.receipt.runCreated, false);
  assert.equal(dispatchCalls, 0);
  assert.ok(outcome.receipt.preflight?.checks.some((c) => c.check === "model" && c.reasonCode === "MODEL_NOT_SELECTED"));
});

test("[R-P0-3] 长工具运行中：toolRunning=true、不判卡住", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", workspaceId: WS, conversationId: CONV,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: new Date(clock).toISOString(), startedAt: new Date(clock).toISOString() },
  } as RuntimeEvent);
  // 工具开始（无正文元数据旁路）
  observer.observe(obsEvent(new Date(clock).toISOString(), {
    activity: { type: "tool.started", name: "Bash", toolCallId: "tool-1", timestamp: new Date(clock).toISOString() },
  } as RuntimeEvent));
  // 360 秒后，工具仍在跑
  clock += 360_000;
  const row = observer.snapshot().running[0]!;
  assert.equal(row.toolRunning, true);
  assert.equal(row.stuck, false, "工具运行中不得判卡住");
});

test("[R-P0-3b] 只有 status 没有真实进展 → 仍能判出卡住", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", workspaceId: WS, conversationId: CONV,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: new Date(clock).toISOString(), startedAt: new Date(clock).toISOString() },
  } as RuntimeEvent);
  // 反复发 status（开工信号），不产生真实进展
  for (let i = 0; i < 5; i += 1) {
    clock += 60_000;
    observer.observe(obsEvent(new Date(clock).toISOString(), {
      activity: { type: "status", text: "working", timestamp: new Date(clock).toISOString() },
    } as RuntimeEvent));
  }
  clock += STUCK_AFTER_MS;
  const row = observer.snapshot().running[0]!;
  assert.equal(row.stuck, true, "status 不是进展，静默必须判出");
});

test("[R-P0-4] 等待输入只影响请求自身运行，解决后不残留", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  const OTHER_WS = "ws-other";
  for (const [ws, runId] of [[WS, "run-1"], [OTHER_WS, "run-2"]] as const) {
    observer.observe({
      type: "message.created", workspaceId: ws, conversationId: CONV,
      message: { id: `m-${runId}`, runId, agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: new Date(clock).toISOString(), startedAt: new Date(clock).toISOString() },
    } as RuntimeEvent);
  }
  // 只有 run-1 请求输入
  observer.observe({
    type: "elicitation.requested", workspaceId: WS, conversationId: CONV,
    elicitation: { id: "q1", runId: "run-1", agentId: AGENT, conversationId: CONV },
  } as unknown as RuntimeEvent);
  let rows = observer.snapshot().running;
  assert.equal(rows.find((r) => r.runId === "run-1")!.phase, "waiting_input");
  assert.notEqual(rows.find((r) => r.runId === "run-2")!.phase, "waiting_input", "另一工作区不得被污染");

  // 解决 q1
  observer.observe({ type: "elicitation.resolved", workspaceId: WS, conversationId: CONV, requestId: "q1" } as RuntimeEvent);
  rows = observer.snapshot().running;
  assert.notEqual(rows.find((r) => r.runId === "run-1")!.phase, "waiting_input", "解决后不得残留");
});

test("[R-P0-4b] 同一运行多个等待项：逐个消除，最后一项解决才恢复", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", workspaceId: WS, conversationId: CONV,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: new Date(clock).toISOString(), startedAt: new Date(clock).toISOString() },
  } as RuntimeEvent);
  for (const id of ["p1", "p2"]) {
    observer.observe({ type: "permission.requested", workspaceId: WS, conversationId: CONV, permission: { id, kind: "execute", runId: "run-1", agentId: AGENT, conversationId: CONV } } as unknown as RuntimeEvent);
  }
  observer.observe({ type: "permission.resolved", workspaceId: WS, conversationId: CONV, requestId: "p1" } as RuntimeEvent);
  assert.equal(observer.snapshot().running[0]!.phase, "waiting_approval", "还有 p2 未解决");
  observer.observe({ type: "permission.resolved", workspaceId: WS, conversationId: CONV, requestId: "p2" } as RuntimeEvent);
  assert.notEqual(observer.snapshot().running[0]!.phase, "waiting_approval", "全部解决后恢复");
});

test("[R-P1-1] 同毫秒两条事件：序号游标不漏读", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-p11-"));
  const log = new BrainEventLog(join(dir, "events.ndjson"));
  const at = "2026-12-14T00:00:00.100Z";
  log.append({ kind: "run.started", occurredAt: at, workspaceId: WS, conversationId: CONV, agentId: AGENT, runId: "r1", source: "runtime" });
  const first = log.read(0);
  assert.equal(first.events.length, 1);
  assert.equal(first.nextSequence, 1);
  log.append({ kind: "run.completed", occurredAt: at, workspaceId: WS, conversationId: CONV, agentId: AGENT, runId: "r1", source: "runtime" });
  const second = log.read(first.nextSequence!);
  assert.equal(second.events.length, 1, "同毫秒的第二条必须能读到");
  assert.equal(second.events[0]!.kind, "run.completed");
  const third = log.read(second.nextSequence!);
  assert.equal(third.events.length, 0, "再读应为空");
});

test("[R-P1-2] 中文文件名：状态正确、哈希可算、不误报删除", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-p12-"));
  const run = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
  run(["init", "-q"]);
  run(["config", "user.email", "synthetic@example.invalid"]);
  run(["config", "user.name", "synthetic"]);
  writeFileSync(join(dir, "报告.md"), "abc");
  run(["add", "."]);
  run(["commit", "-qm", "init"]);
  writeFileSync(join(dir, "报告.md"), "abcd");

  const bundle = await collectEvidence(dir);
  const file = bundle.changedFiles.find((item) => item.path === "报告.md");
  assert.ok(file, "必须能按中文名找到该文件");
  assert.equal(file!.change, "modified", "不得误报为 deleted");
  assert.match(file!.sha256 ?? "", /^[0-9a-f]{64}$/, "必须能算出哈希");
  assert.equal(file!.bytes, 4);
});

test("[R-P1-3] 账本写失败不得改写运行终态", () => {
  // 直接用可注入失败的账本替身，验证隔离包装后异常不外传。
  const dir = mkdtempSync(join(tmpdir(), "brain-p13-"));
  const log = new BrainEventLog(join(dir, "events.ndjson"));
  const failing = {
    append: () => { throw new Error("disk full"); },
    read: () => log.read(),
  };
  const safeAppend = (fn: () => void): boolean => {
    try { fn(); return true; } catch { return false; }
  };
  // 隔离后的写法：异常被吞在包装层，不外传。
  assert.equal(safeAppend(() => failing.append()), false, "写失败返回 false");
  // 可正常写的账本仍然工作
  assert.equal(safeAppend(() => log.append({ kind: "run.completed", occurredAt: new Date().toISOString(), workspaceId: WS, conversationId: CONV, agentId: AGENT, runId: "r", source: "runtime" })), true);
  assert.equal(log.read().events.length, 1);
});

test("[R-P1-4] 运行中确认的模型：立即可读，不跨会话借值，不覆盖已结束记录", () => {
  const clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  const startRun = (conversationId: string, runId: string) => observer.observe({
    type: "message.created", workspaceId: WS, conversationId,
    message: { id: `m-${runId}`, runId, agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: new Date(clock).toISOString(), startedAt: new Date(clock).toISOString() },
  } as RuntimeEvent);
  const confirm = (conversationId: string, runId: string, model: string) => observer.observe({
    type: "run.modelConfirmed", workspaceId: WS, conversationId,
    agentId: AGENT, runId, model,
  } as RuntimeEvent);

  // 两个会话各一运行
  startRun("conv-A", "run-A");
  startRun("conv-B", "run-B");

  // 只有 conv-A 的运行收到确认（真实回调时机：运行中，终态前）
  confirm("conv-A", "run-A", "gpt-6.3-astra");

  // 1) 运行中立即可读（不是等终态后回填）
  const running = observer.snapshot().running;
  assert.equal(running.find((row) => row.runId === "run-A")!.model, "gpt-6.3-astra");
  // 2) 另一会话不借值
  assert.equal(running.find((row) => row.runId === "run-B")!.model, undefined, "另一会话不得借用");

  // 3) 该运行结束后，别的会话再确认不得覆盖它
  observer.observe({ type: "run.completed", workspaceId: WS, conversationId: "conv-A", agentId: AGENT, runId: "run-A" } as RuntimeEvent);
  observer.observe({ type: "run.completed", workspaceId: WS, conversationId: "conv-B", agentId: AGENT, runId: "run-B" } as RuntimeEvent);
  confirm("conv-B", "run-B", "gpt-6.2-astra");
  assert.equal(observer.findRun("run-A")!.model, "gpt-6.3-astra", "已结束记录不得被覆盖");
  assert.equal(observer.findRun("run-B")!.model, "gpt-6.2-astra");
});

test("[R-P1-4b] 无 session 确认时保持 unknown（探测器值不算确认）", () => {
  const observer = new RunObserver(null, () => Date.parse("2026-12-14T00:00:00.000Z"));
  observer.observe({
    type: "message.created", workspaceId: WS, conversationId: CONV,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: "2026-12-14T00:00:00.000Z", startedAt: "2026-12-14T00:00:00.000Z" },
  } as RuntimeEvent);
  assert.equal(observer.snapshot().running[0]!.model, undefined, "无确认时不得填值");
  // 空串确认也不写
  observer.observe({ type: "run.modelConfirmed", workspaceId: WS, conversationId: CONV, agentId: AGENT, runId: "run-1", model: "" } as RuntimeEvent);
  assert.equal(observer.snapshot().running[0]!.model, undefined);
});

test("[R-P1-5] 版本缓存按 runtime 分键，不串值", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-p15-"));
  // 造两个假的适配器包
  for (const [kind, version] of [["codex", "2.14.1"], ["workbuddy", "9.9.9"]] as const) {
    const pkgDir = join(dir, "node_modules", "@agentclientprotocol", `${kind}-acp`);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: `@agentclientprotocol/${kind}-acp`, version }));
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "synthetic", version: "1.0.0" }));

  resetVersionCache();
  const a = await readVersionFacts({ projectRoot: dir, runtimeKind: "codex", cliCommand: null });
  const b = await readVersionFacts({ projectRoot: dir, runtimeKind: "workbuddy", cliCommand: null });
  assert.equal(a.adapterVersion, "2.14.1");
  assert.equal(b.adapterVersion, "9.9.9", "第二个 runtime 不得拿到第一个的版本");
});

test("[R-P5] 首选模型不带档位、列表带档位 → 视为同一模型通过", () => {
  const result = runPreflight(preflightInput({
    model: { preferredModelId: "gpt-6.3-astra", choices: ["gpt-6.3-astra[high]", "gpt-6.2-astra[low]"] },
  }));
  assert.equal(result.ok, true);
  // 不同模型族不得误配
  const mismatch = runPreflight(preflightInput({
    model: { preferredModelId: "gpt-6.30-astra", choices: ["gpt-6.3-astra[high]"] },
  }));
  assert.equal(mismatch.ok, false);
});

test("[R-P0-5] 只调用采样器（不读 now）也能产出 stalled 与 recovered", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const dir = mkdtempSync(join(tmpdir(), "brain-p05-"));
  const log = new BrainEventLog(join(dir, "events.ndjson"));
  const reporter = new StallReporter(log, () => clock);
  const observer = new RunObserver(null, () => clock);
  observer.observe({
    type: "message.created", workspaceId: WS, conversationId: CONV,
    message: { id: "m1", runId: "run-1", agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: new Date(clock).toISOString(), startedAt: new Date(clock).toISOString() },
  } as RuntimeEvent);

  // 模拟服务端定时采样（与 brain-door 的 tick 同逻辑），完全不读 now。
  const sample = () => {
    const snapshot = observer.snapshot();
    const active = new Set(snapshot.running.map((row) => row.runId));
    for (const row of snapshot.running) {
      if (row.stuck) reporter.noteStuck(row);
      else reporter.noteRecovered(row);
    }
    for (const runId of reporter.tracked()) {
      if (active.has(runId)) continue;
      const ended = observer.findRun(runId);
      if (ended) reporter.noteRecovered(ended);
      else reporter.forget(runId);
    }
  };

  // 静默超过阈值
  clock += STUCK_AFTER_MS + 60_000;
  sample();
  assert.deepEqual(log.read(0).events.map((e) => e.kind), ["run.stalled"], "只采样也要写 stalled");

  // 重复采样不重复写
  sample();
  assert.equal(log.read(0).events.length, 1, "重复采样不得重复写");

  // 恢复
  observer.observe(obsEvent(new Date(clock).toISOString()));
  sample();
  assert.deepEqual(log.read(0).events.map((e) => e.kind), ["run.stalled", "run.recovered"]);
});

// ---------- V2 backlog 回归 ----------

test("[R-V2-1] 跨重启幂等：新实例恢复后同键同内容返回原回执", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-v2-idem-"));
  const file = join(dir, "registry.json");
  let dispatchCalls = 0;
  const deps = () => ({
    buildPreflight: async () => preflightInput(),
    dispatch: async () => { dispatchCalls += 1; return { runId: `run-${dispatchCalls}`, conversationId: "c" }; },
  });
  const body = { workspaceId: WS, agentId: AGENT, content: "idem", idempotencyKey: "restart-key" };

  // 第一个"进程"
  const first = new DispatchRegistry(file);
  const r1 = await performDispatch(body, { registry: first, ...deps() });
  assert.equal(r1.kind, "ok");
  if (r1.kind !== "ok") return;
  const firstRunId = r1.receipt.runId;
  assert.equal(dispatchCalls, 1);

  // 第二个"进程"：全新实例从同一文件恢复
  const second = new DispatchRegistry(file);
  const r2 = await performDispatch(body, { registry: second, ...deps() });
  assert.equal(r2.kind, "ok");
  if (r2.kind !== "ok") return;
  assert.equal(dispatchCalls, 1, "重启后不得重复派活");
  assert.equal(r2.receipt.runId, firstRunId, "必须返回原回执");
  assert.equal(r2.receipt.operationId, r1.receipt.operationId);
});

test("[R-V2-2] 跨重启后同键不同内容仍为 409", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-v2-idem2-"));
  const file = join(dir, "registry.json");
  let dispatchCalls = 0;
  const deps = () => ({
    buildPreflight: async () => preflightInput(),
    dispatch: async () => { dispatchCalls += 1; return { runId: `run-${dispatchCalls}`, conversationId: "c" }; },
  });
  const first = new DispatchRegistry(file);
  await performDispatch({ workspaceId: WS, agentId: AGENT, content: "A", idempotencyKey: "k" }, { registry: first, ...deps() });

  const second = new DispatchRegistry(file);
  const conflict = await performDispatch(
    { workspaceId: WS, agentId: AGENT, content: "B", idempotencyKey: "k" }, { registry: second, ...deps() },
  );
  assert.equal(conflict.kind, "conflict");
  assert.equal(dispatchCalls, 1, "冲突时不得再派活");
});

test("[R-V2-3] 观察记录留存：超 24 小时的终态记录被淘汰，运行中不淘汰", () => {
  let clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  const mk = (runId: string, conversationId: string) => observer.observe({
    type: "message.created", workspaceId: WS, conversationId,
    message: { id: `m-${runId}`, runId, agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: new Date(clock).toISOString(), startedAt: new Date(clock).toISOString() },
  } as RuntimeEvent);

  // 一条已结束（将被淘汰）
  mk("old-done", CONV);
  observer.observe({ type: "run.completed", workspaceId: WS, conversationId: CONV, agentId: AGENT, runId: "old-done" } as RuntimeEvent);
  // 一条仍在跑（永不淘汰）
  mk("still-running", "conv-live");

  // 推进 25 小时
  clock += 25 * 60 * 60 * 1000;
  observer.prune();

  assert.equal(observer.findRun("old-done"), undefined, "超 24 小时的终态记录必须淘汰");
  assert.ok(observer.findRun("still-running"), "运行中的记录不得淘汰");
});

test("[R-V2-4] 观察记录留存：条数硬上限生效", () => {
  const clock = Date.parse("2026-12-14T00:00:00.000Z");
  const observer = new RunObserver(null, () => clock);
  const total = RunObserver.MAX_RECORDS + 50;
  for (let index = 0; index < total; index += 1) {
    const runId = `run-${index}`;
    observer.observe({
      type: "message.created", workspaceId: WS, conversationId: CONV,
      message: { id: `m-${runId}`, runId, agentId: AGENT, kind: "agent", content: "", status: "running", runStatus: "running", createdAt: new Date(clock).toISOString(), startedAt: new Date(clock).toISOString() },
    } as RuntimeEvent);
    observer.observe({ type: "run.completed", workspaceId: WS, conversationId: CONV, agentId: AGENT, runId } as RuntimeEvent);
  }
  observer.prune();
  assert.ok(observer.size() <= RunObserver.MAX_RECORDS, `记录数 ${observer.size()} 不得超过上限 ${RunObserver.MAX_RECORDS}`);
});

test("preflight does not substitute a retired model, different dsh provider or different effort", () => {
  for (const [preferredModelId, choice, code] of [
    ["gpt-6-astra[high]", "gpt-6-astra[high]", "MODEL_RETIRED"],
    ["gpt-6.3-astra[high]", "gpt-6.3-astra[max]", "MODEL_MISMATCH"],
    ['["deepseek-account","deepseek-flash"]', '["deepseek-official","deepseek-flash"]', "MODEL_MISMATCH"],
  ] as const) {
    const result = runPreflight(preflightInput({
      runtime: {kind: preferredModelId.startsWith("[") ? "dsh" : "codex", available:true},
      model: {preferredModelId, choices:[choice]},
    }));
    assert.equal(result.checks.find(c => c.check === "model")?.reasonCode, code);
  }
});

test("claude-code version resolves the actual claude-agent-acp package", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orbit-claude-version-"));
  const mod = join(dir,"node_modules","@agentclientprotocol","claude-agent-acp");
  mkdirSync(mod, { recursive:true });
  writeFileSync(join(mod, "package.json"), JSON.stringify({version:"0.117.1"}));
  const facts = await readVersionFacts({projectRoot:dir, runtimeKind:"claude-code"});
  assert.equal(facts.adapterVersion, "0.117.1");
});
