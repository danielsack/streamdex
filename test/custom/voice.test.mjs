import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import {
  createVoiceController,
  installTravelVoice,
  voiceSvg,
} from "../../src/custom/travel-voice.mjs";

test("Voice toggles are independent and reject stale, changed or unverified sessions", async () => {
  let now = 1000,
    state = {
      ok: true,
      active: true,
      targetId: "voice-a",
      observedAt: 1000,
      controls: [
        { kind: "mic", on: true, enabled: true, token: "m1" },
        { kind: "sound", on: true, enabled: true, token: "s1" },
      ],
    },
    calls = 0;
  const c = createVoiceController({
    now: () => now,
    call: async (command, p) => {
      if (command === "read")
        return structuredClone({ ...state, observedAt: now });
      calls++;
      state.controls.find((x) => x.kind === p.kind).on = !p.on;
      state.observedAt = now;
      return { ok: true, state: structuredClone(state) };
    },
  });
  await c.poll();
  assert.equal((await c.perform(c.capture("mic"))).ok, true);
  assert.equal(c.view().controls[0].on, false);
  assert.equal(c.view().controls[1].on, true);
  const old = c.capture("sound");
  now = 9000;
  assert.equal((await c.perform(old)).ok, false);
  assert.equal(calls, 1);
  await c.poll();
  const changed = c.capture("sound");
  state.targetId = "voice-b";
  await c.poll();
  assert.equal((await c.perform(changed)).ok, false);
  state = { ok: false, active: false, controls: [] };
  await c.poll();
  assert.equal(c.view().active, true);
  assert.equal(c.capture("mic"), undefined);
});
test("inactive Voice restores Quick chat and New task; enabled and muted colors are consistent", () => {
  assert.match(voiceSvg("mic", { ok: true, active: false }), /Quick chat/);
  assert.match(voiceSvg("sound", { ok: true, active: false }), /New task/);
  assert.match(
    voiceSvg("mic", {
      ok: true,
      active: true,
      controls: [{ kind: "mic", on: false, enabled: true }],
    }),
    /#F47F8C/,
  );
  assert.match(
    voiceSvg("sound", {
      ok: true,
      active: true,
      controls: [{ kind: "sound", on: true, enabled: true }],
    }),
    /#69E4A6/,
  );
});

test("Voice shares an idle timer but refreshes on toggles, active sessions and direct actions", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 10000,
    active = false,
    reads = 0;
  const launched = [];
  const voice = installTravelVoice({
    workdesk: {},
    now: () => now,
    runWorkdeskGlobal: async (command) => launched.push(command),
    call: async (command) => {
      assert.equal(command, "read");
      reads++;
      return { ok: true, active, observedAt: now, controls: [] };
    },
  });
  t.after(() => voice.stop());
  async function tick() {
    now += 1500;
    t.mock.timers.tick(1500);
    await flush();
  }

  voice.attach("strip", () => {});
  await flush();
  await tick();
  await tick();
  assert.equal(reads, 1);
  await tick();
  assert.equal(reads, 2);

  voice.afterToggle();
  await flush();
  assert.equal(reads, 3);
  active = true;
  await tick();
  assert.equal(voice.inspect().state.active, true);
  await tick();
  await tick();
  assert.equal(reads, 6);

  active = false;
  await voice.poll();
  const start = voice.captureAction("sound");
  // A new session between press and release must cancel the default action.
  active = true;
  assert.equal((await voice.performAction(start)).reason, "mode-changed");
  assert.deepEqual(launched, []);
  voice.detach("strip");
  const count = reads;
  await tick();
  assert.equal(reads, count);
});
