import test from "node:test";
import assert from "node:assert/strict";
import {
  createDialControls,
  dialValues,
} from "../../src/custom/dial-controls.mjs";
import { installPlusV2 } from "../../src/custom/plus-v2.mjs";
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
function fixture(options = {}) {
  const lights = [
    { on: 1, brightness: 98, temperature: 344 },
    { on: 1, brightness: 20, temperature: 344 },
  ];
  let audio = { volume: 50, muted: false },
    clock = 1000;
  const writes = [],
    reads = [],
    timings = [];
  const api = createDialControls({
    lightCount: 2,
    batchMs: 1,
    now: () => clock,
    lightRequest: async (i, patch) => {
      if (patch) {
        writes.push({ i, patch });
        lights[i] = { ...lights[i], ...patch };
      } else reads.push(i);
      return { ...lights[i] };
    },
    readAudio: async () => {
      reads.push("audio");
      return { ...audio };
    },
    writeAudio: async (patch) => {
      writes.push({ i: "audio", patch });
      audio = { ...audio, ...patch };
      return { ...audio };
    },
    onTiming: (x) => timings.push(x),
    ...options,
  });
  return { api, lights, writes, reads, timings, advance: (n) => (clock += n) };
}
test("rapid turns preserve clamping and reversals while sharing one write", async () => {
  const h = fixture();
  const results = await Promise.all([
    h.api.rotate(0, 3, "dial"),
    h.api.rotate(0, -1, "dial"),
    h.api.rotate(0, -2, "dial"),
  ]);
  assert.ok(results.every((x) => x.ok));
  assert.equal(h.lights[0].brightness, 94);
  assert.equal(h.writes.length, 1);
  assert.equal(h.reads.length, 1);
  await h.api.rotate(2, -1, "temperature");
  assert.equal(h.lights[0].temperature, 344);
  await h.api.rotate(2, 1, "temperature");
  assert.equal(h.lights[0].temperature, 341);
  h.api.stop();
});
test("power presses remain barriers between rotation batches", async () => {
  const h = fixture();
  await Promise.all([
    h.api.rotate(0, -1, "dial"),
    h.api.press(0, "dial"),
    h.api.rotate(0, -1, "dial"),
  ]);
  assert.deepEqual(
    h.writes.map((x) => x.patch),
    [{ brightness: 96 }, { on: 0 }, { brightness: 94 }],
  );
  h.api.stop();
});
test("a slow light cannot block volume or the other light", async () => {
  const gate = deferred();
  const h = fixture({
    lightRequest: async (i, patch) => {
      if (i === 0) await gate.promise;
      return {
        on: 1,
        brightness: patch?.brightness ?? 20,
        temperature: patch?.temperature ?? 220,
      };
    },
  });
  const slow = h.api.rotate(0, 1, "left");
  assert.ok((await h.api.rotate(3, 1, "volume")).ok);
  assert.ok((await h.api.rotate(1, 1, "right")).ok);
  gate.resolve();
  assert.ok((await slow).ok);
  h.api.stop();
});
test("brightness and temperature writes serialize per light and retain both fields", async () => {
  const gate = deferred(),
    entered = deferred();
  let value = { on: 1, brightness: 20, temperature: 220 },
    active = 0,
    maximum = 0;
  const h = fixture({
    lightCount: 1,
    lightRequest: async (_i, patch) => {
      active++;
      maximum = Math.max(maximum, active);
      try {
        if (patch?.brightness) {
          entered.resolve();
          await gate.promise;
        }
        value = { ...value, ...patch };
        return { ...value };
      } finally {
        active--;
      }
    },
  });
  const brightness = h.api.rotate(0, 2, "left");
  await entered.promise;
  const temperature = h.api.rotate(2, 1, "temp");
  gate.resolve();
  await Promise.all([brightness, temperature]);
  assert.equal(maximum, 1);
  assert.equal(value.brightness, 24);
  assert.equal(value.temperature, 217);
  h.api.stop();
});
test("profile cancellation and expired gestures cannot write after a slow read", async () => {
  for (const cancel of [true, false]) {
    const gate = deferred(),
      entered = deferred();
    let writes = 0;
    const h = fixture({
      lightRequest: async (_i, patch) => {
        if (patch) writes++;
        else {
          entered.resolve();
          await gate.promise;
        }
        return { on: 1, brightness: 20, temperature: 220 };
      },
    });
    const p = h.api.rotate(0, 1, "left");
    await entered.promise;
    if (cancel) h.api.cancel("left");
    else h.advance(1600);
    gate.resolve();
    assert.equal((await p).ok, false);
    assert.equal(writes, 0);
    h.api.stop();
  }
});
test("an uncertain write fails queued edits without replaying them on recovery", async () => {
  const gate = deferred(),
    entered = deferred();
  let count = 0;
  const h = fixture({
    lightRequest: async (_i, patch) => {
      if (patch) {
        count++;
        entered.resolve();
        await gate.promise;
        throw Error("timeout");
      }
      return { on: 1, brightness: 20, temperature: 220 };
    },
  });
  const a = h.api.rotate(0, 1, "left");
  await entered.promise;
  const b = h.api.rotate(0, 1, "left");
  gate.resolve();
  assert.ok((await Promise.all([a, b])).every((x) => !x.ok));
  await h.api.poll();
  assert.equal(count, 1);
  h.api.stop();
});
test("external changes reconcile and background reads cannot overwrite newer writes", async () => {
  const gate = deferred(),
    entered = deferred();
  let value = { on: 1, brightness: 20, temperature: 220 },
    hold = false;
  const h = fixture({
    lightCount: 1,
    lightRequest: async (_i, patch) => {
      if (!patch && hold) {
        entered.resolve();
        await gate.promise;
      }
      value = { ...value, ...patch };
      return { ...value };
    },
  });
  await h.api.rotate(0, 1, "left");
  assert.equal(value.brightness, 22);
  value.brightness = 60;
  hold = true;
  const poll = h.api.poll();
  await entered.promise;
  const turn = h.api.rotate(0, 1, "left");
  gate.resolve();
  await Promise.all([poll, turn]);
  assert.equal(value.brightness, 62);
  assert.equal(h.api.view()[0].value.brightness, 62);
  h.api.stop();
});
test("partial temperature failure remains explicit and readback mismatch is not success", async () => {
  const h = fixture({
    lightRequest: async (i, patch) => {
      if (i === 1) throw Error("offline");
      return { on: 1, brightness: 20, temperature: patch?.temperature ?? 220 };
    },
  });
  assert.equal((await h.api.rotate(2, 1, "temp")).reason, "partial");
  const labels = dialValues(h.api.view(), 2);
  assert.match(labels[2], /partial/);
  assert.doesNotMatch(labels[2], /Both/);
  assert.equal((await h.api.rotate(0, 1, "left")).ok, false);
  h.api.stop();
});
test("pending state retains confirmed values and stop discards unsent edits", async () => {
  const h = fixture();
  await h.api.poll();
  const op = h.api.rotate(0, -1, "left");
  assert.equal(h.api.view()[0].pending, true);
  assert.equal(h.api.view()[0].value.brightness, 98);
  h.api.stop();
  assert.equal((await op).ok, false);
  assert.equal(h.writes.length, 0);
});
test("installed controller path changes hardware while Codex observation is blocked", async () => {
  const gate = deferred(),
    entered = deferred(),
    workdesk = {},
    writes = [];
  const p = installPlusV2({
    workdesk,
    lightCount: 1,
    travelPilot: {
      inspect: () => ({ frame: { sessions: [] } }),
      presentation: () => ({}),
      poll: async () => {
        entered.resolve();
        await gate.promise;
      },
    },
    store: { focusedThread: () => undefined },
    profiles: {},
    renderFeedback: async () => {},
    svgDataUrl: (x) => x,
    lightRequest: async (_i, patch) => {
      if (patch) writes.push(patch);
      return { on: 1, brightness: patch?.brightness ?? 20, temperature: 220 };
    },
    readAudio: async () => ({ volume: 50, muted: false }),
    writeAudio: async (patch) => ({ volume: 50, muted: false, ...patch }),
    logger: { info() {}, warn() {} },
  });
  const action = { id: "fixture", isDial: () => true, isKey: () => false };
  const e = {
    action,
    payload: {
      settings: { plusV2: true, plusPage: "tasks", column: 0 },
      ticks: 1,
    },
  };
  await workdesk.onWillAppear(e);
  await entered.promise;
  await workdesk.onDialRotate(e);
  assert.deepEqual(writes, [{ brightness: 22 }]);
  gate.resolve();
  await p.poll();
  p.stop();
});

