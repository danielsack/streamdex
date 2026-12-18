import test from "node:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import {
  installTravelPilot,
  contextPair,
  projectTask,
} from "../../src/custom/travel-pilot.mjs";

function fixture({ useHistory = false } = {}) {
  let now = 1800000000000,
    accountGeneration = 1;
  let task = {
    id: "task-a",
    title: "Fictional task",
    status: "running",
    lastEventAt: now,
  };
  let broken = false,
    liveRequest;
  const subscriptions = [];
  let response = {
    ok: true,
    appRunning: true,
    threadId: "task-a",
    windowId: "window-a",
    kind: "approval",
    choices: [{ action: "allow", token: "request-a" }],
  };
  let read = async () => response;
  const logs = [],
    calls = [],
    images = new Map(),
    acknowledgements = [];
  const workdesk = {},
    agentStatus = {};
  const pilot = installTravelPilot({
    store: {
      accountGeneration: () => accountGeneration,
      historyScope: () => "fixture-" + accountGeneration,
      invalidate() {},
      sessions: () => {
        if (broken) throw Error("private source detail");
        return [task];
      },
      focusedThread: () => task,
    },
    workdesk,
    agentStatus,
    settingsTargets: {},
    requestFor: useHistory ? undefined : (t) => t.pendingRequest,
    liveInput: {
      requestFor: () => liveRequest,
      update: (ids) => subscriptions.push(ids),
      stop() {},
    },
    projectName: () => "Example project",
    readLedger: { record: (t) => acknowledgements.push(t), restore: () => 0 },
    renderKey: async (a, svg) => images.set(a.id, svg),
    svgDataUrl: (s) => s,
    logger: { info: (s) => logs.push(s), warn: (s) => logs.push(s) },
    now: () => now,
    nativeCall: async (command, id, operation, token) => {
      calls.push(
        command === "act" ? { command, id, operation, token } : { command, id },
      );
      return read(command, id);
    },
  });
  pilot.setVoiceObserver(() => "off");
  const key = { id: "task-key", isKey: () => true };
  const control = {
    id: "context-key",
    isKey: () => true,
    showOk: async () => {},
    showAlert: async () => {},
  };
  return {
    pilot,
    workdesk,
    control,
    switchAccount: () => accountGeneration++,
    liveRequest: (request) => {
      liveRequest = request;
    },
    subscriptions,
    logs,
    calls,
    images,
    acknowledgements,
    mount: async () => {
      await agentStatus.draw(key, { travelPilot: true, slot: 1 });
      await workdesk.draw(control, { travelPilot: true, travelRole: "left" });
    },
    time: () => now,
    advance: (n) => (now += n),
    task: (t) => (task = { ...task, ...t }),
    broken: (v) => (broken = v),
    response: (r) => (response = r),
    read: (fn) => (read = fn),
    frame: () => pilot.inspect().frame,
    pair: () => contextPair(pilot.inspect().frame, now),
    status: () =>
      projectTask(
        pilot.inspect().frame.sessions[0],
        pilot.inspect().frame.native,
        now,
        pilot.inspect().frame.offline,
      ).status,
  };
}
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("timeouts preserve local task states and revoke previously verified approval tokens", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  await f.mount();
  await f.pilot.poll();
  assert.equal(f.pair().left.operation, "native");
  for (const reason of [
    "helper-timeout",
    "helper-unavailable",
    "no-focus",
    "accessibility",
  ]) {
    f.advance(4000);
    f.task({
      status: "needs-input",
      pendingRequest: { kind: "question", title: "Choose format" },
    });
    f.response({ ok: false, reason });
    await f.pilot.poll();
    assert.equal(f.frame().offline, false);
    assert.equal(f.status(), "needs-input");
    assert.equal(f.pair().left.operation, "open");
    assert.equal(f.pair().verified, false);
    assert.doesNotMatch(f.images.get("task-key"), /OFFLINE/);
  }
  assert.equal(f.acknowledgements.length, 0);
});

