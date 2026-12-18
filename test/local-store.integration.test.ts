import { createHash } from "node:crypto";
import {
  appendFileSync,
  rmSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { CodexStore } from "../src/lib/codex-store.js";
import { parseRolloutEvents } from "../src/lib/rollout-status.js";

describe("local Codex state integration", () => {
  it("releases a blocked schema read promptly and retries after the writer unlocks", () => {
    const codexHome = mkdtempSync(join(tmpdir(), "streamdex-contention-"));
    const databasePath = join(codexHome, "state.sqlite");
    const writer = new DatabaseSync(databasePath);
    const store = new CodexStore({
      codexHome,
      databasePath,
      activeThreadId: () => undefined,
    });
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    try {
      writer.exec(`PRAGMA journal_mode=DELETE;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
          preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT,
          model TEXT, archived INTEGER
        );
        CREATE TABLE thread_spawn_edges(child_thread_id TEXT, status TEXT);
        BEGIN EXCLUSIVE;`);
      const started = performance.now();
      expect(() => store.recentThreads()).toThrow(/locked|busy/i);
      // Leave headroom for scheduling jitter, but catch a one-second wait.
      expect(performance.now() - started).toBeLessThan(500);
      expect(close).toHaveBeenCalledOnce();
      writer.exec("ROLLBACK");
      expect(store.recentThreads()).toEqual([]);
    } finally {
      close.mockRestore();
      store.close();
      writer.close();
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("selects Context and live input from only the focused task", async () => {
    const root = mkdtempSync(join(tmpdir(), "streamdeck-context-"));
    const databasePath = join(root, "state.sqlite");
    const focusedRollout = join(root, "focused.jsonl");
    const unrelatedRollout = join(root, "unrelated.jsonl");
    const observedAt = new Date().toISOString();
    const tokenEvent = (used: number) =>
      JSON.stringify({
        timestamp: observedAt,
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: used },
            model_context_window: 258_400,
          },
        },
      });
    writeFileSync(focusedRollout, tokenEvent(82_256));
    writeFileSync(unrelatedRollout, tokenEvent(200_000));

    const database = new DatabaseSync(databasePath);
    database.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT,
        model TEXT, archived INTEGER
      );
      CREATE TABLE thread_spawn_edges (
        child_thread_id TEXT, status TEXT
      );
    `);
    const insert = database.prepare(
      `INSERT INTO threads
       (id, rollout_path, cwd, title, preview, recency_at_ms,
        reasoning_effort, model, archived)
       VALUES (?, ?, '/tmp', ?, ?, ?, 'high', 'gpt-5.6-sol', 0)`,
    );
    insert.run("focused", focusedRollout, "Focused", "Focused", Date.now() - 1);
    insert.run(
      "unrelated",
      unrelatedRollout,
      "Unrelated",
      "Unrelated",
      Date.now(),
    );
    database.close();

    let pendingApproval = true;
    let readerFailure: Error | undefined;
    const reader = vi.fn(async () => {
      if (readerFailure) throw readerFailure;
      return {
        pendingInput: pendingApproval,
        inputKind: "approval" as const,
        conversationId: "focused",
        rendererWindowId: "renderer-focused",
      };
    });
    const store = new CodexStore({
      codexHome: root,
      databasePath,
      activeThreadId: () => "focused",
      liveComposerReader: reader,
    });
    try {
      await store.refreshLiveComposer(true);
      await vi.waitFor(() => {
        expect(store.contextSnapshot()).toMatchObject({
          threadId: "focused",
          usedTokens: 82_256,
        });
      });
      expect(
        store.sessions(8).map((session) => ({
          id: session.id,
          label: session.sessionLabel,
          active: session.isActive,
        })),
      ).toEqual([
        { id: "unrelated", label: "Unrelat", active: false },
        { id: "focused", label: "Focused", active: true },
      ]);
      expect(store.focusedThread()).toMatchObject({
        id: "focused",
        status: "needs-input",
        detail: "Approval required",
      });
      expect(
        store.recentThreads(8).find((thread) => thread.id === "unrelated"),
      ).not.toHaveProperty("status", "needs-input");

      pendingApproval = false;
      await store.refreshLiveComposer(true);
      expect(store.focusedThread()?.status).not.toBe("needs-input");

      // A failed observation exposes its reason and stays suppressed for the
      // rest of the cadence instead of respawning the helper.
      readerFailure = Object.assign(new Error("changed"), {
        reasonCode: "TARGET_MISMATCH",
      });
      await expect(store.refreshLiveComposer(true)).rejects.toThrow("changed");
      const readsAfterFailure = reader.mock.calls.length;
      expect(store.permissionAvailability()).toMatchObject({
        state: "unavailable",
        reason: "target-mismatch",
      });
      await store.refreshLiveComposer();
      expect(reader).toHaveBeenCalledTimes(readsAfterFailure);
      expect(store.permissionAvailability()).toMatchObject({
        state: "unavailable",
        reason: "target-mismatch",
      });
    } finally {
      store.close();
    }
  });

  it("reads recent fixture tasks without changing the database or rollout", async () => {
    const root = mkdtempSync(join(tmpdir(), "streamdex-readonly-store-"));
    const databasePath = join(root, "state.sqlite");
    const rollout = join(root, "rollout-fictional.jsonl");
    writeFileSync(
      rollout,
      JSON.stringify({
        type: "event_msg",
        payload: { type: "task_complete" },
        timestamp: new Date().toISOString(),
      }),
    );
    const database = new DatabaseSync(databasePath);
    database.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT,
        model TEXT, archived INTEGER
      );
      CREATE TABLE thread_spawn_edges (child_thread_id TEXT, status TEXT);
    `);
    database
      .prepare(
        `INSERT INTO threads VALUES
      ('fictional-task', ?, '/workspace/demo', 'Review draft', 'Draft ready', ?, 'medium', 'demo-model', 0)
    `,
      )
      .run(rollout, Date.now());
    database.close();
    const beforeDatabase = readFileSync(databasePath);
    const beforeRollout = readFileSync(rollout);
    const store = new CodexStore({
      codexHome: root,
      databasePath,
      activeThreadId: () => undefined,
    });
    try {
      const redraw = vi.fn();
      store.onTailRefresh = redraw;
      expect(store.recentThreads(3)[0]).toMatchObject({
        id: "fictional-task",
        tailLoading: true,
      });
      await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce());
      expect(store.recentThreads(3)).toMatchObject([
        {
          id: "fictional-task",
          title: "Review draft",
          rolloutPath: rollout,
          status: "unread",
        },
      ]);
    } finally {
      store.close();
      try {
        expect(readFileSync(databasePath)).toEqual(beforeDatabase);
        expect(readFileSync(rollout)).toEqual(beforeRollout);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("finds the newest visible tasks without sorting the whole unarchived list", () => {
    const root = mkdtempSync(join(tmpdir(), "streamdeck-recent-tasks-"));
    const databasePath = join(root, "state.sqlite");
    const rollout = join(root, "sample.jsonl");
    writeFileSync(rollout, "");
    const db = new DatabaseSync(databasePath);
    const store = new CodexStore({
      codexHome: root,
      databasePath,
      activeThreadId: () => undefined,
    });
    try {
      db.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT, model TEXT,
        archived INTEGER, name TEXT, source TEXT, thread_source TEXT
      );
      CREATE TABLE thread_spawn_edges (child_thread_id TEXT PRIMARY KEY, status TEXT);
      CREATE INDEX by_archive ON threads(archived);
      CREATE INDEX by_recency ON threads(recency_at_ms DESC, id DESC);`);
      db.prepare(
        `WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<100)
        INSERT INTO threads (id, rollout_path, cwd, title, preview, recency_at_ms, archived)
        SELECT 'task-' || n, ?, '/workspace', 'Draft', 'Preview', ? - n, 0 FROM seq`,
      ).run(rollout, Date.now());
      db.exec(`
        UPDATE threads SET archived=1 WHERE id='task-1';
        UPDATE threads SET thread_source='guardian_review' WHERE id='task-2';
        UPDATE threads SET source='"subagent"' WHERE id='task-3';
        UPDATE threads SET preview='' WHERE id IN ('task-4','task-5');
        UPDATE threads SET name='Named task' WHERE id='task-5';
      `);
      const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
      try {
        const tasks = store.recentThreads(12);
        expect(tasks.map((t) => t.id)).toEqual(
          Array.from({ length: 12 }, (_, i) => `task-${i + 5}`),
        );
        expect(tasks[0]?.title).toBe("Named task");
        const query = prepare.mock.calls.find(([sql]) =>
          sql.includes("ORDER BY"),
        )?.[0];
        expect(query).toBeDefined();
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${query}`)
          .all(0)
          .map((row) => row.detail)
          .join(" ");
        expect(plan).toContain("by_recency");
        expect(plan).not.toContain("TEMP B-TREE");
      } finally {
        prepare.mockRestore();
      }
    } finally {
      store.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("projects the exact focused row outside the 12-row list and fails closed for archived or missing rows", async () => {
    const root = mkdtempSync(join(tmpdir(), "streamdeck-focused-row-"));
    const databasePath = join(root, "state.sqlite");
    const rollout = join(root, "rollout.jsonl");
    writeFileSync(rollout, "");
    const database = new DatabaseSync(databasePath);
    database.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT,
        model TEXT, archived INTEGER
      );
      CREATE TABLE thread_spawn_edges (child_thread_id TEXT, status TEXT);
    `);
    const insert = database.prepare(
      `INSERT INTO threads VALUES (?, ?, '/tmp', ?, ?, ?, 'medium', 'gpt-5.6-sol', ?)`,
    );
    insert.run(
      "focused",
      rollout,
      "Focused old task",
      "",
      Date.now() - 1000,
      0,
    );
    for (let index = 0; index < 13; index += 1) {
      insert.run(
        `newer-${index}`,
        rollout,
        `Newer ${index}`,
        "preview",
        Date.now() + index,
        0,
      );
    }
    insert.run("archived", rollout, "Archived", "preview", Date.now(), 1);
    database.close();

    const focused = new CodexStore({
      codexHome: root,
      databasePath,
      activeThreadId: () => "focused",
      liveComposerReader: async () => ({
        pendingInput: true,
        inputKind: "approval",
        conversationId: "background",
        rendererWindowId: "renderer-background",
      }),
    });
    const archived = new CodexStore({
      codexHome: root,
      databasePath,
      activeThreadId: () => "archived",
    });
    const missing = new CodexStore({
      codexHome: root,
      databasePath,
      activeThreadId: () => "missing",
    });
    try {
      expect(focused.recentThreads(50)).toHaveLength(12);
      expect(
        focused.recentThreads(12).map((thread) => thread.id),
      ).not.toContain("focused");
      await focused.refreshLiveComposer();
      expect(focused.focusedThread()).toMatchObject({ id: "focused" });
      expect(focused.focusedThread()?.status).not.toBe("needs-input");
      expect(archived.focusedThread()).toBeUndefined();
      expect(missing.focusedThread()).toBeUndefined();
    } finally {
      focused.close();
      archived.close();
      missing.close();
    }
  });

  it("reuses unchanged rollout events but reduces fresh acknowledgement state", () => {
    const root = mkdtempSync(join(tmpdir(), "streamdeck-rollout-cache-"));
    const databasePath = join(root, "state.sqlite");
    const rollout = join(root, "rollout.jsonl");
    const completedAt = new Date().toISOString();
    writeFileSync(
      rollout,
      JSON.stringify({
        timestamp: completedAt,
        type: "event_msg",
        payload: { type: "task_complete" },
      }),
    );
    const database = new DatabaseSync(databasePath);
    database.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT,
        model TEXT, archived INTEGER
      );
      CREATE TABLE thread_spawn_edges (child_thread_id TEXT, status TEXT);
    `);
    database
      .prepare(
        `INSERT INTO threads VALUES ('thread', ?, '/tmp', 'Thread', 'preview', ?, 'medium', 'gpt-5.6-sol', 0)`,
      )
      .run(rollout, Date.now());
    database.close();

    let reads = 0;
    let parses = 0;
    const store = new CodexStore({
      codexHome: root,
      databasePath,
      activeThreadId: () => undefined,
      rolloutReader: (path) => {
        reads += 1;
        return readFileSync(path, "utf8");
      },
      rolloutParser: (content) => {
        parses += 1;
        return parseRolloutEvents(content);
      },
    });
    try {
      expect(store.recentThreads()[0]?.status).toBe("unread");
      store.invalidate();
      store.recentThreads();
      expect(reads).toBe(1);
      expect(parses).toBe(1);

      store.acknowledge("thread", Date.parse(completedAt));
      expect(store.recentThreads()[0]?.status).toBe("read");
      expect(reads).toBe(1);
      expect(parses).toBe(1);

      appendFileSync(
        rollout,
        `\n${JSON.stringify({ type: "event_msg", payload: { type: "task_started" } })}`,
      );
      store.invalidate();
      store.recentThreads();
      expect(reads).toBe(2);
      expect(parses).toBe(2);

      writeFileSync(rollout, "");
      store.invalidate();
      store.recentThreads();
      expect(reads).toBe(3);
      expect(parses).toBe(3);

      const replacement = join(root, "replacement.jsonl");
      writeFileSync(
        replacement,
        JSON.stringify({
          type: "event_msg",
          payload: { type: "task_started" },
        }),
      );
      renameSync(replacement, rollout);
      store.invalidate();
      store.recentThreads();
      expect(reads).toBe(4);
      expect(parses).toBe(4);
    } finally {
      store.close();
    }
  });

  it("serves status and context from one read of the focused rollout", () => {
    const root = mkdtempSync(join(tmpdir(), "streamdeck-rollout-tail-"));
    const databasePath = join(root, "state.sqlite");
    const rollout = join(root, "rollout.jsonl");
    let now = Date.parse("2026-09-02T12:00:00Z");
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const tokenEvent = (used: number) =>
      JSON.stringify({
        timestamp: new Date(now).toISOString(),
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: used },
            model_context_window: 1_000,
          },
        },
      });
    writeFileSync(rollout, tokenEvent(250));
    const database = new DatabaseSync(databasePath);
    database.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT,
        model TEXT, archived INTEGER
      );
      CREATE TABLE thread_spawn_edges (child_thread_id TEXT, status TEXT);
    `);
    database
      .prepare(
        `INSERT INTO threads VALUES ('thread', ?, '/tmp', 'Thread', 'preview', ?, 'medium', 'gpt-5.6-sol', 0)`,
      )
      .run(rollout, now);
    database.close();

    let reads = 0;
    const store = new CodexStore({
      codexHome: root,
      databasePath,
      activeThreadId: () => "thread",
      rolloutReader: (path) => {
        reads += 1;
        return readFileSync(path, "utf8");
      },
    });
    try {
      store.recentThreads();
      store.focusedThread();
      expect(store.contextAvailability()).toMatchObject({
        state: "ready",
        value: { remainingPercent: 75 },
      });
      expect(reads).toBe(1);

      now += 1_001;
      writeFileSync(rollout, `${tokenEvent(250)}\n${tokenEvent(500)}`);
      store.invalidate();
      expect(store.contextAvailability()).toMatchObject({
        state: "ready",
        value: { remainingPercent: 50 },
      });
      expect(reads).toBe(2);
      store.focusedThread();
      store.recentThreads();
      expect(reads).toBe(2);
    } finally {
      clock.mockRestore();
      store.close();
    }
  });

  it("does not pin a transient empty read of a non-empty rollout", () => {
    const root = mkdtempSync(join(tmpdir(), "streamdeck-rollout-transient-"));
    const databasePath = join(root, "state.sqlite");
    const rollout = join(root, "rollout.jsonl");
    let now = Date.parse("2026-09-02T12:00:00Z");
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    writeFileSync(
      rollout,
      JSON.stringify({
        timestamp: new Date(now).toISOString(),
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: 250 },
            model_context_window: 1_000,
          },
        },
      }),
    );
    const database = new DatabaseSync(databasePath);
    database.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT,
        model TEXT, archived INTEGER
      );
      CREATE TABLE thread_spawn_edges (child_thread_id TEXT, status TEXT);
    `);
    database
      .prepare(
        `INSERT INTO threads VALUES ('thread', ?, '/tmp', 'Thread', 'preview', ?, 'medium', 'gpt-5.6-sol', 0)`,
      )
      .run(rollout, now);
    database.close();

    // The injected reader reports a transient read error with an empty string.
    let failing = true;
    const store = new CodexStore({
      codexHome: root,
      databasePath,
      activeThreadId: () => "thread",
      rolloutReader: (path) => (failing ? "" : readFileSync(path, "utf8")),
    });
    try {
      expect(store.contextAvailability()).toMatchObject({
        state: "unavailable",
        reason: "not-exposed",
      });
      failing = false;
      now += 1_001;
      store.invalidate();
      expect(store.contextAvailability()).toMatchObject({
        state: "ready",
        value: { remainingPercent: 75 },
      });
    } finally {
      clock.mockRestore();
      store.close();
    }
  });

  it("evicts rollout events that are neither recent nor focused", () => {
    vi.useFakeTimers();
    const root = mkdtempSync(join(tmpdir(), "streamdeck-rollout-eviction-"));
    const databasePath = join(root, "state.sqlite");
    const firstRollout = join(root, "first.jsonl");
    const secondRollout = join(root, "second.jsonl");
    writeFileSync(firstRollout, "");
    writeFileSync(secondRollout, "");
    const database = new DatabaseSync(databasePath);
    database.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT,
        model TEXT, archived INTEGER
      );
      CREATE TABLE thread_spawn_edges (child_thread_id TEXT, status TEXT);
    `);
    const insert = database.prepare(
      `INSERT INTO threads VALUES (?, ?, '/tmp', ?, 'preview', ?, 'medium', 'gpt-5.6-sol', 0)`,
    );
    insert.run("first", firstRollout, "First", Date.now());
    insert.run("second", secondRollout, "Second", Date.now() - 1);
    database.close();

    let activeId: string | undefined = "first";
    let reads = 0;
    let parses = 0;
    const store = new CodexStore({
      codexHome: root,
      databasePath,
      activeThreadId: () => activeId,
      rolloutReader: (path) => {
        reads += 1;
        return readFileSync(path, "utf8");
      },
      rolloutParser: (content) => {
        parses += 1;
        return parseRolloutEvents(content);
      },
    });
    try {
      store.recentThreads();
      store.focusedThread();
      expect([reads, parses]).toEqual([2, 2]);

      const update = new DatabaseSync(databasePath);
      update
        .prepare("UPDATE threads SET archived = 1 WHERE id = 'first'")
        .run();
      update.close();
      activeId = undefined;
      vi.advanceTimersByTime(701);
      store.invalidate();
      store.recentThreads();

      const restore = new DatabaseSync(databasePath);
      restore
        .prepare("UPDATE threads SET archived = 0 WHERE id = 'first'")
        .run();
      restore.close();
      store.invalidate();
      store.recentThreads();
      expect([reads, parses]).toEqual([3, 3]);
    } finally {
      store.close();
      vi.useRealTimers();
    }
  });
});

describe("account-scoped cards", () => {
  const owner = (userId: string, accountId: string) =>
    createHash("sha256")
      .update(JSON.stringify([userId, accountId]))
      .digest("hex");

  it("scopes history before the limit and drops cached and in-flight work on a switch or sign-out", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "streamdex-accounts-"));
    const databasePath = join(codexHome, "state.sqlite");
    const globalPath = join(codexHome, ".codex-global-state.sqlite");
    const db = new DatabaseSync(databasePath);
    const settings = new DatabaseSync(globalPath);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    let focused = "other-user";
    const reader = vi.fn(() => "");
    let release!: () => void;
    const pending = new Promise<void>((r) => {
      release = r;
    });
    const composer = vi.fn(async (id: string) => {
      await pending;
      return {
        conversationId: id,
        rendererWindowId: "example",
        pendingInput: true,
      };
    });
    const store = new CodexStore({
      codexHome,
      databasePath,
      activeThreadId: () => focused,
      rolloutReader: reader,
      liveComposerReader: composer,
    });
    try {
      db.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT,
        model TEXT, archived INTEGER, creator_user_id TEXT COLLATE NOCASE,
        creator_account_id TEXT COLLATE NOCASE
      );
      CREATE INDEX by_recency ON threads(recency_at_ms DESC);
      CREATE TABLE thread_spawn_edges(child_thread_id TEXT, status TEXT);`);
      settings.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=1;
        CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key));`);
      const put = settings.prepare(
        "INSERT OR REPLACE INTO settings VALUES(?,?,?)",
      );
      function select(userId: string, accountId: string) {
        const hash = owner(userId, accountId);
        put.run(
          "electron-owner-atoms:" + hash,
          "primary-aeon-selection-v1",
          JSON.stringify({ userId, accountId }),
        );
        put.run(
          "global",
          "electron-renderer-content-owner",
          JSON.stringify(hash),
        );
      }
      const insert = db.prepare(
        "INSERT INTO threads VALUES(?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?)",
      );
      let recency = Date.now();
      function add(id: string, user: string | null, account: string | null) {
        const file = join(codexHome, id + ".jsonl");
        writeFileSync(file, "");
        insert.run(id, file, codexHome, id, id, recency--, user, account);
      }
      add("other-user", "second", "work");
      add("other-workspace", "first", "home");
      add("no-user", null, "work");
      add("no-workspace", "first", null);
      for (let n = 0; n < 12; n++) add("case-" + n, "FIRST", "WORK");
      add("mine", "first", "work");
      expect(store.sessions()).toEqual([]);
      expect(store.historyScope()).toBeUndefined();
      select("first", "work");
      store.accountGeneration();
      expect(store.historyScope()).toBe(owner("first", "work"));
      expect(store.sessions().map((t) => t.id)).toEqual(["mine"]);
      expect(store.focusedThread()).toBeUndefined();
      await store.refreshLiveComposer(true);
      expect(composer).not.toHaveBeenCalled();
      expect(reader.mock.calls).toEqual([[join(codexHome, "mine.jsonl")]]);
      focused = "mine";
      clock.mockReturnValue(Date.now() + 701);
      expect(store.focusedThread()?.id).toBe("mine");
      const observation = store.refreshLiveComposer(true);
      expect(composer).toHaveBeenCalledWith("mine");
      select("second", "work");
      store.accountGeneration();
      expect(store.historyScope()).toBe(owner("second", "work"));
      expect(store.recentThreads().map((t) => t.id)).toEqual(["other-user"]);
      expect(store.focusedThread()).toBeUndefined();
      release();
      await observation;
      expect(store.liveComposerState()).toBeUndefined();
      focused = "other-workspace";
      select("first", "home");
      expect(store.focusedThread()?.id).toBe("other-workspace");
      expect(store.sessions().map((t) => t.id)).toEqual(["other-workspace"]);
      put.run(
        "global",
        "electron-renderer-content-owner",
        JSON.stringify("signed-out"),
      );
      store.accountGeneration();
      expect(store.historyScope()).toBeUndefined();
      expect(store.sessions()).toEqual([]);
      expect(store.focusedThread()).toBeUndefined();
      select("first", "work");
      expect(store.latestThread()?.id).toBe("mine");
      expect(reader.mock.calls).toEqual(
        ["mine", "other-user", "other-workspace", "mine"].map((id) => [
          join(codexHome, id + ".jsonl"),
        ]),
      );
      put.run(
        "global",
        "electron-renderer-content-owner",
        JSON.stringify(owner("absent", "work")),
      );
      expect(store.sessions()).toEqual([]);
      settings.close();
      rmSync(globalPath);
      writeFileSync(
        join(codexHome, ".codex-global-state.json"),
        JSON.stringify({
          "electron-renderer-content-owner": owner("first", "work"),
          ["electron-owner-atoms:" + owner("first", "work")]: {
            "primary-aeon-selection-v1": { userId: "first", accountId: "work" },
          },
        }),
      );
      expect(store.sessions()).toEqual([]);
    } finally {
      release();
      clock.mockRestore();
      store.close();
      db.close();
      if (settings.isOpen) settings.close();
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it.each(["", ", creator_user_id TEXT", ", creator_account_id TEXT"])(
    "does not guess creator ownership in legacy schemas (%s)",
    (columns) => {
      const codexHome = mkdtempSync(join(tmpdir(), "streamdex-legacy-"));
      const databasePath = join(codexHome, "state.sqlite");
      const file = join(codexHome, ".codex-global-state.json");
      const db = new DatabaseSync(databasePath);
      const reader = vi.fn(() => "");
      const store = new CodexStore({
        codexHome,
        databasePath,
        activeThreadId: () => "example",
        rolloutReader: reader,
      });
      try {
        db.exec(`CREATE TABLE threads (
        id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT,
        preview TEXT, recency_at_ms INTEGER, reasoning_effort TEXT, model TEXT,
        archived INTEGER ${columns}
      );
      CREATE TABLE thread_spawn_edges(child_thread_id TEXT, status TEXT);`);
        db.prepare(
          "INSERT INTO threads(id,rollout_path,cwd,title,preview,recency_at_ms,archived) VALUES('example',?,?,'task','demo',?,0)",
        ).run(join(codexHome, "legacy.jsonl"), codexHome, Date.now());
        const generation = store.accountGeneration();
        expect(store.historyScope()).toBe(`legacy:${generation}`);
        expect(store.sessions().length).toBe(columns ? 0 : 1);
        reader.mockClear();
        writeFileSync(
          file,
          JSON.stringify({
            "electron-renderer-content-owner": owner("first", "work"),
            ["electron-owner-atoms:" + owner("first", "work")]: {
              "primary-aeon-selection-v1": {
                userId: "first",
                accountId: "work",
              },
            },
          }),
        );
        expect(store.sessions()).toEqual([]);
        expect(store.focusedThread()).toBeUndefined();
        writeFileSync(file, "{}");
        expect(store.sessions()).toEqual([]);
        expect(reader).not.toHaveBeenCalled();
      } finally {
        store.close();
        db.close();
        rmSync(codexHome, { recursive: true, force: true });
      }
    },
  );
});
