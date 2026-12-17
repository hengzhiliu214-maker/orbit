import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DispatchRegistry, performDispatch, type DispatchOutcome } from "../src/core/brain-dispatch.ts";
import { MessageStore } from "../src/core/message-store.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { SessionStore } from "../src/core/session-store.ts";
import { EventBus } from "../src/core/event-bus.ts";
import { runAcp, type AcpConnector } from "../src/core/acp-runtime.ts";
import { createBrainDoor } from "../src/server/brain-door.ts";
import { RunObserver } from "../src/core/run-observer.ts";
import { BrainEventLog } from "../src/core/brain-event-log.ts";
import { RunManager } from "../src/core/run-manager.ts";
import type { RuntimeEvent, RunResult } from "../src/shared/types.ts";

function root(t: TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), "truth-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const request = { workspaceId: "w", agentId: "a", content: "work", idempotencyKey: "k" };
const facts = {
  seat: { agentId: "a", enabled: true }, runtime: { kind: "codex", available: true },
  model: { preferredModelId: "test", choices: ["test"] }, versions: {}, requiredFiles: [], workspacePath: ".",
};
function receipt(r: DispatchOutcome) {
  assert.equal(r.kind, "ok");
  return r.receipt;
}
const answer = { runId: "run1", conversationId: "c" };

for (const structured of [false, true]) {
  test("42 ACP rebind and prepare failure, zero prompts, structured=" + structured, async t => {
    const cwd = root(t), store = new SessionStore(cwd), bus = new EventBus();
    store.save("codex", "c", "a", { runtime: "codex", agentId: "a", sessionId: "bound", runCount: 1, lastRunAt: new Date().toISOString() });
    let calls = 0, prompts = 0, rebound = false;
    const connector = (() => ({
      pid: 123, initialize: async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
      loadSession: async () => { throw Error("session expired"); },
      newSession: async () => { rebound = true; return { sessionId: "fresh" }; },
      prompt: () => { prompts++; throw Error("unexpected prompt"); }, destroy() {}, close() {},
    })) as unknown as AcpConnector;
    const session = new AgentSession({ id: "a", label: "a", conversationId: "c", cwd, sessionStore: store, eventBus: bus,
      runtime: { kind: "codex", run(opts) {
        calls++;
        return runAcp({ ...opts, get preferredModelId(): string {
          if (!rebound) return "fixture";
          const error = Error("prepare");
          if (structured) Object.assign(error, { terminalFailure: { category: "aborted", reason: "aborted", message: "fixture" } });
          throw error;
        } }, { kind: "codex", displayName: "Fake", buildCommand: () => ({ file: "fake", args: [] }) }, connector);
      } } });
    session.start();
    const failure = await session.send("r", "work").then(() => assert.fail(), e => e.terminalFailure);
    assert.deepEqual([calls, prompts, store.load("codex", "c", "a")?.sessionId], [1, 0, "fresh"]);
    assert.deepEqual([failure?.category, failure?.reason, failure?.promptCalls, failure?.bindingChanged],
      ["aborted", structured ? "aborted" : "before_send", 0, true]);
    if (structured) assert.equal(failure.message, "fixture");
  });
}

for (const form of ["keyless", "explicit", "migrated"]) {
  test("42 replay/alias before persist " + form, async t => {
    const file = join(root(t), "reg");
    let effects = 0;
    const deps = { registry: new DispatchRegistry(), buildPreflight: async () => facts, dispatch: async () => { effects++; return answer; } };
    const first = receipt(await performDispatch(request, deps));
    const old = { ...first, schemaVersion: 1 as const, reservedRunId: undefined };
    const key = "w\0" + (form === "explicit" ? "k" : "ops:" + old.operationId);
    const data = JSON.stringify(form === "keyless" ? { schemaVersion: 1, receipts: [old] }
      : { schemaVersion: 2, entries: [{ key, receipt: old }] });
    fs.writeFileSync(file, data);
    const registry = new DispatchRegistry(file);
    const replay = { ...deps, registry };
    assert.equal(receipt(await performDispatch(request, replay)).runId, answer.runId);
    assert.equal((await performDispatch({ ...request, content: "other" }, replay)).kind, "conflict");
    assert.equal(registry.get("w", "k")?.runId, answer.runId);
    assert.throws(() => registry.put({ ...first, status: "blocked", runCreated: false }, "k"), /ORBIT_DATA/);
    assert.throws(() => registry.put(first, "other"), /ORBIT_DATA/);
    assert.equal(fs.readFileSync(file, "utf8"), data);
    assert.equal(new DispatchRegistry(file).get("w", "k")?.runId, answer.runId);
    assert.equal(effects, 1);
    assert.equal(receipt(await performDispatch({ ...request, idempotencyKey: "other" }, replay)).status, "dispatched");
    assert.equal(effects, 2);
  });
}

