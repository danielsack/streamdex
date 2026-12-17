import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate as flush } from "node:timers/promises";
import { createLiveInputObserver } from "../../src/custom/codex-live-input.mjs";

const id = "11111111-1111-4111-8111-111111111111",
  other = "22222222-2222-4222-8222-222222222222";
const task = { id, title: "Review draft", status: "running" };
const row = {
  id,
  nameHash: createHash("sha256").update(task.title).digest("hex"),
};
function harness(t, read) {
  let time = 20000,
    changes = 0,
    calls = 0;
  const observer = createLiveInputObserver("/fixture", {
    secure: () => false,
    now: () => time,
    readBadges: async (signal) => {
      calls++;
      return read(signal);
    },
    onChange: () => changes++,
  });
  t.after(() => observer.stop());
  return {
    observer,
    advance: (n) => (time += n),
    changes: () => changes,
    calls: () => calls,
    async refresh(tasks = [task], allow = true) {
      observer.update(
        tasks.map((x) => x.id),
        tasks,
        allow,
      );
      await flush();
      return observer.requestFor(task);
    },
  };
}

test("disconnected IPC uses an explicit badge and clears it when dismissed", async (t) => {
  let rows = [];
  const h = harness(t, () => rows);
  assert.equal(await h.refresh(), undefined);
  rows = [row];
  h.advance(3000);
  assert.deepEqual(await h.refresh(), {
    kind: "approval",
    id: "sidebar-approval",
    title: "Permission required in Codex",
  });
  assert.equal(h.changes(), 1);
  h.advance(3000);
  await h.refresh();
  assert.equal(h.changes(), 1);
  rows = [];
  h.advance(3000);
  assert.equal(await h.refresh(), undefined);
  assert.equal(h.changes(), 2);
});
test("same name on another chat, renamed target, completion, and hidden cards cannot inherit INPUT", async (t) => {
  const h = harness(t, () => [row]);
  assert.equal(await h.refresh([{ ...task, id: other }]), undefined);
  assert.equal(h.observer.requestFor({ ...task, id: other }), undefined);
  h.advance(3000);
  assert.equal(await h.refresh([{ ...task, title: "Draft" }]), undefined);
  h.advance(3000);
  assert.equal((await h.refresh()).kind, "approval");
  for (const status of ["read", "unread", "error"])
    assert.equal(h.observer.requestFor({ ...task, status }), undefined);
  assert.equal(h.observer.requestFor({ ...task, title: "Renamed" }), undefined);
  assert.equal(await h.refresh([]), undefined);
  const old = h.calls();
  await h.refresh([{ ...task, status: "read" }]);
  assert.equal(h.calls(), old);
});
test("skips local redraws, allows one scan, aborts on navigation, and ignores late replies", async (t) => {
  let done, signal;
  const h = harness(t, (s) => {
    signal = s;
    return new Promise((r) => (done = r));
  });
  await h.refresh([task], false);
  assert.equal(h.calls(), 0);
  await h.refresh();
  h.advance(3000);
  await h.refresh();
  assert.equal(h.calls(), 1);
  h.observer.pause();
  assert(signal.aborted);
  done([row]);
  await flush();
  assert.equal(h.observer.requestFor(task), undefined);
  await h.refresh();
  assert.equal(h.calls(), 1);
  h.advance(3000);
  await h.refresh();
  await h.refresh([]);
  assert(signal.aborted);
  done([row]);
  await flush();
  assert.equal(h.changes(), 0);
});
test("expiry, invalid scans, and failures fail closed and back off", async (t) => {
  let mode = "valid";
  const h = harness(t, () => {
    if (mode === "error") throw Error("timeout");
    return mode === "valid" ? [row] : [row, {}];
  });
  assert.equal((await h.refresh()).kind, "approval");
  h.advance(5200);
  assert.equal(h.observer.requestFor(task), undefined);
  mode = "bad";
  assert.equal(await h.refresh(), undefined);
  h.advance(3000);
  await h.refresh();
  assert.equal(h.calls(), 2);
  h.advance(7100);
  mode = "valid";
  assert.equal((await h.refresh()).kind, "approval");
  mode = "error";
  h.advance(3000);
  assert.equal(await h.refresh(), undefined);
  h.observer.stop();
  h.advance(20000);
  await h.refresh();
  assert.equal(h.calls(), 4);
});

test("empty idle scans slow down, but visible approvals stay fresh and clear promptly", async (t) => {
  let rows = [];
  const h = harness(t, () => rows);
  const idle = [{ ...task, status: "idle" }];
  await h.refresh(idle);
  h.advance(6000);
  await h.refresh(idle);
  assert.equal(h.calls(), 1);
  rows = [row];
  h.advance(1500);
  assert.equal((await h.refresh(idle)).kind, "approval");
  h.advance(3000);
  await h.refresh(idle);
  h.advance(3000);
  assert.equal(h.observer.requestFor(task).kind, "approval");
  rows = [];
  assert.equal(await h.refresh(idle), undefined);
});

test("a new target or activity wakes idle scans without bypassing the normal interval", async (t) => {
  const h = harness(t, () => []);
  const stale = { ...task, status: "stale" };
  await h.refresh([stale]);
  h.advance(1000);
  await h.refresh([{ ...stale, id: other }]);
  assert.equal(h.calls(), 1);
  h.advance(1500);
  await h.refresh([{ ...stale, id: other }]);
  assert.equal(h.calls(), 2);
  h.advance(2500);
  await h.refresh([{ ...stale, id: other, status: "thinking" }]);
  assert.equal(h.calls(), 3);
});
