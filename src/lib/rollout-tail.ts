import { constants, lstatSync, type BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { parseRolloutEvents, type RolloutEvent } from "./rollout-status.js";

const MAX_BYTES = 512 * 1024;
// Twelve recent tasks, the focused task and room for a changing task list.
const MAX_FILES = 16;

export interface TailView {
  tail: string;
  events: RolloutEvent[];
  loading?: boolean;
  wasRunning?: boolean;
  runningHintUntil?: number;
}

interface Entry {
  path: string;
  revision: BigIntStats;
  file?: FileHandle;
  pending?: boolean;
  result?: TailView;
  runningHintUntil?: number;
}

function regular(file: BigIntStats) {
  return file.isFile() && file.size <= BigInt(Number.MAX_SAFE_INTEGER);
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameVersion(a: BigIntStats, b: BigIntStats) {
  return (
    sameFile(a, b) &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function observe(path: string) {
  try {
    const file = lstatSync(path, { bigint: true });
    if (regular(file)) return file;
  } catch {
    // A missing file may become available on a later poll.
  }
}

// Opening even a small part of a large file can take seconds. Never wait for
// that work on the SDK thread. Retain the handle across appends, but verify
// both the path and the descriptor before publishing a result.
export class RolloutTails {
  readonly #entries = new Map<string, Entry>();
  readonly #queue = new Set<Entry>();
  #active = 0;

  constructor(
    private readonly onChange: () => void,
    private readonly parse = parseRolloutEvents,
    private readonly openFile = open,
  ) {}

  read(path: string): TailView {
    const revision = observe(path);
    if (!revision) {
      this.#forget(path);
      return { tail: "", events: [], loading: true };
    }
    let entry = this.#entries.get(path);
    if (entry && !sameFile(entry.revision, revision)) {
      this.#forget(path);
      entry = undefined;
    }
    if (!entry) {
      const oldest = this.#entries.keys().next().value;
      if (this.#entries.size >= MAX_FILES && oldest !== undefined)
        this.#forget(oldest);
      entry = { path, revision };
      this.#entries.set(path, entry);
    }
    if (entry.result && sameVersion(entry.revision, revision))
      return entry.result;

    // An append can briefly keep the RUN animation. Discard old approvals,
    // completion and context as soon as the revision changes.
    if (revision.size > entry.revision.size) {
      if (entry.result?.wasRunning) entry.runningHintUntil = Date.now() + 2500;
    } else if (!sameVersion(entry.revision, revision))
      delete entry.runningHintUntil;
    delete entry.result;
    entry.revision = revision;
    if (!entry.pending) {
      this.#queue.add(entry);
      this.#drain();
    }
    return {
      tail: "",
      events: [],
      loading: true,
      ...(entry.runningHintUntil && entry.runningHintUntil > Date.now()
        ? { runningHintUntil: entry.runningHintUntil }
        : {}),
    };
  }

  retain(paths: Set<string>) {
    for (const path of this.#entries.keys())
      if (!paths.has(path)) this.#forget(path);
  }

  clear() {
    for (const path of this.#entries.keys()) this.#forget(path);
  }

  #current(entry: Entry) {
    return this.#entries.get(entry.path) === entry;
  }

  #release(entry: Entry) {
    void entry.file?.close().catch(() => {});
    delete entry.file;
  }

  #forget(path: string) {
    const entry = this.#entries.get(path);
    if (!entry) return;
    this.#entries.delete(path);
    this.#queue.delete(entry);
    if (!entry.pending) this.#release(entry);
  }

  #drain() {
    // Count cancelled jobs until their outstanding I/O actually finishes.
    while (this.#active < 2) {
      const entry = this.#queue.values().next().value;
      if (!entry) return;
      this.#queue.delete(entry);
      entry.pending = true;
      this.#active++;
      void this.#load(entry)
        .catch(() => {
          if (this.#current(entry)) this.#forget(entry.path);
        })
        .finally(() => {
          if (!this.#current(entry)) this.#release(entry);
          entry.pending = false;
          this.#active--;
          this.#drain();
        });
    }
  }

  async #load(entry: Entry) {
    const { path } = entry;
    entry.file ??= await this.openFile(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    if (!this.#current(entry)) return;
    const before = await entry.file.stat({ bigint: true });
    if (!this.#current(entry)) return;
    if (!regular(before) || !sameFile(before, entry.revision))
      return this.#forget(path);
    const size = Number(before.size);
    const start = Math.max(0, size - MAX_BYTES);
    const buffer = Buffer.alloc(size - start);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await entry.file.read(
        buffer,
        offset,
        buffer.length - offset,
        start + offset,
      );
      if (!this.#current(entry)) return;
      if (!bytesRead) return this.#forget(path);
      offset += bytesRead;
    }
    const after = await entry.file.stat({ bigint: true });
    if (!this.#current(entry)) return;
    const latest = observe(path);
    if (!latest || !sameFile(before, latest)) return this.#forget(path);
    if (!sameVersion(before, after) || !sameVersion(after, latest)) return;
    const first = start ? buffer.indexOf(10) + 1 : 0;
    const tail = start && !first ? "" : buffer.toString("utf8", first);
    entry.revision = latest;
    entry.result = { tail, events: this.parse(tail) };
    delete entry.runningHintUntil;
    this.onChange();
  }
}
