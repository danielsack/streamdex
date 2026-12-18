import { constants, lstatSync } from "node:fs";
import { open, lstat as statAsync } from "node:fs/promises";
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

// A worker result belongs to one exact file revision. Avoid rounding
// inode numbers and reject non-regular files before starting a scan.
function revision(stat) {
  if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER))
    throw Error("Invalid history");
  const { dev, ino, mtimeNs, ctimeNs } = stat;
  return { dev, ino, mtimeNs, ctimeNs, size: Number(stat.size) };
}
export const historyRevision = (path) =>
  revision(lstatSync(path, { bigint: true }));
const sameFile = (a, b) => a.ino === b.ino && a.dev === b.dev;
export const sameVersion = (a, b) =>
  sameFile(a, b) &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;
export const grew = (a, b) => sameFile(a, b) && b.size > a.size;
const unchangedOrGrew = (a, b) => sameVersion(a, b) || grew(a, b);

/**
 * Synchronous cached view, with history replay in bounded asynchronous chunks.
 * A partial scan never supplies a request: an answer may be later in the file.
 * Only file metadata is checked on the button/poll path, never history contents.
 */
export function createRequestReader({
  onChange,
  readInterval = 2,
  now = () => performance.now(),
  yieldWork = (ms) => (ms ? sleep(ms) : yieldToEventLoop()),
} = {}) {
  const cache = new Map(),
    jobs = new Set(),
    CHUNK = 256 * 1024,
    MAX_LINE = 8 * 1024 * 1024;
  async function notify() {
    // A redraw failure must not discard the scan or reject the worker.
    try {
      await onChange?.();
    } catch {}
  }
  function discard(key) {
    const checking = cache.get(key)?.recheck;
    cache.delete(key);
    if (checking && onChange) queueMicrotask(notify);
  }

  // Share one 256 KiB read slot per interval across all cards. A pause in
  // polling cannot accumulate credit for a burst of reads on reconnect.
  let nextRead = 0;
  function waitForRead() {
    const time = now();
    const start = Math.max(time, nextRead);
    nextRead = start + readInterval;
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
      file = await open(
        entry.path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      // More progress may arrive while waiting for a read slot. Consume only
      // the scheduled prefix and let the next poll pick up the rest.
      if (
        !unchangedOrGrew(version, revision(await file.stat({ bigint: true })))
      ) {
        if (current()) discard(key);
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
      const latest = revision(await statAsync(entry.path, { bigint: true }));
      if (!current()) return;
      if (entry.recheck && !unchangedOrGrew(entry.recheck.version, latest)) {
        discard(key);
        return;
      }
      if (sameVersion(version, latest)) {
        entry.result =
          entry.bytes || entry.skip ? undefined : entry.tracker.read();
        entry.version = version;
        const changed = !!entry.recheck || entry.result?.kind === "question";
        entry.recheck = undefined;
        return changed;
      } else if (!grew(version, latest)) {
        // A replacement/rewrite cannot reuse the incremental tracker.
        discard(key);
      } else if (entry.recheck) entry.recheck.version = latest;
      // Appended bytes are picked up on the next poll. Until then, do not
      // publish an older request that may already have a matching reply.
    } catch {
      if (current()) discard(key);
    } finally {
      await file?.close().catch(() => {});
    }
  }

  function requestFor(task) {
    if (!task?.rolloutPath) return undefined;
    const key = task.id ?? task.rolloutPath;
    try {
      const version = historyRevision(task.rolloutPath);
      let entry = cache.get(key);
      if (
        !entry ||
        entry.id !== task.id ||
        entry.path !== task.rolloutPath ||
        !unchangedOrGrew(entry.target, version)
      ) {
        discard(key);
        entry = {
          id: task.id,
          path: task.rolloutPath,
          target: version,
          offset: 0,
          parts: [],
          bytes: 0,
          skip: false,
          tracker: createRequestTracker(),
        };
      }
      entry.target = version;
      cache.delete(key);
      cache.set(key, entry);
      while (cache.size > 32) cache.delete(cache.keys().next().value);
      if (entry.version && sameVersion(entry.version, version))
        return entry.result;
      // Keep only a display hint while checking progress on a known question.
      // Subsequent appends cannot restart the deadline or expose old controls.
      if (entry.recheck) entry.recheck.version = version;
      else if (
        task.id &&
        entry.result?.kind === "question" &&
        grew(entry.version, version)
      )
        entry.recheck = { since: now(), version };
      entry.result = undefined;
      entry.version = undefined;
      if (!entry.job) {
        const job = scan(key, entry, version);
        entry.job = job;
        jobs.add(job);
        void job.then((changed) => {
          entry.job = undefined;
          jobs.delete(job);
          if (changed && cache.get(key) === entry && entry.version === version)
            void notify();
        });
      }
      return undefined;
    } catch {
      discard(key);
      return undefined;
    }
  }

  requestFor.checkingQuestion = (task) => {
    const entry = task?.id && cache.get(task.id);
    if (!entry?.recheck || entry.path !== task.rolloutPath) return false;
    const age = now() - entry.recheck.since;
    if (age < 0 || age >= 3000) return false;
    try {
      if (unchangedOrGrew(entry.recheck.version, historyRevision(entry.path)))
        return true;
    } catch {}
    discard(task.id);
    return false;
  };
  // The worker waits for this card only. Other, larger histories must
  // not delay a smaller card. A superseded or paused job returns no result.
  requestFor.snapshot = async (task) => {
    requestFor(task);
    const key = task.id ?? task.rolloutPath;
    const entry = cache.get(key);
    if (!entry) return;
    await entry.job;
    if (cache.get(key) === entry && entry.version)
      return { version: entry.version, result: entry.result };
  };
  requestFor.pause = () => {
    // Replacing an in-flight entry revokes its scan before another chunk
    // can be consumed. Retain the completed prefix and close the old handle.
    for (const [key, entry] of cache)
      if (entry.job)
        cache.set(key, { ...entry, job: undefined, recheck: undefined });
    nextRead = 0;
  };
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