test("a thrown helper error cannot become a task-data outage or leak its message", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  await f.mount();
  f.read(async () => {
    throw Error("private task content");
  });
  await f.pilot.poll();
  assert.equal(f.frame().offline, false);
  assert.equal(f.status(), "running");
  assert.equal(f.pair().left.operation, "open");
  assert.ok(f.logs.some((s) => s.includes("helper-unavailable")));
  assert.ok(f.logs.every((s) => !s.includes("private task content")));
});

test("local data refreshes while native inspection is pending, with only one helper in flight", async (t) => {
  const f = fixture(),
    pending = deferred();
  t.after(() => f.pilot.stop());
  await f.mount();
  f.read(() => pending.promise);
  const first = f.pilot.poll();
  await tick();
  f.task({
    status: "needs-input",
    pendingRequest: { kind: "question", title: "Choose format" },
  });
  const second = f.pilot.poll();
  await tick();
  assert.equal(f.status(), "needs-input");
  assert.equal(f.calls.length, 1);
  assert.match(f.images.get("task-key"), /INPUT/);
  pending.resolve({ ok: false, reason: "helper-timeout" });
  await Promise.all([first, second]);
  assert.equal(f.status(), "needs-input");
});

test("a native reply cannot revive failed local data", async (t) => {
  const f = fixture(),
    pending = deferred();
  t.after(() => f.pilot.stop());
  await f.mount();
  f.read(() => pending.promise);
  const first = f.pilot.poll();
  await tick();
  f.broken(true);
  await f.pilot.poll();
  assert.equal(f.frame().offline, true);
  pending.resolve({
    ok: true,
    appRunning: true,
    threadId: "task-a",
    kind: "approval",
    choices: [{ action: "allow", token: "request-a" }],
  });
  await first;
  assert.equal(f.frame().offline, true);
  assert.equal(f.pair().left.operation, "none");
  f.broken(false);
  f.read(async () => ({ ok: false, reason: "helper-timeout" }));
  await f.pilot.poll();
  assert.equal(f.frame().offline, false);
  assert.equal(f.status(), "running");
});

test("a reply for a task changed during inspection cannot authorize the newly selected task", async (t) => {
  const f = fixture(),
    pending = deferred();
  t.after(() => f.pilot.stop());
  await f.mount();
  f.read(() => pending.promise);
  const first = f.pilot.poll();
  await tick();
  f.task({ id: "task-b" });
  const second = f.pilot.poll();
  await tick();
  pending.resolve({
    ok: true,
    appRunning: true,
    threadId: "task-a",
    kind: "approval",
    choices: [{ action: "allow", token: "request-a" }],
  });
  await Promise.all([first, second]);
  assert.equal(f.pair().threadId, "task-b");
  assert.equal(f.pair().left.operation, "open");
});

test("confirmed app exit remains OFFLINE until a read confirms the app is running", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  await f.mount();
  f.response({ ok: false, appRunning: false, reason: "offline" });
  await f.pilot.poll();
  assert.equal(f.status(), "offline");
  f.advance(4000);
  f.response({ ok: false, reason: "helper-timeout" });
  await f.pilot.poll();
  assert.equal(f.status(), "offline");
  f.advance(4000);
  f.response({ ok: false, appRunning: true, reason: "no-focus" });
  await f.pilot.poll();
  assert.equal(f.status(), "running");
  assert.equal(f.pair().left.operation, "open");
});

test("failed reads back off, without postponing task updates or a changed target", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  await f.mount();
  f.response({ ok: false, reason: "helper-timeout" });
  await f.pilot.poll();
  f.advance(1500);
  f.task({ status: "read" });
  await f.pilot.poll();
  assert.equal(f.calls.length, 1);
  assert.equal(f.status(), "read");
  f.task({ id: "task-b" });
  await f.pilot.poll();
  assert.equal(f.calls.length, 2);
  f.advance(3000);
  f.response({
    ok: true,
    appRunning: true,
    threadId: "task-b",
    kind: "running",
  });
  await f.pilot.poll();
  assert.equal(f.calls.length, 3);
  assert.equal(f.pair().verified, true);
  assert.ok(f.logs.includes("Travel UI controls recovered"));
});

