import test from "node:test";
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";
import { createLiveInputObserver } from "../../src/custom/codex-live-input.mjs";

const task = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Edit sample chapter",
  status: "running",
};

function frame(message) {
  const bytes = Buffer.from(JSON.stringify(message));
  const size = Buffer.alloc(4);
  size.writeUInt32LE(bytes.length);
  return Buffer.concat([size, bytes]);
}

function update(change) {
  return frame({
    type: "broadcast",
    method: "thread-stream-state-changed",
    version: 11,
    sourceClientId: "writer",
    params: { hostId: "local", conversationId: task.id, change },
  });
}

function snapshot(size = 0) {
  return update({
    type: "snapshot",
    revision: 1,
    conversationState: {
      id: task.id,
      hostId: "local",
      turns: [{ text: "x".repeat(size) }],
      requests: [{ id: "sample", method: "item/fileChange/requestApproval" }],
    },
  });
}

async function until(check) {
  const deadline = performance.now() + 3000;
  while (!check()) {
    assert.ok(performance.now() < deadline, "timed out waiting for fixture");
    await turn();
  }
}

function harness(t, readBadges) {
  let time = 100000;
  const sockets = [];
  const observer = createLiveInputObserver("/fixture", {
    now: () => time,
    secure: () => true,
    readBadges,
    connect() {
      const messages = [];
      const socket = new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          messages.push(JSON.parse(chunk.subarray(4)));
          done();
        },
      });
      socket.messages = messages;
      sockets.push(socket);
      return socket;
    },
  });
  t.after(() => observer.stop());
  const watch = () => observer.update([task.id], [task]);
  async function start() {
    watch();
    const socket = sockets.at(-1);
    socket.emit("connect");
    socket.push(
      frame({
        type: "response",
        requestId: "streamdex-initialize",
        resultType: "success",
        result: { clientId: "reader" },
      }),
    );
    const discovery = () =>
      socket.messages.find((m) => m.method === "thread-owner-discovery");
    await until(discovery);
    socket.push(
      frame({
        type: "response",
        requestId: discovery().requestId,
        resultType: "success",
        handledByClientId: "writer",
      }),
    );
    await until(() => socket.messages.some((m) => m.params?.following));
    return socket;
  }
  return {
    observer,
    watch,
    start,
    sockets,
    advance: (ms) => (time += ms),
    status: () => observer.requestFor(task)?.kind,
  };
}

test("a large snapshot yields to other callbacks and the next revision clears INPUT", async (t) => {
  const h = harness(t);
  const socket = await h.start();
  const bytes = snapshot(192 * 1024);
  socket.push(bytes);
  await until(() => socket.readableLength < bytes.length);
  assert.ok(socket.readableLength >= bytes.length - 64 * 1024);
  assert.equal(h.status(), undefined);
  await until(() => h.status() === "approval");
  socket.push(
    update({
      type: "patches",
      baseRevision: 1,
      revision: 2,
      patches: [{ op: "replace", path: ["requests"], value: [] }],
    }),
  );
  await until(() => !h.status());
  assert.equal(socket.destroyed, false);
});

test("detach discards a partial frame and a new connection starts immediately", async (t) => {
  const h = harness(t);
  const socket = await h.start();
  const bytes = snapshot(150 * 1024);
  socket.push(bytes);
  await until(() => socket.readableLength < bytes.length);
  assert.ok(socket.readableLength > 0);
  h.observer.update([]);
  assert.ok(socket.destroyed);
  const next = await h.start();
  assert.notEqual(next, socket);
  assert.equal(h.status(), undefined);
  next.push(snapshot());
  await until(() => h.status() === "approval");
});

test("overflow clears stale input and transport failures retain reconnect backoff", async (t) => {
  const h = harness(t);
  const socket = await h.start();
  socket.push(snapshot());
  await until(() => h.status() === "approval");
  socket.push(snapshot(300 * 1024));
  await until(() => socket.destroyed);
  assert.equal(h.status(), undefined);
  h.watch();
  assert.equal(h.sockets.length, 1);
  h.advance(10000);
  const next = await h.start();
  next.push(snapshot());
  await until(() => h.status() === "approval");
  next.push(null);
  await until(() => !h.status());
});

test("a socket error aborts an outstanding sidebar check before it can restore a badge", async (t) => {
  let signal;
  const h = harness(t, (s) => {
    signal = s;
    return new Promise((resolve) =>
      s.addEventListener("abort", () => resolve([])),
    );
  });
  const socket = await h.start();
  assert.equal(signal.aborted, false);
  socket.destroy(new Error("fixture"));
  await until(() => signal.aborted);
  assert.equal(h.status(), undefined);
});
