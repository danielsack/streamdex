import { statSync } from "node:fs";
import { open, stat as statAsync } from "node:fs/promises";
import {
  setImmediate as yieldToEventLoop,
  setTimeout as sleep,
} from "node:timers/promises";
const decode = (value) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};
const nameOf = (value) =>
  String(value ?? "")
    .split(".")
    .pop();
const outputTypes = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "mcp_tool_call_output",
]);
const callTypes = new Set([
  "function_call",
  "custom_tool_call",
  "mcp_tool_call",
]);

export function createRequestTracker() {
  const requests = new Map();
  let plan,
    completed = false;
  function clearBlocking() {
    for (const [id, r] of requests) if (!r.async) requests.delete(id);
    plan = undefined;
  }
  function read() {
    const r = [...requests.values()].at(-1);
    return r
      ? {
          id: r.id,
          kind: r.kind,
          title: [...r.questions.values()][0] ?? "Input requested",
        }
      : plan;
  }
  function reply(message) {
    // Only consume actual structured user replies, not quoted history or tool text.
    const match = String(message ?? "").match(
      /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/,
    );
    if (!match) return false;
    const answers = decode(match[1]);
    if (!Array.isArray(answers)) return true;
    for (const answer of answers) {
      const identity = decode(answer.questionItemId);
      if (
        !Array.isArray(identity) ||
        nameOf(identity[0]) !== "request_user_input_async"
      )
        continue;
      const request = requests.get(identity[1]);
      if (!request?.async) continue;
      request.questions.delete(Number(identity[2]));
      if (!request.questions.size) requests.delete(request.id);
    }
    return true;
  }
  function consume(event) {
    const p = event.payload ?? {},
      type = p.type ?? "",
      name = nameOf(p.name);
    if (
      event.type === "response_item" &&
      type === "message" &&
      p.role === "user"
    ) {
      const content = (p.content ?? [])
        .filter((c) => ["input_text", "text"].includes(c.type))
        .map((c) => c.text ?? "")
        .join("\n");
      if (!reply(content)) clearBlocking();
      return;
    }
    if (event.type === "event_msg") {
      if (type === "user_message") {
        if (!reply(p.message)) clearBlocking();
        return;
      }
      if (["task_aborted", "turn_aborted", "task_error"].includes(type)) {
        requests.clear();
        plan = undefined;
        return;
      }
      if (type === "task_started") {
        // A new turn after completion supersedes optional questions from old work.
        // Mid-turn continuation/compaction does not retire the active question.
        if (completed) requests.clear();
        completed = false;
        clearBlocking();
        return;
      }
      if (["task_complete", "turn_complete"].includes(type)) {
        // Keep the indicator through completion until a reply or a new turn.
        completed = true;
        for (const [id, r] of requests) if (!r.async) requests.delete(id);
        return;
      }
    }
    if (event.type === "response_item" && outputTypes.has(type)) {
      const r = requests.get(p.call_id);
      if (!r) return;
      const result = decode(p.output);
      const answered =
        result?.answers && Object.keys(result.answers).length > 0;
      const failed =
        p.isError === true ||
        result?.isError === true ||
        result?.accepted === false ||
        result?.error != null;
      // {accepted:true} acknowledges display of an async question, not an answer.
      if (!r.async || answered || failed) requests.delete(r.id);
      return;
    }
    const questionCall =
      event.type === "response_item" &&
      callTypes.has(type) &&
      ["request_user_input", "request_user_input_async"].includes(name);
    const inputEvent =
      event.type === "event_msg" &&
      /approval_request|request_user_input|user_input_request/.test(type);
    if (questionCall || inputEvent) {
      const args = decode(p.arguments ?? p.input) ?? p,
        questions =
          Array.isArray(args.questions) && args.questions.length
            ? args.questions
            : [{ title: args.title ?? "Input requested" }];
      const id = p.call_id ?? p.id ?? event.timestamp;
      requests.set(id, {
        id,
        async: name === "request_user_input_async",
        kind: /approval/.test(type) ? "approval" : "question",
        questions: new Map(
          questions.map((q, i) => [
            i,
            q.question ?? q.title ?? "Input requested",
          ]),
        ),
      });
      return;
    }
    if (
      event.type === "response_item" &&
      type === "message" &&
      p.role === "assistant" &&
      p.phase === "final_answer" &&
      p.content?.some((c) => /^\s*<proposed_plan>/.test(c.text ?? ""))
    )
      plan = { id: event.timestamp, kind: "plan", title: "Plan ready" };
  }
  return { consume, read };
}
export function pendingRequest(events) {
  const tracker = createRequestTracker();
  for (const e of events) tracker.consume(e);
  return tracker.read();
}

/**
 * Synchronous cached view, with history replay in bounded asynchronous chunks.
 * A partial scan never supplies a request: an answer may be later in the file.
 * Only file metadata is checked on the button/poll path, never history contents.
 */
