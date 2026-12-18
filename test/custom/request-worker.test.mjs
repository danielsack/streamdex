import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createBackgroundReader } from "../../src/custom/background-reader.mjs";
import {
  createRequestReader,
  historyRevision,
} from "../../src/custom/travel-requests.mjs";

const question = (title) =>
  JSON.stringify({
    type: "event_msg",
    payload: { type: "request_user_input", title, id: "choice" },
  }) + "\n";
const answer =
  JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }) +
  "\n";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "streamdex-worker-"));
  const task = { id: "test-card", rolloutPath: join(dir, "test.jsonl") };
  writeFileSync(task.rolloutPath, question("Choose a color"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return task;
}

test("worker revalidates the file after a pause and hides a partial answer", async (t) => {
  const task = fixture(t);
  const read = createBackgroundReader();
  t.after(() => read.clear());
  assert.equal(read(task), undefined);
  read.setScope("blue");
  await t.waitFor(() => assert.equal(read(task)?.title, "Choose a color"));
  read.setScope(undefined);
  appendFileSync(task.rolloutPath, answer.slice(0, -2));
  assert.equal(read(task), undefined);
  read.setScope("blue");
  assert.equal(read(task), undefined);
  appendFileSync(
    task.rolloutPath,
    answer.slice(-2) + question("x".repeat(9000)),
  );
  await t.waitFor(() => assert.equal(read(task)?.title.length, 256));
  const other = task.rolloutPath + ".new";
  writeFileSync(other, question("Replacement"));
  renameSync(other, task.rolloutPath);
  assert.equal(read(task), undefined);
  await t.waitFor(() => assert.equal(read(task)?.title, "Replacement"));
  renameSync(task.rolloutPath, other);
  symlinkSync(other, task.rolloutPath);
  assert.equal(read(task), undefined);
});

test("pause retains completed chunks and cancels publication of an in-flight replay", async (t) => {
  const task = fixture(t);
  appendFileSync(task.rolloutPath, " ".repeat(512 * 1024) + "\n" + answer);
  let slots = 0,
    release;
  const read = createRequestReader({
    yieldWork: async () => {
      slots++;
      if (slots === 2)
        await new Promise((resolve) => {
          release = resolve;
        });
    },
  });
  t.after(() => read.clear());
  const old = read.snapshot(task);
  await t.waitFor(() => assert.ok(release));
  read.pause();
  release();
  assert.equal(await old, undefined);
  const finished = await read.snapshot(task);
  assert.ok(finished);
  assert.equal(finished.result, undefined);
  assert.equal(
    slots,
    4,
    "only the two unread chunks were scheduled after pause",
  );
  read.pause();
  assert.deepEqual(await read.snapshot(task), finished);
  assert.equal(slots, 4, "no rescan for an unchanged file");
});

test("worker replies cannot cross a scope change and appends share a single pending lookup", (t) => {
  const task = fixture(t);
  const threads = [];
  function startWorker() {
    const th = new EventEmitter();
    th.sent = [];
    th.unref = () => {};
    th.terminate = async () => {
      th.terminated = true;
    };
    th.postMessage = (message) => th.sent.push(message);
    threads.push(th);
    return th;
  }
  const read = createBackgroundReader({ startWorker });
  t.after(() => read.clear());
  read.setScope("one");
  read(task);
  const first = threads[0];
  const respond = (thread, n, title) =>
    thread.emit("message", {
      ...thread.sent[n],
      snapshot: {
        version: historyRevision(task.rolloutPath),
        result: { title, kind: "question" },
      },
    });
  for (let n = 0; n < 6; n++) {
    appendFileSync(task.rolloutPath, answer);
    assert.equal(read(task), undefined);
  }
  assert.equal(first.sent.length, 1);
  respond(first, 0, "obsolete");
  assert.equal(first.sent.length, 2);
  assert.equal(read(task), undefined);
  read.setScope(undefined);
  read.setScope("one");
  read(task);
  assert.equal(threads.length, 1);
  respond(first, 1, "stale reply");
  assert.equal(read(task), undefined);
  read.setScope("two");
  assert.ok(first.terminated);
  read(task);
  respond(first, 3, "wrong account");
  assert.equal(read(task), undefined);
  respond(threads[1], 0, "verified");
  assert.equal(read(task).title, "verified");
});
