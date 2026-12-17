import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  appendFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { createRequestReader } from "../../src/custom/travel-requests.mjs";

const line = (payload) =>
  JSON.stringify({ type: "response_item", payload }) + "\n";
const question = (id = "question-a", title = "Choose a format") =>
  line({
    type: "function_call",
    name: "functions.request_user_input_async",
    call_id: id,
    arguments: JSON.stringify({ questions: [{ title }] }),
  });
const answer = (id = "question-a") =>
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
                id,
                0,
              ]),
              answer: "Short",
            },
          ]) +
          "</send_user_message_question_reply>",
      },
    ],
  });
const padding = line({
  type: "message",
  role: "assistant",
  content: [{ text: "x".repeat(32768) }],
});
function fixture(t, contents) {
  const dir = mkdtempSync(join(tmpdir(), "streamdex-request-reader-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "fictional.jsonl");
  writeFileSync(path, contents);
  return { path, task: { id: "fictional-task", rolloutPath: path } };
}
async function read(reader, task) {
  reader(task);
  await reader.idle();
  return reader(task);
}
function gateAfterChunk() {
  let count = 0,
    release,
    reached;
  const blocked = new Promise((resolve) => {
    reached = resolve;
  });
  return {
    blocked,
    release: () => release(),
    yieldWork: async () => {
      if (++count === 2) {
        reached();
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      await yieldToEventLoop();
    },
  };
}

test("cold replay yields to input callbacks and never publishes a question answered later in history", async (t) => {
  const { task } = fixture(t, question() + padding.repeat(512) + answer());
  const reader = createRequestReader();
  t.after(() => reader.clear());
  let callbacks = 0,
    done = false;
  const timer = setInterval(() => {
    if (!done) callbacks++;
  }, 1);
  t.after(() => clearInterval(timer));
  assert.equal(reader(task), undefined);
  assert.equal(callbacks, 0);
  await reader.idle();
  done = true;
  assert.ok(
    callbacks > 0,
    "the event loop must service input during history replay",
  );
  assert.equal(reader(task), undefined);
});

test("concurrent chat histories share a read budget and do not delay a later append", async (t) => {
  const first = fixture(t, question("first") + padding.repeat(9));
  const second = fixture(
    t,
    question("second") + padding.repeat(9) + answer("second"),
  );
  second.task.id = "second-task";
  const waits = [];
  let time = 0;
  const reader = createRequestReader({
    now: () => time,
    yieldWork: async (ms) => {
      waits.push(ms);
    },
  });
  assert.equal(reader(first.task), undefined);
  assert.equal(reader(second.task), undefined);
  await reader.idle();
  // Both two-chunk histories requested work at the same simulated instant.
  assert.deepEqual(waits, [0, 2, 4, 6]);
  assert.equal(reader(first.task).id, "first");
  assert.equal(reader(second.task), undefined);
  time += 1000;
  appendFileSync(first.path, answer("first"));
  assert.equal(await read(reader, first.task), undefined);
  assert.equal(waits.at(-1), 0);
});

test("cached questions clear during appended-answer replay and unrelated replies do not clear them", async (t) => {
  const { task, path } = fixture(t, question());
  const reader = createRequestReader();
  assert.equal((await read(reader, task)).id, "question-a");
  assert.equal(reader(task).kind, "question");
  appendFileSync(path, answer("unrelated"));
  assert.equal((await read(reader, task)).id, "question-a");
  appendFileSync(path, answer());
  assert.equal(
    reader(task),
    undefined,
    "an old question must not survive an unscanned append",
  );
  await reader.idle();
  assert.equal(reader(task), undefined);
});

test("partial UTF-8 lines survive appends; oversized lines do not hide the next valid request", async (t) => {
  const encoded = Buffer.from(question("unicode", "Choose café"));
  const split = encoded.indexOf(Buffer.from("é")) + 1;
  const { task, path } = fixture(t, encoded.subarray(0, split));
  const reader = createRequestReader();
  assert.equal(await read(reader, task), undefined);
  appendFileSync(path, encoded.subarray(split));
  assert.equal((await read(reader, task)).title, "Choose café");
  appendFileSync(
    path,
    "x".repeat(8 * 1024 * 1024 + 4) + "\n" + question("next"),
  );
  assert.equal((await read(reader, task)).id, "next");
});

test("replaced and truncated histories discard in-flight requests", async (t) => {
  for (const replace of [false, true]) {
    const { task, path } = fixture(t, question("old") + padding.repeat(32));
    const gate = gateAfterChunk(),
      reader = createRequestReader(gate);
    reader(task);
    await gate.blocked;
    if (replace) {
      writeFileSync(path + ".new", question("new"));
      renameSync(path + ".new", path);
    } else writeFileSync(path, question("new"));
    gate.release();
    await reader.idle();
    assert.equal(reader(task), undefined);
    await reader.idle();
    assert.equal(reader(task).id, "new");
  }
});

test("same-size rewrites reset a cached tracker", async (t) => {
  const { task, path } = fixture(t, question("old"));
  const reader = createRequestReader();
  assert.equal((await read(reader, task)).id, "old");
  const stamp = statSync(path).mtimeMs;
  writeFileSync(path, question("new"));
  utimesSync(path, new Date(stamp + 2000), new Date(stamp + 2000));
  assert.equal((await read(reader, task)).id, "new");
});

test("append during replay is not published until the appended reply is scanned", async (t) => {
  const { task, path } = fixture(t, question() + padding.repeat(32));
  const gate = gateAfterChunk(),
    reader = createRequestReader(gate);
  reader(task);
  await gate.blocked;
  appendFileSync(path, answer());
  gate.release();
  await reader.idle();
  assert.equal(reader(task), undefined);
  await reader.idle();
  assert.equal(reader(task), undefined);
});

test("clearing a reader cancels old scans and allows a fresh controller lifecycle", async (t) => {
  const { task, path } = fixture(t, question("old") + padding.repeat(32));
  const gate = gateAfterChunk(),
    reader = createRequestReader(gate);
  reader(task);
  await gate.blocked;
  reader.clear();
  writeFileSync(path, question("new"));
  gate.release();
  await reader.idle();
  assert.equal((await read(reader, task)).id, "new");
});

test("a missing history invalidates a cached question and can recover without restarting", async (t) => {
  const { task, path } = fixture(t, question());
  const reader = createRequestReader();
  assert.equal((await read(reader, task)).id, "question-a");
  rmSync(path);
  assert.equal(reader(task), undefined);
  writeFileSync(path, question("recovered"));
  assert.equal((await read(reader, task)).id, "recovered");
});

test("progress keeps a display hint for the exact question, never a request during replay", async (t) => {
  const { task, path } = fixture(t, question());
  let changes = 0;
  const reader = createRequestReader({ onChange: () => changes++ });
  assert.equal(reader(task), undefined);
  assert.equal(reader.checkingQuestion(task), false);
  await reader.idle();
  assert.equal(changes, 1);
  assert.equal(reader(task).kind, "question");
  for (const [event, expected] of [
    [padding, "question-a"],
    [question("second"), "second"],
    [answer("second") + answer(), undefined],
  ]) {
    appendFileSync(path, event);
    assert.equal(reader(task), undefined);
    assert.equal(reader.checkingQuestion(task), true);
    assert.equal(reader.checkingQuestion({ ...task, id: "another" }), false);
    assert.equal(
      reader.checkingQuestion({ ...task, rolloutPath: path + ".other" }),
      false,
    );
    await reader.idle();
    assert.equal(reader.checkingQuestion(task), false);
    assert.equal(reader(task)?.id, expected);
  }
  assert.equal(changes, 4);
  appendFileSync(path, padding);
  await read(reader, task);
  assert.equal(changes, 4);
});

test("continued writes cannot extend a three-second recheck or cause repaint loops", async (t) => {
  const { task, path } = fixture(t, question());
  let time = 0,
    changes = 0;
  const reader = createRequestReader({
    now: () => time,
    onChange: () => changes++,
  });
  await read(reader, task);
  appendFileSync(path, padding);
  for (time of [0, 1500, 2999, 3000, 4000]) {
    assert.equal(reader(task), undefined);
    assert.equal(reader.checkingQuestion(task), time < 3000);
    // Another write lands before the scheduled read can finish.
    appendFileSync(path, padding);
    await reader.idle();
    assert.equal(changes, 1);
  }
  assert.equal((await read(reader, task)).kind, "question");
  assert.equal(reader.checkingQuestion(task), false);
  assert.equal(changes, 2);
});

test("invalidated replay drops the hint immediately, and shutdown suppresses late updates", async (t) => {
  for (const mode of ["missing", "replace", "truncate", "rewrite", "clear"]) {
    const { task, path } = fixture(t, question());
    let changes = 0;
    const reader = createRequestReader({ onChange: () => changes++ });
    await read(reader, task);
    appendFileSync(path, padding);
    reader(task);
    assert.equal(reader.checkingQuestion(task), true);
    if (mode === "clear") reader.clear();
    if (mode === "missing") rmSync(path);
    if (mode === "replace") {
      writeFileSync(path + ".new", padding.repeat(2));
      renameSync(path + ".new", path);
    }
    if (mode === "truncate") writeFileSync(path, "");
    if (mode === "rewrite") {
      const { size, mtimeMs } = statSync(path);
      writeFileSync(path, " ".repeat(size));
      utimesSync(path, new Date(mtimeMs + 1000), new Date(mtimeMs + 1000));
    }
    assert.equal(reader.checkingQuestion(task), false, mode);
    await reader.idle();
    assert.equal(changes, mode === "clear" ? 1 : 2, mode);
    assert.equal(reader(task), undefined, mode);
    await reader.idle();
    assert.equal(
      reader(task)?.id,
      mode === "clear" ? "question-a" : undefined,
      mode,
    );
  }
});

test("a failed recheck clears the hint and alerts the display without retrying", async (t) => {
  const { task, path } = fixture(t, question());
  let fail = false,
    changes = 0;
  const reader = createRequestReader({
    yieldWork: async () => {
      if (fail) throw Error("fixture");
    },
    onChange: () => changes++,
  });
  await read(reader, task);
  fail = true;
  appendFileSync(path, padding);
  assert.equal(reader(task), undefined);
  assert.equal(reader.checkingQuestion(task), true);
  await reader.idle();
  assert.equal(reader.checkingQuestion(task), false);
  assert.equal(changes, 2);
  assert.equal(await read(reader, task), undefined);
  assert.equal(changes, 2);
});