test("Plus alone refreshes on reconnect and reuses the task observer between page changes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  let observations = 0,
    renders = 0;
  const workdesk = {};
  const plus = installPlusV2({
    workdesk,
    lightCount: 1,
    travelPilot: {
      inspect: () => ({ frame: { sessions: [] } }),
      presentation: () => ({}),
      poll: async () => {
        observations++;
      },
    },
    store: { focusedThread: () => undefined },
    renderFeedback: async () => {
      renders++;
    },
    svgDataUrl: (x) => x,
    lightRequest: async () => ({ on: 1, brightness: 20, temperature: 220 }),
    readAudio: async () => ({ volume: 50, muted: false }),
    logger: { info() {}, warn() {} },
  });
  t.after(() => plus.stop());
  const action = { id: "strip", isDial: () => true };
  const event = {
    action,
    payload: { settings: { plusV2: true, plusPage: "tasks", column: 1 } },
  };
  await workdesk.onWillAppear(event);
  await flush();
  assert.equal(observations, 1);
  const initial = renders;
  t.mock.timers.tick(1500);
  await flush();
  assert.ok(renders > initial);
  assert.equal(observations, 1);
  await workdesk.onWillDisappear(event);
  await workdesk.onWillAppear(event);
  await flush();
  assert.equal(observations, 2);
  event.payload.settings.plusPage = "more";
  await workdesk.onDidReceiveSettings(event);
  await flush();
  assert.equal(observations, 3);
});