test("the dedicated Voice observer avoids a redundant global AX scan", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  await f.mount();
  await f.pilot.poll();
  assert.deepEqual(
    f.calls.map((c) => c.command),
    ["read"],
  );
});

test("fallback Voice failure does not blank cards or discard verified task state", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  await f.mount();
  f.pilot.setVoiceObserver(() => "unknown");
  f.read(async (command) => {
    if (command === "globals") throw Error("private detail");
    return { ok: true, appRunning: true, threadId: "task-a", kind: "running" };
  });
  await f.pilot.poll();
  assert.equal(f.status(), "running");
  assert.equal(f.pair().verified, true);
  await f.pilot.poll();
  assert.equal(f.calls.filter((c) => c.command === "globals").length, 1);
});

test("a slow Voice fallback cannot extend the age of a verified action", async (t) => {
  const f = fixture(),
    pending = deferred();
  t.after(() => f.pilot.stop());
  await f.mount();
  f.pilot.setVoiceObserver(() => "unknown");
  f.read(async (command) =>
    command === "globals"
      ? pending.promise
      : {
          ok: true,
          appRunning: true,
          threadId: "task-a",
          kind: "approval",
          choices: [{ action: "allow", token: "request-a" }],
        },
  );
  const poll = f.pilot.poll();
  await tick();
  assert.equal(f.pair().left.operation, "native");
  f.advance(6000);
  pending.resolve({ ok: true, appRunning: true, voice: "off" });
  await poll;
  assert.equal(f.pair().left.operation, "open");
  assert.equal(f.pair().verified, false);
});

test("live approvals redraw cards and clear without native polling or read acknowledgements", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  await f.mount();
  f.response({
    ok: true,
    appRunning: true,
    threadId: "task-a",
    kind: "running",
    choices: [],
  });
  await f.pilot.poll();
  const reads = f.calls.length;
  f.liveRequest({
    id: "request-b",
    kind: "approval",
    title: "Permission required in Codex",
  });
  await f.pilot.poll({ localOnly: true });
  assert.equal(f.status(), "needs-input");
  assert.equal(f.pair().left.operation, "open");
  assert(f.subscriptions.at(-1).includes("task-a"));
  f.liveRequest(undefined);
  await f.pilot.poll({ localOnly: true });
  assert.equal(f.status(), "running");
  assert.equal(f.calls.length, reads);
  assert.equal(f.acknowledgements.length, 0);
});

test("a completed and read card retires only an old question, preserving newer and live requests", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  f.response({ ok: false, appRunning: true, reason: "no-focus" });
  const question = {
    kind: "question",
    id: "prompt-a",
    title: "Choose a format",
  };
  const done = f.time() - 5000;
  f.task({
    pendingRequest: question,
    status: "unread",
    completedAt: done,
    lastEventAt: done,
  });
  await f.mount();
  await f.pilot.poll();
  assert.equal(f.status(), "needs-input");
  f.task({ status: "read" });
  await f.pilot.poll({ localOnly: true });
  assert.equal(f.status(), "read");
  assert.equal(f.frame().request, undefined);
  assert.equal(f.frame().sessions[0].pendingRequest, undefined);
  for (const kind of ["approval", "question"]) {
    f.liveRequest({ id: "active", kind });
    await f.pilot.poll({ localOnly: true });
    assert.equal(f.status(), "needs-input");
    assert.equal(f.frame().request.id, "active");
  }
  f.liveRequest(undefined);
  for (const change of [
    { pendingRequest: { kind: "plan" } },
    { pendingRequest: { kind: "approval" } },
    { pendingRequest: question, lastEventAt: done + 1 },
    { status: "running", completedAt: undefined },
  ]) {
    f.task(change);
    await f.pilot.poll({ localOnly: true });
    assert.equal(f.status(), "needs-input");
  }
  assert.equal(f.acknowledgements.length, 0);
});