function fixture(t: TestContext) {
  const baseDir = root(t), eventLog = new BrainEventLog(join(baseDir, "events"));
  let time = Date.now();
  const file = join(baseDir, "snapshot");
  const observer = new RunObserver(file, () => time);
  const door = createBrainDoor({ baseDir, observer, eventLog } as Parameters<typeof createBrainDoor>[0]);
  t.after(door.stop);
  const bus = new EventBus(), messages = new MessageStore(), events: RuntimeEvent[] = [];
  bus.subscribe(e => { events.push(e); door.observeEvent(e); });
  const manager = new RunManager({ conversationId: "c", workspaceId: "w", eventBus: bus, messages,
    buildPrompt(_, prompt) { if (prompt === "bad") throw Error("build"); return prompt; },
    onRunCompleted() {}, agents: { get: () => ({ interrupt: () => false, send(_, prompt) {
      if (prompt === "unknown") throw Object.assign(Error("boom"), { terminalFailure: { reason: "send_unknown", category: "aborted" } });
      return new Promise<RunResult>(() => {});
    } }) } });
  const enqueue = (text: string) => manager.enqueue("a", text, messages.add({ kind: "user", content: text }));
  const advance = (seconds: number) => { time += seconds * 1000; };
  const activity = (runId: string, type: string) => door.observeEvent({ type: "run.activity", conversationId: "c", workspaceId: "w",
    agentId: "a", runId, activity: { type, name: "Read", text: "work", timestamp: new Date(time).toISOString() } });
  return { observer, eventLog, door, file, enqueue, advance, activity, events, manager };
}

test("42 immediate start before session, strict threshold, queue FIFO", t => {
  const { observer, eventLog, door, enqueue, advance, manager } = fixture(t);
  const a = enqueue("hold"), b = enqueue("two"), c = enqueue("three");
  assert.equal(observer.findRun(a.id)?.startedAt, a.startedAt);
  const start = Date.parse(a.startedAt!);
  const now = Date.parse(observer.snapshot().generatedAt);
  advance((start - now) / 1000 + 300);
  door.sample();
  assert.equal(eventLog.read().events.length, 0);
  advance(305);
  door.sample();
  assert.deepEqual(eventLog.read().events.map(e => e.kind), ["run.stalled"]);
  const rows = observer.snapshot().running.filter(r => r.lifecycle === "queued");
  assert.deepEqual(rows.map(r => [r.runId, r.queuePosition, r.idleSeconds, r.stuck]), [[b.id, 1, null, false], [c.id, 2, null, false]]);
  assert.ok(rows[0]!.queuedSeconds! >= 600);
  manager.cancel(b.id);
  assert.equal(observer.snapshot().running.find(r => r.runId === c.id)?.queuePosition, 1);
});

test("42 build failure releases slot and does not strand following run", t => {
  const { enqueue, events, observer } = fixture(t);
  const a = enqueue("bad"), b = enqueue("ok");
  assert.equal(events.filter(e => e.type === "run.failed" && e.runId === a.id).length, 1);
  assert.equal(observer.findRun(b.id)?.lifecycle, "running");
});

test("42 event carries aborted and send_unknown", t => {
  const { enqueue, events, observer } = fixture(t);
  const a = enqueue("unknown");
  const event = events.find(e => e.type === "run.failed");
  assert.ok(event?.type === "run.failed");
  assert.deepEqual([event.runOutcome, event.reasonCode, observer.findRun(a.id)?.outcome], ["aborted", "send_unknown", "send_unknown"]);
});

test("42 tick isolates snapshot and persistence failures", t => {
  const { door, observer, enqueue, advance, eventLog } = fixture(t);
  enqueue("hang");
  advance(310);
  const snapshot = observer.snapshot.bind(observer);
  observer.snapshot = () => { throw Error("fixture"); };
  assert.doesNotThrow(door.sample);
  observer.snapshot = snapshot;
  observer.persist = () => { throw Error("fixture"); };
  assert.doesNotThrow(door.sample);
  assert.equal(eventLog.read().events[0]?.kind, "run.stalled");
});