test("hardware redraw cannot renew an expired task-control confirmation", async (t) => {
  let clock = 1000,
    actions = 0;
  t.mock.method(Date, "now", () => clock);
  const workdesk = {};
  const p = installPlusV2({
    workdesk,
    lightCount: 1,
    travelPilot: {
      inspect: () => ({ frame: { sessions: [] } }),
      presentation: () => ({}),
      poll: async () => {},
    },
    store: { focusedThread: () => ({ id: "fictional-task" }) },
    profiles: {},
    executeCommand: async () => actions++,
    commands: [{ id: "fast" }],
    renderFeedback: async () => {},
    svgDataUrl: (x) => x,
    lightRequest: async (_i, patch) => ({
      on: 1,
      brightness: patch?.brightness ?? 20,
      temperature: 220,
    }),
    readAudio: async () => ({ volume: 50, muted: false }),
    writeAudio: async (patch) => ({ volume: 50, muted: false, ...patch }),
    logger: { info() {}, warn() {} },
  });
  const action = { id: "task-control", isDial: () => true, isKey: () => false };
  const settings = { plusV2: true, plusPage: "more", column: 2 };
  await workdesk.draw(action, settings);
  clock = 7000;
  await workdesk.onDialRotate({
    action: { ...action, id: "brightness" },
    payload: { settings: { ...settings, column: 0 }, ticks: 1 },
  });
  await workdesk.onTouchTap({
    action,
    payload: { settings, tapPos: [40, 70] },
  });
  assert.equal(actions, 0);
  p.stop();
});

test("an adjustment that reaches its expiry during dispatch always settles", async () => {
  let time = 0,
    dispatch;
  const h = fixture({
    now: () => time++,
    schedule: (callback) => {
      dispatch = callback;
      return 1;
    },
  });
  const result = h.api.rotate(0, 1, "left");
  time = 1500;
  dispatch();
  const outcome = await Promise.race([
    result,
    new Promise((resolve) => setImmediate(() => resolve("unsettled"))),
  ]);
  assert.notEqual(outcome, "unsettled");
  assert.equal(outcome.ok, false);
  assert.equal(h.writes.length, 0);
  h.api.stop();
});

test("without lights, reasoning stays a preview until pressed and handles unavailable tasks", async (t) => {
  let supported = false,
    preview,
    committed;
  const workdesk = {};
  const plus = installPlusV2({
    workdesk,
    lightCount: 0,
    travelPilot: {
      inspect: () => ({ frame: { sessions: [] } }),
      presentation: () => ({}),
      poll: async () => {},
    },
    store: {
      focusedThread: () => undefined,
      reasoningSnapshot: () => ({ current: committed ?? "medium" }),
      invalidate() {},
    },
    reasoning: {
      view: () => preview,
      preview() {
        if (!supported) throw Error("Open a supported task");
        preview = { level: "high" };
      },
      async commit() {
        committed = preview.level;
        preview = undefined;
      },
    },
    renderFeedback: async () => {},
    svgDataUrl: (x) => x,
    readAudio: async () => ({ volume: 50, muted: false }),
    logger: { info() {}, warn() {} },
  });
  t.after(() => plus.stop());
  const action = { id: "reasoning", isDial: () => true };
  const settings = { plusV2: true, plusPage: "tasks", column: 2 };
  const event = { action, payload: { settings, ticks: 1 } };
  await workdesk.draw(action, settings);
  await workdesk.onDialRotate(event);
  assert.equal(preview, undefined);
  supported = true;
  await workdesk.onDialRotate(event);
  assert.equal(plus.inspect().values[2], "Preview · high");
  assert.equal(committed, undefined);
  await workdesk.onDialUp(event);
  assert.equal(committed, "high");
  assert.equal(plus.inspect().values[2], "Reasoning · high");
});
