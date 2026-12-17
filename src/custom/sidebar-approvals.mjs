import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const interval = 2400;
const idleInterval = 7500;
const lifetime = 5000;
const hash = (title) => createHash("sha256").update(title).digest("hex");
const eligible = (task) =>
  task &&
  ["running", "thinking", "idle", "stale"].includes(task.status) &&
  typeof task.title === "string" &&
  task.title.length > 0 &&
  Buffer.byteLength(task.title) <= 512;

function probe(signal) {
  return new Promise((accept, reject) => {
    const path = fileURLToPath(new URL("./sidebar-approvals", import.meta.url));
    execFile(
      path,
      ["--read"],
      { signal, timeout: 950, killSignal: "SIGKILL", maxBuffer: 8192 },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          accept(JSON.parse(stdout));
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}

// The helper can only report a badge. Do not query titles on the key path,
// grant a decision token, or promote a slow tool call to an approval.
export function createSidebarObserver(
  home,
  { now = Date.now, onChange, read = probe, databasePath } = {},
) {
  if (
    read === probe &&
    (process.platform !== "darwin" ||
      !home ||
      resolve(home) !== join(homedir(), ".codex") ||
      !databasePath ||
      resolve(databasePath) !== join(homedir(), ".codex", "state_5.sqlite"))
  )
    return;
  let next = 0,
    idleUntil = 0,
    sampled = 0,
    flight,
    stopped = false;
  let selected = new Map(),
    pending = new Map();
  function differs(previous, rows) {
    return (
      previous.size !== rows.size ||
      [...rows].some(([id, name]) => previous.get(id) !== name)
    );
  }
  function replace(rows) {
    const changed = differs(pending, rows);
    pending = rows;
    if (changed && !stopped) onChange?.();
  }
  function pause() {
    flight?.abort();
    idleUntil = 0;
    next = Math.max(next, now() + 700);
  }
  return {
    update(tasks, allowRead = true) {
      if (stopped) return;
      const candidates = new Map();
      let idle = true;
      for (const task of tasks.slice(0, 9)) {
        if (!eligible(task)) continue;
        candidates.set(task.id, hash(task.title));
        if (task.status === "running" || task.status === "thinking")
          idle = false;
      }
      // A new candidate or active task cancels only the extra idle wait,
      // including while the previous scan is in flight.
      if (!idle || differs(selected, candidates)) idleUntil = 0;
      selected = candidates;
      const time = now();
      if (pending.size)
        replace(
          new Map(
            [...pending].filter(
              ([id, name]) =>
                selected.get(id) === name &&
                time >= sampled &&
                time - sampled < lifetime,
            ),
          ),
        );
      if (!selected.size) {
        flight?.abort();
        next = 0;
        return;
      }
      if (!allowRead || flight || (time < next && next - time <= 10000)) return;
      if (time < idleUntil && idleUntil - time <= idleInterval) return;
      next = time + interval;
      idleUntil = idle ? time + idleInterval : 0;
      const control = new AbortController();
      flight = control;
      void (async () => {
        try {
          const rows = await read(control.signal);
          if (stopped || control.signal.aborted) return;
          if (
            !Array.isArray(rows) ||
            rows.length > 24 ||
            now() < time ||
            now() - time >= lifetime
          )
            throw Error("invalid badge scan");
          const accepted = new Map();
          for (const row of rows) {
            if (typeof row?.nameHash !== "string" || typeof row.id !== "string")
              throw Error("invalid badge");
            if (
              candidates.get(row.id) === row.nameHash &&
              selected.get(row.id) === row.nameHash
            )
              accepted.set(row.id, row.nameHash);
          }
          if (accepted.size) idleUntil = 0;
          sampled = time;
          replace(accepted);
        } catch {
          if (!control.signal.aborted && !stopped) {
            idleUntil = 0;
            next = now() + 10000;
            replace(new Map());
          }
        } finally {
          flight = undefined;
        }
      })();
    },
    requestFor(task) {
      const age = now() - sampled;
      if (
        !stopped &&
        age >= 0 &&
        age < lifetime &&
        eligible(task) &&
        pending.has(task.id) &&
        pending.get(task.id) === hash(task.title)
      )
        return {
          id: "sidebar-approval",
          kind: "approval",
          title: "Permission required in Codex",
        };
    },
    pause,
    stop() {
      stopped = true;
      flight?.abort();
      pending.clear();
      selected.clear();
    },
  };
}