test("42 failed first alert survives immediate recovery FIFO", t => {
  const { door, eventLog, enqueue, advance, activity } = fixture(t);
  const run = enqueue("hang");
  advance(310);
  const append = eventLog.append.bind(eventLog);
  eventLog.append = () => { throw Error("write"); };
  assert.doesNotThrow(door.sample);
  activity(run.id, "process.text");
  door.sample();
  advance(310);
  door.sample();
  eventLog.append = append;
  door.sample();
  door.sample();
  assert.deepEqual(eventLog.read().events.map(e => e.kind), ["run.stalled", "run.recovered", "run.stalled"]);
});

test("42 anonymous tools pair FIFO, respect approval and report only", t => {
  const { door, eventLog, observer, enqueue, advance, activity } = fixture(t);
  const run = enqueue("hang");
  activity(run.id, "tool.started");
  activity(run.id, "tool.started");
  advance(605);
  door.sample(); door.sample();
  assert.deepEqual(eventLog.read().events.map(e => e.kind), ["run.long_tool"]);
  assert.equal(observer.snapshot().running[0]?.stuck, false);
  door.observeEvent({ type: "permission.requested", permission: { id: "p", runId: run.id, agentId: "a" } });
  activity(run.id, "tool.completed");
  assert.equal(observer.findRun(run.id)?.activeTools.length, 1);
  activity(run.id, "tool.failed");
  advance(305);
  assert.equal(observer.snapshot().running[0]?.toolRunning, false);
  assert.equal(observer.snapshot().running[0]?.phase, "waiting_approval");
  assert.equal(observer.snapshot().running[0]?.stuck, true);
  door.sample(); door.sample();
  assert.deepEqual(eventLog.read().events.map(e => e.kind), ["run.long_tool", "run.stalled"]);
  door.observeEvent({ type: "permission.resolved", requestId: "p" });
  assert.equal(observer.snapshot().running[0]?.stuck, true);
});

test("42 restart unknown stays visible outside running", t => {
  const { door, enqueue, file } = fixture(t);
  const run = enqueue("hang");
  door.sample();
  const snapshot = new RunObserver(file).snapshot();
  assert.equal(snapshot.running.length, 0);
  assert.equal(snapshot.unknown[0]?.runId, run.id);
});

for (const row of ['{"sequence":90,"sequence":1}', '{"sequence":"17"}', '{"sequence":3}\n{"sequence":3}', '{"sequence":9007199254740992}']) {
  test("42 ambiguous ledger refuses append " + row.replaceAll("\n", "/"), t => {
    const file = join(root(t), "events");
    fs.writeFileSync(file, row);
    const log = new BrainEventLog(file);
    assert.ok(log.read().badLines > 0);
    assert.throws(() => log.append({ kind: "run.started", occurredAt: "now", agentId: "a", conversationId: "c", workspaceId: "w", runId: "r", source: "runtime" }), /ORBIT_DATA/);
    assert.equal(fs.readFileSync(file, "utf8"), row);
  });
}

for (const explicit of [true, false]) {
  test("42 pre-stage v1 digest, explicit=" + explicit, async t => {
    const file = join(root(t), "reg");
    // Golden vector from 94f33f5: stage did not participate in v1 requests.
    const old = { schemaVersion: 1, requestDigest: "7769654e6b82e7ea", operationId: "op-ac525b3fd84470e0",
      workspaceId: "w", agentId: "a", status: "dispatched", runCreated: true, ...answer, createdAt: new Date().toISOString() };
    const raw = JSON.stringify(explicit ? { schemaVersion: 2, entries: [{ key: "w\0k", receipt: old }] } : { schemaVersion: 1, receipts: [old] });
    fs.writeFileSync(file, raw);
    let preflight = 0;
    const deps = { registry: new DispatchRegistry(file), buildPreflight: async () => { preflight++; return facts; }, dispatch: async () => answer };
    assert.deepEqual(receipt(await performDispatch(request, deps)), old);
    for (const extra of [{ content: "changed" }, { stage: "new" }, { conversationId: "c" }]) {
      assert.equal((await performDispatch({ ...request, ...extra }, deps)).kind, "conflict");
    }
    assert.equal(preflight, 0);
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  });
}