test("a pending status read hides old requests but still shows live input", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  f.response({ ok: false, appRunning: true, reason: "no-focus" });
  f.task({
    tailLoading: true,
    status: "idle",
    lastEventAt: 0,
    runningHintUntil: f.time() + 2500,
    pendingRequest: { kind: "question", id: "old" },
  });
  await f.mount();
  await f.pilot.poll();
  assert.equal(f.frame().request, undefined);
  assert.equal(f.frame().sessions[0].pendingRequest, undefined);
  assert.match(f.images.get("task-key"), /RUN/);
  f.liveRequest({ kind: "approval", id: "current" });
  await f.pilot.poll({ localOnly: true });
  assert.equal(f.status(), "needs-input");
  assert.equal(f.frame().request.id, "current");
  assert.equal(f.acknowledgements.length, 0);
});

test("progress keeps INPUT on the key without carrying forward a question or action token", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "streamdex-prompt-"));
  const file = join(root, "fixture.jsonl");
  const f = fixture({ useHistory: true });
  t.after(() => {
    f.pilot.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const line = (payload) =>
    JSON.stringify({ type: "response_item", payload }) + "\n";
  writeFileSync(
    file,
    line({
      type: "function_call",
      name: "functions.request_user_input_async",
      call_id: "format",
      arguments: JSON.stringify({ questions: [{ title: "Which format?" }] }),
    }),
  );
  f.task({ rolloutPath: file });
  f.response({
    ok: true,
    appRunning: true,
    threadId: "task-a",
    windowId: "window-a",
    kind: "running",
    choices: [],
  });
  await f.mount();
  await f.pilot.poll();
  const nativeReads = f.calls.length;
  const key = () => f.images.get("task-key");
  await t.waitFor(() => assert.match(key(), /INPUT/));
  for (let i = 0; i < 3; i++) {
    appendFileSync(
      file,
      line({ type: "message", role: "assistant", content: [] }),
    );
    await f.pilot.poll({ localOnly: true });
    assert.equal(f.frame().request, undefined);
    assert.equal(f.frame().sessions[0].pendingRequest, undefined);
    assert.equal(f.pair().kind, "running");
    assert.equal(f.pair().left.operation, "open");
    assert.match(key(), /INPUT/);
    await f.pilot.animate();
    assert.match(key(), /INPUT/);
    await t.waitFor(() => assert.equal(f.frame().request?.kind, "question"));
  }
  // The key should stay steady even when the native observation expires
  // before the new task status arrives. Never reuse the question as an action.
  f.advance(6000);
  f.task({ tailLoading: true, status: "idle", lastEventAt: 0 });
  appendFileSync(
    file,
    line({ type: "message", role: "assistant", content: [] }),
  );
  await f.pilot.poll({ localOnly: true });
  assert.equal(f.frame().request, undefined);
  assert.match(key(), /INPUT/);
  f.task({ tailLoading: false, status: "running", lastEventAt: f.time() });
  await f.pilot.poll({ localOnly: true });
  await t.waitFor(() => assert.equal(f.frame().request?.kind, "question"));
  appendFileSync(
    file,
    line({
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text:
            "<send_user_message_question_reply>" +
            JSON.stringify([
              {
                questionItemId: JSON.stringify([
                  "request_user_input_async",
                  "format",
                  0,
                ]),
                answer: "Short",
              },
            ]) +
            "</send_user_message_question_reply>",
        },
      ],
    }),
  );
  await f.pilot.poll({ localOnly: true });
  await t.waitFor(() => assert.match(key(), /RUN/));
  assert.equal(f.frame().request, undefined);
  assert.equal(f.calls.length, nativeReads);
  assert.equal(f.acknowledgements.length, 0);
});

