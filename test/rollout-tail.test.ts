import {
  appendFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { RolloutTails } from "../src/lib/rollout-tail.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

function fixture(openFile: typeof open = open) {
  const root = mkdtempSync(join(tmpdir(), "streamdex-tails-"));
  const changed = vi.fn();
  const tails = new RolloutTails(changed, undefined, openFile);
  onTestFinished(() => {
    tails.clear();
    rmSync(root, { recursive: true, force: true });
  });
  const create = (name: string, content = '{"type":"event_msg"}\n') => {
    const path = join(root, name);
    writeFileSync(path, content);
    return path;
  };
  return { create, tails, changed };
}

it("keeps other cards moving while one open stalls, with two reads at most", async () => {
  const gate = deferred();
  let active = 0,
    peak = 0;
  const opener = vi.fn<typeof open>(async (path, flags) => {
    active++;
    peak = Math.max(active, peak);
    try {
      if (path === slow) await gate.promise;
      return await open(path, flags);
    } finally {
      active--;
    }
  });
  const { create, tails, changed } = fixture(opener);
  const slow = create("slow");
  const others = Array.from({ length: 11 }, (_, i) => create(String(i)));
  try {
    for (const path of [slow, ...others]) {
      expect(tails.read(path).loading).toBe(true);
      tails.read(path);
    }
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(11));
    expect(others.every((path) => tails.read(path).events.length === 1)).toBe(
      true,
    );
    expect(tails.read(slow).loading).toBe(true);
    expect(peak).toBe(2);
  } finally {
    gate.resolve();
  }
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(12));
  expect(opener).toHaveBeenCalledTimes(12);
});

it("reuses an open file on append without carrying old events or hints across replacements", async () => {
  const opener = vi.fn(open);
  const { create, tails, changed } = fixture(opener);
  const path = create("task");
  tails.read(path);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
  tails.read(path).wasRunning = true;
  appendFileSync(path, '{"type":"response_item"}\n');
  const pending = tails.read(path);
  expect(pending).toMatchObject({ loading: true, events: [], tail: "" });
  expect(pending.runningHintUntil).toBeGreaterThan(Date.now());
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  expect(tails.read(path).events).toHaveLength(2);
  expect(opener).toHaveBeenCalledOnce();
  renameSync(create("new", '{"type":"replacement"}\n'), path);
  expect(tails.read(path)).toEqual({ tail: "", events: [], loading: true });
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(3));
  expect(tails.read(path).events).toEqual([{ type: "replacement" }]);
  expect(opener).toHaveBeenCalledTimes(2);
});

it.each(["clear", "evict"] as const)(
  "closes late handles after %s without replacing a newer task",
  async (mode) => {
    const gate = deferred();
    let old: FileHandle | undefined;
    let opens = 0;
    const { create, tails, changed } = fixture(async (path, flags) => {
      if (++opens !== 1) return open(path, flags);
      old = await open(path, flags);
      await gate.promise;
      return old;
    });
    const path = create("task");
    tails.read(path);
    try {
      await vi.waitFor(() => expect(old).toBeDefined());
      if (mode === "clear") tails.clear();
      else tails.retain(new Set());
      writeFileSync(path, '{"type":"current"}\n');
      tails.read(path);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
    } finally {
      gate.resolve();
    }
    await vi.waitFor(() => expect(old?.fd).toBe(-1));
    expect(tails.read(path).events).toEqual([{ type: "current" }]);
    expect(changed).toHaveBeenCalledOnce();
  },
);

it("rejects links, bounds large reads, skips a truncated record and retries a transient open error", async () => {
  const opener = vi.fn(open).mockRejectedValueOnce(new Error("retry"));
  const { create, tails, changed } = fixture(opener);
  const path = create(
    "large",
    "x".repeat(600 * 1024) + '\n{"type":"current"}\n',
  );
  symlinkSync(path, path + ".link");
  expect(tails.read(path + ".link").events).toEqual([]);
  expect(opener).not.toHaveBeenCalled();
  tails.read(path);
  await vi.waitFor(() =>
    expect(tails.read(path).events).toEqual([{ type: "current" }]),
  );
  expect(opener).toHaveBeenCalledTimes(2);
  expect(changed).toHaveBeenCalledOnce();
  expect(tails.read(path).tail).toBe('{"type":"current"}\n');
});