test("42 queued construction failure advances once, no double start", async t => {
  const messages = new MessageStore(), bus = new EventBus();
  const publications: RuntimeEvent[] = [], calls: string[] = [];
  bus.subscribe(e => publications.push(e));
  let release!: (error: Error) => void;
  const mgr = new RunManager({ conversationId: "c", workspaceId: "w", eventBus: bus, messages,
    onRunCompleted() {}, buildPrompt(_, text) { if (text === "bad") throw Error("assembly"); return text; },
    agents: { get: () => ({ interrupt: () => false, send(_, prompt) {
      calls.push(prompt);
      return new Promise<RunResult>((_, reject) => { release = reject; });
    } }) } });
  t.after(() => mgr.dispose());
  const items = ["first", "bad", "third", "fourth"].map(text => mgr.enqueue("a", text, messages.add({ kind: "user", content: text })));
  release(Error("end first"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["first", "third"]);
  assert.deepEqual(items.map(x => x.status), ["failed", "failed", "running", "queued"]);
  for (const run of items.slice(0, 3)) {
    const starts = publications.filter(e => e.type === "message.updated" && e.message.runId === run.id
      && e.message.runStatus === "running" && e.message.startedAt === run.startedAt);
    assert.equal(starts.length, 1);
  }
});

test("42 monitor retries without any further state change", t => {
  const { door, enqueue, eventLog, advance } = fixture(t);
  enqueue("hang");
  advance(305);
  const save = eventLog.append.bind(eventLog);
  eventLog.append = () => { throw Error("disk"); };
  door.sample();
  eventLog.append = save;
  door.sample(); door.sample();
  assert.deepEqual(eventLog.read().events.map(e => e.kind), ["run.stalled"]);
});

test("42 escaped duplicate sequence fails closed", t => {
  const file = join(root(t), "ledger");
  fs.writeFileSync(file, '{"sequence":22,"seque\\u006ece":3}\n');
  const log = new BrainEventLog(file);
  assert.equal(log.read().badLines, 1);
  assert.throws(() => log.append({ kind: "run.started", occurredAt: "now", agentId: "a", conversationId: "c", workspaceId: "w", runId: "r", source: "runtime" }), /ORBIT_DATA/);
});


test("46 now snapshot exposes pending request sets, reasonCode/promptCalls and health via HTTP", async t => {
  const baseDir = root(t), eventLog = new BrainEventLog(join(baseDir, "events"));
  let time = Date.parse("2026-12-16T04:00:00.000Z");
  const observer = new RunObserver(null, () => time);
  const door = createBrainDoor({ baseDir, eventLog, observer } as Parameters<typeof createBrainDoor>[0]);
  t.after(door.stop);
  const ws = "w", conv = "c", agent = "a";
  const send = (event: unknown) => door.observeEvent(event);
  send({ type: "message.created", workspaceId: ws, conversationId: conv,
    message: { id: "m1", runId: "r1", agentId: agent, kind: "agent", content: "", status: "running", runStatus: "running",
      createdAt: "2026-12-16T04:00:00.000Z", startedAt: "2026-12-16T04:00:00.000Z" } });
  send({ type: "permission.requested", workspaceId: ws, conversationId: conv,
    permission: { id: "p1", kind: "execute", runId: "r1", agentId: agent, conversationId: conv } });
  send({ type: "permission.requested", workspaceId: ws, conversationId: conv,
    permission: { id: "p2", kind: "execute", runId: "r1", agentId: agent, conversationId: conv } });
  send({ type: "elicitation.requested", workspaceId: ws, conversationId: conv,
    elicitation: { id: "e1", runId: "r1", agentId: agent, conversationId: conv, message: "input" } });
  send({ type: "elicitation.resolved", workspaceId: ws, conversationId: conv, requestId: "e1" });
  send({ type: "run.failed", workspaceId: ws, conversationId: conv, agentId: agent, runId: "r2",
    error: "prepare failed", runOutcome: "aborted", reasonCode: "before_send", promptCalls: 0, bindingChanged: true });
  let body!: { running: Array<Record<string, unknown>>; recentAbnormal: Array<Record<string, unknown>>; pendingCards: unknown[]; health: unknown };
  await door.handle({ method: "GET" } as never, new URL("http://localhost/api/brain/now"), {} as never,
    (_, status, payload) => { assert.equal(status, 200); body = payload as typeof body; });
  const row = body.running.find(item => item.runId === "r1")!;
  assert.deepEqual(row.pendingApprovals, ["p1", "p2"], "审批请求按集合返回，不因 stage 推断");
  assert.deepEqual(row.pendingInputs, [], "已解决的输入请求已移除");
  const failed = body.recentAbnormal.find(item => item.runId === "r2")!;
  assert.equal(failed.reasonCode, "before_send");
  assert.equal(failed.promptCalls, 0);
  assert.equal(failed.bindingChanged, true);
  assert.ok(Array.isArray(body.pendingCards));
  assert.ok(body.health && typeof body.health === "object");
});