test("an account switch clears subscriptions, cards, and in-flight control observations", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  await f.mount();
  await f.pilot.poll();
  assert.equal(f.pair().left.operation, "native");
  const pending = deferred();
  f.read(() => pending.promise);
  const old = f.pilot.poll();
  await tick();
  const initial = f.pilot.inspect().accountGeneration;
  f.switchAccount();
  f.task({ id: "task-b", title: "New workspace" });
  const changed = f.pilot.inspect();
  assert.notEqual(changed.accountGeneration, initial);
  assert.deepEqual(changed.frame.sessions, []);
  assert.equal(changed.frame.native, undefined);
  assert.deepEqual(f.subscriptions.at(-1), []);
  await f.pilot.poll({ localOnly: true });
  pending.resolve({
    ok: true,
    threadId: "task-a",
    windowId: "window-a",
    kind: "approval",
  });
  await old;
  assert.equal(f.frame().focus.id, "task-b");
  assert.equal(f.frame().native, undefined);
  assert.doesNotMatch(f.images.get("task-key"), /Fictional/);
  assert.equal(f.pair().verified, false);
});

test("Mobile latches the approval present on press and cancels a replaced request", async (t) => {
  for (const replaced of [false, true]) {
    const f = fixture();
    t.after(() => f.pilot.stop());
    await f.mount();
    await f.pilot.poll();
    const event = {
      action: f.control,
      payload: { settings: { travelPilot: true, travelRole: "left" } },
    };
    await f.workdesk.onKeyDown(event);
    f.advance(1000);
    if (replaced) {
      f.response({
        ...f.frame().native,
        choices: [{ action: "allow", token: "request-b" }],
      });
      await f.pilot.poll();
    }
    await f.workdesk.onKeyUp(event);
    assert.deepEqual(
      f.calls.filter((c) => c.command === "act"),
      replaced
        ? []
        : [
            {
              command: "act",
              id: "task-a",
              operation: "allow",
              token: "request-a",
            },
          ],
    );
  }
});
test("Mobile Voice retains the displayed proof across key down and cancels on disconnect", async (t) => {
  const f = fixture(),
    shots = [];
  t.after(() => f.pilot.stop());
  const event = {
    action: f.control,
    payload: { settings: { travelPilot: true, travelUtility: "voice" } },
  };
  let proof = { token: "start" };
  f.pilot.setVoiceObserver(() => "off", {
    captureToggle: () => proof,
    performToggle: async (shown) => {
      shots.push(shown.token);
      return { ok: true };
    },
  });
  await f.workdesk.draw(f.control, event.payload.settings);
  await f.workdesk.onKeyDown(event);
  proof = { token: "replacement" };
  await f.pilot.poll();
  await f.workdesk.onKeyUp(event);
  await f.workdesk.onKeyDown(event);
  await f.workdesk.onWillDisappear(event);
  await f.workdesk.onKeyUp(event);
  assert.deepEqual(shots, ["start"]);
});
test("last disconnect cancels observation and suppresses editor work until reconnect", async (t) => {
  const f = fixture();
  t.after(() => f.pilot.stop());
  await f.mount();
  const pending = deferred();
  f.read(() => pending.promise);
  const old = f.pilot.poll();
  await tick();
  f.pilot.setOnline(false);
  assert.deepEqual(f.subscriptions.at(-1), []);
  const before = [f.calls.length, f.subscriptions.length];
  pending.resolve({
    ok: true,
    threadId: "task-a",
    kind: "approval",
    choices: [{ action: "allow", token: "old" }],
  });
  await old;
  await f.pilot.poll();
  await f.pilot.animate();
  assert.deepEqual([f.calls.length, f.subscriptions.length], before);
  assert.deepEqual(f.frame().sessions, []);
  assert.equal(f.frame().native, undefined);
  f.task({ id: "next-card", title: "New card" });
  f.read(async () => ({
    ok: true,
    threadId: "next-card",
    kind: "idle",
    choices: [],
  }));
  f.pilot.setOnline(true);
  await tick();
  assert.equal(f.frame().focus?.id, "next-card");
  assert.ok(f.subscriptions.at(-1).includes("next-card"));
  assert.equal(f.acknowledgements.length, 0);
});