export function createRequestReader({
  now = () => performance.now(),
  yieldWork = (ms) => (ms ? sleep(ms) : yieldToEventLoop()),
} = {}) {
  const cache = new Map(),
    jobs = new Set(),
    CHUNK = 256 * 1024,
    MAX_LINE = 8 * 1024 * 1024;
  const sameFile = (a, b) => a.ino === b.ino && a.dev === b.dev;
  const sameVersion = (a, b) =>
    sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs;

  // Share one 256 KiB read slot every 2 ms across all cards. A pause in
  // polling cannot accumulate credit for a burst of reads on reconnect.
  let nextRead = 0;
  function waitForRead() {
    const time = now();
    const start = Math.max(time, nextRead);
    nextRead = start + 2;
    return yieldWork(Math.ceil(start - time));
  }

  function consume(entry, chunk) {
    let start = 0;
    do {
      const end = chunk.indexOf(10, start),
        part = chunk.subarray(start, end === -1 ? chunk.length : end);
      if (!entry.skip) {
        entry.bytes += part.length;
        if (entry.bytes > MAX_LINE) {
          entry.parts = [];
          entry.bytes = 0;
          entry.skip = true;
        } else if (part.length) {
          // Copy only the partial line, not a growing concatenated tail.
          entry.parts.push(Buffer.from(part));
        }
      }
      if (end === -1) break;
      if (!entry.skip && entry.bytes) {
        try {
          entry.tracker.consume(
            JSON.parse(
              Buffer.concat(entry.parts, entry.bytes).toString("utf8"),
            ),
          );
        } catch {}
      }
      entry.parts = [];
      entry.bytes = 0;
      entry.skip = false;
      start = end + 1;
    } while (start < chunk.length);
  }

  async function scan(key, entry, version) {
    let file;
    const current = () => cache.get(key) === entry;
    try {
      // Never perform cold replay in the call that handles a button/poll.
      await waitForRead();
      if (!current()) return;
      file = await open(entry.path, "r");
      if (!sameVersion(version, await file.stat())) {
        if (current()) cache.delete(key);
        return;
      }
      const chunk = Buffer.alloc(CHUNK);
      while (entry.offset < version.size) {
        if (!current()) return;
        const { bytesRead } = await file.read(
          chunk,
          0,
          Math.min(CHUNK, version.size - entry.offset),
          entry.offset,
        );
        if (!bytesRead) throw new Error("History changed during read");
        if (!current()) return;
        consume(entry, chunk.subarray(0, bytesRead));
        entry.offset += bytesRead;
        // Leave room for key presses and the Stream Deck connection even
        // when all histories are in the filesystem cache.
        if (entry.offset < version.size) await waitForRead();
      }
      entry.mtimeMs = version.mtimeMs;
      const latest = await statAsync(entry.path);
      if (!current()) return;
      if (sameVersion(version, latest)) {
        entry.result = entry.tracker.read();
        entry.version = version;
      } else if (!sameFile(version, latest) || latest.size <= version.size) {
        // A replacement/rewrite cannot reuse the incremental tracker.
        cache.delete(key);
      }
      // Appended bytes are picked up on the next poll. Until then, do not
      // publish an older request that may already have a matching reply.
    } catch {
      if (current()) cache.delete(key);
    } finally {
      await file?.close().catch(() => {});
    }
  }

  function requestFor(task) {
    if (!task?.rolloutPath) return undefined;
    const key = task.id ?? task.rolloutPath;
    try {
      const version = statSync(task.rolloutPath);
      let entry = cache.get(key);
      if (
        !entry ||
        entry.path !== task.rolloutPath ||
        !sameFile(entry, version) ||
        version.size < entry.offset ||
        (!entry.job &&
          version.size === entry.offset &&
          version.mtimeMs !== entry.mtimeMs)
      ) {
        entry = {
          path: task.rolloutPath,
          ino: version.ino,
          dev: version.dev,
          offset: 0,
          parts: [],
          bytes: 0,
          skip: false,
          tracker: createRequestTracker(),
        };
      }
      cache.delete(key);
      cache.set(key, entry);
      while (cache.size > 32) cache.delete(cache.keys().next().value);
      if (entry.version && sameVersion(entry.version, version))
        return entry.result;
      entry.result = undefined;
      entry.version = undefined;
      if (!entry.job) {
        const job = scan(key, entry, version);
        entry.job = job;
        jobs.add(job);
        void job.finally(() => {
          entry.job = undefined;
          jobs.delete(job);
        });
      }
      return undefined;
    } catch {
      cache.delete(key);
      return undefined;
    }
  }
  // Cancels obsolete scans on controller shutdown without waiting on disk.
  requestFor.clear = () => {
    cache.clear();
    nextRead = 0;
  };
  // A deterministic drain for fixture tests and private performance diagnostics.
  requestFor.idle = async () => {
    while (jobs.size) await Promise.all([...jobs]);
  };
  return requestFor;
}
