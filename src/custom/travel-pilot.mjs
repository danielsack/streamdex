import { createCodexReadResolver } from "./codex-read-state.mjs";
import { createNativeCaller } from "./travel-native.mjs";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { createLiveInputObserver } from "./codex-live-input.mjs";
import { createBackgroundReader } from "./background-reader.mjs";
export { pendingRequest } from "./travel-requests.mjs";

import { taskSvg, controlSvg, utilitySvg } from "./travel-visuals.mjs";
import { MOTION_INTERVAL_MS, motionStatus } from "./task-motion.mjs";
export { taskSvg, controlSvg, utilitySvg } from "./travel-visuals.mjs";
import { createReadLedger, createProjectResolver } from "./travel-state.mjs";
import { join } from "node:path";
const STALE_MS = 30 * 60 * 1000;
const HOLD_MS = 800;
const MAX_FRAME_AGE = 5500;
const esc = (value) =>
  String(value ?? "").replace(
    /[<>&"']/g,
    (c) =>
      ({
        "<": "&lt;",
        ">": "&gt;",
        "&": "&amp;",
        '"': "&quot;",
        "'": "&apos;",
      })[c],
  );
const compact = (s, n = 13) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};
const choice = (label, operation, extra = {}) => ({
  label,
  operation,
  ...extra,
});

export function projectTask(
  snapshot,
  native,
  now = Date.now(),
  offline = false,
) {
  if (!snapshot)
    return {
      status: offline ? "offline" : "off",
      title: offline ? "Unavailable" : "New task",
      active: false,
    };
  let status = snapshot.status;
  const matches = native?.ok === true && native.threadId === snapshot.id;
  if (offline) status = "offline";
  else if (snapshot.pendingRequest || snapshot.status === "needs-input")
    status = "needs-input";
  else if (matches && native.kind === "running") status = "running";
  else if (
    snapshot.detail === "Last activity is stale" ||
    (["running", "thinking"].includes(status) &&
      snapshot.lastEventAt > 0 &&
      now - snapshot.lastEventAt > STALE_MS)
  )
    status = "stale";
  else if (!snapshot.lastEventAt) status = "unknown";
  if (
    !offline &&
    matches &&
    ["approval", "plan", "question"].includes(native.kind)
  )
    status = "needs-input";
  return {
    ...snapshot,
    status,
    title: snapshot.displayTitle || snapshot.title || "Untitled task",
    active: matches && !offline,
  };
}

export function contextPair(frame, now = Date.now()) {
  const task = frame.focus;
  const verified =
    frame.native?.ok === true &&
    frame.native.threadId === task?.id &&
    now - frame.observedAt <= MAX_FRAME_AGE &&
    !frame.transitioning;
  const base = {
    threadId: task?.id,
    slot: frame.sessions.findIndex((s) => s.id === task?.id) + 1,
    title: task?.displayTitle || task?.title || "Select a task",
    verified,
  };
  if (frame.transitioning)
    return {
      ...base,
      kind: "switching",
      detail: "Checking target",
      left: choice("WAIT", "none"),
      right: choice("WAIT", "none"),
    };
  if (frame.offline)
    return {
      ...base,
      kind: "offline",
      detail: "Connection unavailable",
      left: choice("OFFLINE", "none"),
      right: choice("OFFLINE", "none"),
    };
  if (!task)
    return {
      ...base,
      kind: "no-focus",
      detail: "Choose a task key",
      left: choice("SELECT TASK", "none"),
      right: choice("SELECT TASK", "none"),
    };
  if (!verified)
    return {
      ...base,
      kind: "no-focus",
      detail: "Verify task in app",
      left: choice("OPEN TASK", "open"),
      right: choice("OPEN TASK", "open"),
    };
  const offered = new Map(
    (frame.native.choices || []).map((c) => [c.action, c.token]),
  );
  const direct = (name, label, hold = false) =>
    offered.has(name)
      ? choice(label, "native", {
          action: name,
          token: offered.get(name),
          hold,
        })
      : undefined;
  const p = projectTask(task, frame.native, now);
  let kind = frame.native.kind;
  if (
    !["approval", "plan"].includes(kind) &&
    (frame.request || task.pendingRequest)
  )
    kind = (frame.request || task.pendingRequest).kind;
  else if (kind === "running" && task.status === "needs-input")
    kind = /^Plan ready/.test(task.detail || "") ? "plan" : "question";
  if (kind === "idle")
    kind =
      frame.request?.kind ||
      (/^Plan ready/.test(task.detail || "")
        ? "plan"
        : task.status === "needs-input"
          ? "question"
          : ["running", "thinking"].includes(task.status)
            ? "running"
            : p.status === "stale"
              ? "stale"
              : "idle");
  if (kind === "approval")
    return {
      ...base,
      kind,
      detail:
        frame.native.title || frame.request?.title || "Permission request",
      left:
        direct("allow", "HOLD ALLOW", true) || choice("OPEN REQUEST", "open"),
      right: direct("deny", "DENY") || choice("VIEW REQUEST", "open"),
    };
  if (kind === "question")
    return {
      ...base,
      kind,
      detail: frame.request?.title || "Answer in Codex",
      left: choice("OPEN QUESTION", "open"),
      right: choice("VIEW OPTIONS", "open"),
    };
  if (kind === "plan")
    return {
      ...base,
      kind,
      detail: "Plan ready",
      left: direct("start", "HOLD START", true) || choice("OPEN PLAN", "open"),
      right: choice("REVIEW PLAN", "open"),
    };
  if (kind === "running")
    return {
      ...base,
      kind,
      detail: "Task running",
      left: direct("interrupt", "INTERRUPT") || choice("OPEN TASK", "open"),
      right: choice("OUTPUT", "open"),
    };
  if (kind === "stale")
    return {
      ...base,
      kind,
      detail: "Last signal is stale",
      left: choice("OPEN TASK", "open"),
      right: choice("CHECK STATE", "refresh"),
    };
  return {
    ...base,
    kind: "idle",
    detail: "No pending decision",
    left: choice("OPEN TASK", "open"),
    right: choice("REVIEW DIFF", "review"),
  };
}

export function sameGesture(start, current, now = Date.now()) {
  if (!start || now - start.at > 10000 || start.cancelled) return false;
  const a = start.command,
    b = current.command;
  if (
    start.threadId !== current.threadId ||
    start.kind !== current.kind ||
    start.windowId !== current.windowId ||
    a.operation !== b.operation ||
    a.action !== b.action ||
    a.token !== b.token ||
    start.detail !== current.detail
  )
    return false;
  return !a.hold || now - start.at >= HOLD_MS;
}

const nativeCall = createNativeCaller(
  fileURLToPath(new URL("./travel-ui-control", import.meta.url)),
);

export function installTravelPilot(deps) {
  const {
    store,
    workdesk,
    agentStatus,
    renderKey,
    svgDataUrl,
    openThread,
    openNewChat,
    executeCommand,
    commands,
    logger,
  } = deps;
  let online = deps.initiallyOnline ?? true;
  const settingsTargets = deps.settingsTargets ?? {};
  const call = deps.nativeCall || nativeCall,
    now = deps.now || Date.now;
  const monotonicNow = deps.monotonicNow || (() => performance.now());
  const ledger =
    deps.readLedger ||
    createReadLedger(deps.readStatePath ?? undefined, logger);
  if (store.acknowledge)
    logger.info(
      `Travel restored ${ledger.restore(store)} read acknowledgements`,
    );
  const requestFor =
    deps.requestFor ||
    createBackgroundReader({
      onChange: () => {
        void poll({ localOnly: true }).catch(() =>
          logger.warn("Question refresh failed"),
        );
      },
    });
  const liveInput =
    deps.liveInput ||
    createLiveInputObserver(store.codexHome, {
      databasePath: store.databasePath,
      onChange: () => void poll({ localOnly: true }),
    });
  const resolveRead =
    store.resolveReadState ??
    createCodexReadResolver(
      store.codexHome
        ? join(store.codexHome, ".codex-global-state.json")
        : undefined,
    );
  const withRequest = (task) => {
    if (!task) return task;
    const resolved = resolveRead(task);
    const live = liveInput.requestFor(task);
    const historical = live ? undefined : requestFor(task);
    // Skipping an optional question can leave no structured reply. A read
    // completion supersedes it only while that is still the latest event.
    const retired =
      historical?.kind === "question" &&
      resolved.status === "read" &&
      Number.isFinite(resolved.completedAt) &&
      resolved.completedAt > 0 &&
      resolved.completedAt === resolved.lastEventAt;
    return {
      ...resolved,
      pendingRequest:
        live || (retired || task.tailLoading ? undefined : historical),
    };
  };
  const makeProjectResolver = () =>
    deps.projectName ||
    createProjectResolver(
      store.codexHome
        ? join(store.codexHome, ".codex-global-state.json")
        : undefined,
    );
  let resolveProject = makeProjectResolver();
  const modes = new Map(),
    utilityPresses = new Map(),
    pendingUtilities = new Set();
  let voiceObserver, voiceActions;
  let voice = "unknown",
    voiceAt = 0,
    animationTimer,
    phase = 0,
    dictation,
    readCandidate;
  const visible = new Map(),
    displayed = new Map(),
    displayWrites = new Map(),
    pressed = new Map(),
    notices = new Map(),
    motionCards = new Map();
  let animating = false;
  let frame = {
      sessions: [],
      observedAt: 0,
      native: undefined,
      focus: undefined,
      offline: false,
    },
    pollPromise,
    observationAbort,
    timer,
    busy = false,
    generation = 0;
  const enabled = (action, settings) =>
    action.isKey() && settings?.travelPilot === true;
  function currentPair() {
    return contextPair(frame, now());
  }
  async function send(action, svg) {
    await renderKey(action, svgDataUrl(svg));
  }
  function liveVoice() {
    const external = voiceObserver?.();
    if (external) return external;
    return now() - voiceAt <= MAX_FRAME_AGE ? voice : "unknown";
  }
  function modeState(kind) {
    if (
      frame.offline ||
      !frame.native?.ok ||
      frame.native.threadId !== frame.focus?.id
    )
      return undefined;
    const m = modes.get(frame.focus?.id + ":" + kind);
    return m && now() - m.at < 30000 ? m.active : undefined;
  }
  async function draw(action, settings, register = true) {
    if (
      !online ||
      action.device?.isConnected === false ||
      !enabled(action, settings)
    )
      return;
    if (register) {
      syncAccount();
      visible.set(action.id, { action, settings });
    } else if (!visible.has(action.id)) return;
    motionCards.delete(action.id);
    const write = Symbol();
    displayWrites.set(action.id, write);
    function publish(view) {
      if (
        displayWrites.get(action.id) !== write ||
        !visible.has(action.id) ||
        notices.has(action.id)
      )
        return;
      displayed.set(action.id, view);
    }
    if (settings.travelUtility) {
      displayed.delete(action.id);
      const status = liveVoice();
      const toggle =
        settings.travelUtility === "voice"
          ? voiceActions?.captureToggle(status)
          : undefined;
      await send(
        action,
        utilitySvg(settings.travelUtility, {
          active: modeState(settings.travelUtility),
          voice: status,
          phase,
          dictating: !!dictation?.active,
          notice: notices.get(action.id) || "",
          pending: pendingUtilities.has(action.id),
        }),
      );
      if (
        settings.travelUtility === "voice" &&
        !pendingUtilities.has(action.id)
      )
        publish({ kind: "voice", toggle });
      return;
    }
    if (settings.travelRole === "left" || settings.travelRole === "right") {
      displayed.delete(action.id);
      const live = currentPair(),
        latched = pressed.get(action.id),
        side = settings.travelRole;
      if (
        latched &&
        !sameGesture(
          { ...latched, at: now() - HOLD_MS },
          { ...live, command: live[side], windowId: frame.native?.windowId },
          now(),
        )
      )
        latched.cancelled = true;
      const pair = latched || live;
      const view = {
        ...pair,
        command: pair[side],
        windowId: frame.native?.windowId,
      };
      await send(
        action,
        controlSvg(
          pair,
          side,
          pressed.has(action.id),
          notices.get(action.id) || "",
        ),
      );
      publish(view);
    } else {
      const index = Math.min(7, Math.max(0, Number(settings.slot || 1) - 1)),
        snapshot = frame.sessions[index];
      const native =
        now() - frame.observedAt <= MAX_FRAME_AGE && !frame.transitioning
          ? frame.native
          : undefined;
      const task = {
        ...projectTask(snapshot, native, now(), frame.offline),
        projectName: resolveProject(snapshot),
        opening: !!snapshot && frame.openingId === snapshot.id,
      };
      if (task.status === "unknown" && now() < snapshot?.runningHintUntil)
        task.status = "running";
      // Keep the key steady while a previously confirmed question is rechecked.
      // The control pair and gesture validation still see only current requests.
      if (
        (task.status === "running" ||
          task.status === "thinking" ||
          (task.status === "unknown" && snapshot?.tailLoading)) &&
        snapshot.status !== "read" &&
        requestFor.checkingQuestion?.(snapshot)
      )
        task.status = "needs-input";
      // Navigation proves selection, not the availability of action controls.
      if (
        !frame.transitioning &&
        !frame.offline &&
        frame.selection &&
        now() - frame.selection.at <= MAX_FRAME_AGE &&
        frame.selection.threadId === frame.focus?.id &&
        frame.selection.threadId === snapshot?.id
      )
        task.active = true;
      if (notices.has(action.id)) task.title = notices.get(action.id);
      if (motionStatus(task.status))
        motionCards.set(action.id, { action, task, slot: index + 1 });
      await send(action, taskSvg(task, index + 1, now()));
      publish({ snapshot, at: now() });
    }
  }
  async function drawAll() {
    if (!online) return;
    await Promise.all(
      [...visible.values()].map(({ action, settings }) =>
        draw(action, settings, false),
      ),
    );
  }
  async function animate() {
    // Animate cached card state only. One batch at a time prevents an image backlog.
    if (!online || animating || !visible.size) return;
    if (syncAccount()) return poll({ localOnly: true });
    animating = true;
    try {
      const previous = phase;
      phase = Math.floor(now() / 250) % 4;
      const jobs = [...motionCards.values()]
        .filter((v) => visible.has(v.action.id))
        .map(({ action, task, slot }) =>
          send(action, taskSvg(task, slot, now())),
        );
      if (phase !== previous && liveVoice() === "active")
        for (const { action, settings } of visible.values())
          if (settings.travelUtility === "voice")
            jobs.push(draw(action, settings, false));
      await Promise.all(jobs);
    } finally {
      animating = false;
    }
  }
  // Task data and UI-control availability are independent. A slow AX read must
  // not blank fresh local task statuses or extend the lifetime of an action.
  let dataAvailable = false,
    appOffline = false,
    nextNativeReadAt = 0;
  let nativeTarget,
    globalReadAt = -Infinity,
    healthReason,
    healthLoggedAt = -Infinity;
  let accountGeneration = online ? store.accountGeneration?.() : undefined;
  if (online) requestFor.setScope?.(store.historyScope?.());
  function syncAccount() {
    if (!online) return true;
    const current = store.accountGeneration?.();
    if (current === accountGeneration) return false;
    accountGeneration = current;
    requestFor.setScope?.(store.historyScope?.());
    resetView();
    return true;
  }
  function resetView() {
    generation++;
    observationAbort?.abort();
    frame = { sessions: [], observedAt: 0, offline: false };
    dataAvailable = false;
    readCandidate = nativeTarget = undefined;
    nextNativeReadAt = 0;
    pressed.clear();
    utilityPresses.clear();
    displayed.clear();
    displayWrites.clear();
    modes.clear();
    motionCards.clear();
    notices.clear();
    liveInput.update([], [], false);
    resolveProject = makeProjectResolver();
  }
  function setOnline(next) {
    if (next === online) return;
    online = next;
    if (!online) {
      accountGeneration = undefined;
      requestFor.setScope?.(undefined);
      resetView();
      return;
    }
    syncAccount();
    void poll().catch(() => logger.warn("Task refresh unavailable"));
  }
  function controlHealth(native) {
    const reason = native.ok
      ? "ready"
      : [
            "helper-timeout",
            "helper-unavailable",
            "no-focus",
            "accessibility",
            "offline",
            "control-failed",
          ].includes(native.reason)
        ? native.reason
        : "unverified";
    if (reason !== healthReason || now() - healthLoggedAt >= 60000) {
      if (reason !== "ready")
        logger.warn(
          "Travel UI controls unavailable: " +
            reason +
            "; task status uses local data",
        );
      else if (healthReason && healthReason !== "ready")
        logger.info("Travel UI controls recovered");
      healthLoggedAt = now();
    }
    healthReason = reason;
  }
  async function readControl(command, id, options) {
    try {
      return (
        (await call(command, id, undefined, undefined, options)) || {
          ok: false,
          reason: "helper-unavailable",
        }
      );
    } catch {
      return { ok: false, reason: "helper-unavailable" };
    }
  }
  async function poll({ localOnly = false } = {}) {
    if (!online) return;
    syncAccount();
    if (!visible.size) {
      liveInput.update([]);
      return;
    }
    try {
      const recent = store.sessions(8),
        focused = store.focusedThread();
      if (syncAccount()) return drawAll();
      const sessions = recent.map(withRequest),
        focus = withRequest(focused);
      liveInput.update(
        [...sessions.map((task) => task.id), focus?.id],
        [...sessions, focus],
        !busy && !localOnly && !appOffline,
      );
      if (frame.focus?.id !== focus?.id) {
        generation++;
        readCandidate = undefined;
        nextNativeReadAt = 0;
      }
      frame = {
        ...frame,
        sessions,
        focus,
        request: focus?.pendingRequest,
        selection:
          frame.selection?.threadId === focus?.id ? frame.selection : undefined,
        native: frame.native?.threadId === focus?.id ? frame.native : undefined,
        offline: appOffline,
      };
      if (!dataAvailable && healthReason === "data-unavailable")
        logger.info("Travel task data recovered");
      dataAvailable = true;
    } catch {
      syncAccount();
      liveInput.update([], [], false);
      if (dataAvailable) generation++;
      dataAvailable = false;
      readCandidate = undefined;
      frame = { ...frame, native: undefined, offline: true };
      if (healthReason !== "data-unavailable")
        logger.warn("Travel task data unavailable");
      healthReason = "data-unavailable";
      await drawAll();
      return;
    }
    // A key press has priority over background Accessibility observation.
    // Local cards may refresh, but no new helper competes with navigation.
    if (busy || localOnly) {
      await drawAll();
      return;
    }
    // Refresh local data even while an earlier native read is still in flight.
    if (
      pollPromise ||
      (nativeTarget === frame.focus?.id && now() < nextNativeReadAt)
    ) {
      await drawAll();
      return pollPromise;
    }
    const gen = generation,
      focus = frame.focus,
      controller = new AbortController();
    observationAbort = controller;
    nativeTarget = focus?.id;
    pollPromise = (async () => {
      await drawAll();
      if (controller.signal.aborted || gen !== generation) return;
      const native = await readControl("read", focus?.id || "", {
        signal: controller.signal,
      });
      if (!online || controller.signal.aborted) return;
      if (syncAccount()) return drawAll();
      if (gen !== generation || !dataAvailable || frame.focus?.id !== focus?.id)
        return;
      const observedAt = now();
      if (typeof native.appRunning === "boolean")
        appOffline = !native.appRunning;
      controlHealth(native);
      nextNativeReadAt = native.ok ? 0 : now() + 3000;
      let ui = native.ui;
      if (ui?.voice && ui.voice !== "unknown") {
        voice = ui.voice;
        voiceAt = now();
      }
      for (const kind of ["fast", "plan"]) {
        if (
          native.ok &&
          native.threadId === focus?.id &&
          typeof ui?.[kind] === "boolean"
        )
          modes.set(focus.id + ":" + kind, { active: ui[kind], at: now() });
      }
      // Failure replaces the previous native observation, revoking its tokens.
      frame = { ...frame, native, observedAt, offline: appOffline };
      const current = frame.focus;
      if (
        native.ok &&
        native.threadId === current?.id &&
        native.kind === "idle" &&
        current?.status === "unread" &&
        current.completedAt > 0
      ) {
        const key = current.id + ":" + current.completedAt;
        if (readCandidate?.key === key && now() - readCandidate.at >= 2000) {
          ledger.record(current, store);
          frame.sessions = store.sessions(8).map(withRequest);
          frame.focus = withRequest(store.focusedThread());
          if (syncAccount()) return drawAll();
          frame.request = frame.focus?.pendingRequest;
        } else if (readCandidate?.key !== key)
          readCandidate = { key, at: now() };
      } else readCandidate = undefined;
      await drawAll();
      const externalVoice = voiceObserver?.();
      if (
        (!ui?.voice || ui.voice === "unknown") &&
        (!externalVoice || externalVoice === "unknown") &&
        now() - globalReadAt >= 4500
      ) {
        if (controller.signal.aborted || gen !== generation) return;
        globalReadAt = now();
        const global = await readControl("globals", "current", {
          signal: controller.signal,
        });
        if (
          gen !== generation ||
          !dataAvailable ||
          frame.focus?.id !== focus?.id
        )
          return;
        if (global.ok && global.voice && global.voice !== "unknown") {
          voice = global.voice;
          voiceAt = now();
        }
        if (typeof global.appRunning === "boolean") {
          appOffline = !global.appRunning;
          frame = { ...frame, offline: appOffline };
          if (appOffline) frame.native = undefined;
        }
        await drawAll();
      }
    })()
      .catch(() => {
        if (gen !== generation || controller.signal.aborted) return;
        // Rendering/ledger failures are not evidence that Codex went offline.
        frame = { ...frame, native: undefined };
        readCandidate = undefined;
        logger.warn("Travel UI refresh failed");
      })
      .finally(() => {
        pollPromise = undefined;
        if (observationAbort === controller) observationAbort = undefined;
      });
    return pollPromise;
  }
  async function notice(action, text) {
    notices.set(action.id, text);
    await draw(action, visible.get(action.id)?.settings);
    setTimeout(() => {
      notices.delete(action.id);
      void drawAll();
    }, 4500).unref?.();
  }
  async function navigate(id, timing = {}) {
    const account = accountGeneration;
    function verifyAccount() {
      if (syncAccount() || account !== accountGeneration)
        throw new Error("Task account changed");
    }
    const startedAt = monotonicNow();
    // Supersede the observation and wait only for its process to stop.
    generation++;
    frame.native = undefined;
    frame.selection = undefined;
    readCandidate = undefined;
    observationAbort?.abort();
    if (pollPromise) await pollPromise;
    verifyAccount();
    const navigationAt = monotonicNow();
    timing.waitMs = navigationAt - startedAt;
    const opened = await readControl("navigate", id);
    verifyAccount();
    timing.navigationMs = monotonicNow() - navigationAt;
    if (
      opened.ok === false &&
      opened.dispatched === true &&
      opened.reason === "focus-unavailable" &&
      opened.threadId === id
    ) {
      // Dispatch is not selection proof. No ledger write or control authority.
      timing.confirmed = false;
      appOffline = false;
      return timing;
    }
    if (!opened.ok || opened.threadId !== id || !opened.windowId) {
      const reason = [
        "dispatch-timeout",
        "rejected",
        "invalid",
        "helper-timeout",
        "accessibility",
      ].includes(opened.reason)
        ? opened.reason
        : "unverified";
      logger.warn("Travel navigation rejected: " + reason);
      throw new Error("Task navigation was not confirmed");
    }
    timing.confirmed = true;
    frame.selection = { threadId: id, windowId: opened.windowId, at: now() };
    appOffline = false;
    nextNativeReadAt = 0;
    return timing;
  }
  async function chooseTask(snapshot, action) {
    if (busy) return;
    const startedAt = monotonicNow();
    let timing = {},
      confirmedAt,
      success = false;
    busy = true;
    liveInput.pause?.();
    generation++;
    frame.transitioning = true;
    frame.openingId = snapshot?.id;
    frame.native = undefined;
    frame.selection = undefined;
    pressed.clear();
    // Enqueue press feedback without holding navigation behind image transport.
    const feedback = drawAll().catch(() =>
      logger.warn("Travel press feedback failed"),
    );
    try {
      if (snapshot) {
        await navigate(snapshot.id, timing);
        confirmedAt = monotonicNow();
        if (timing.confirmed) ledger.record(snapshot, store);
      } else await openNewChat(store.latestThread()?.cwd);
      store.invalidate();
      success = true;
    } catch {
      await notice(action, "OPEN CODEX");
      logger.warn("Travel pilot task selection failed");
    } finally {
      generation++;
      frame.transitioning = false;
      frame.openingId = undefined;
      // Keep new presses blocked until the confirmed display is enqueued.
      try {
        await feedback;
        await poll({ localOnly: true });
      } catch {
        logger.warn("Travel confirmed display refresh failed");
      } finally {
        busy = false;
      }
      const displayedAt = monotonicNow();
      logger.info(
        "Travel navigation timing: " +
          "outcome=" +
          (success
            ? timing.confirmed === false
              ? "dispatched-unverified"
              : "confirmed"
            : "failed") +
          " waitMs=" +
          Math.round(timing?.waitMs || 0) +
          " navigationMs=" +
          Math.round(timing?.navigationMs || 0) +
          " displayMs=" +
          Math.round(
            confirmedAt === undefined ? 0 : displayedAt - confirmedAt,
          ) +
          " totalMs=" +
          Math.round(displayedAt - startedAt),
      );
      // Local cards/SEEN are already current; conversation controls follow.
      void poll().catch(() => logger.warn("Travel background refresh failed"));
    }
  }
  async function utilityDown(event) {
    const { action, payload } = event,
      kind = payload.settings.travelUtility;
    if (utilityPresses.has(action.id) || pendingUtilities.has(action.id))
      return;
    const shown = displayed.get(action.id);
    if (kind === "voice" && shown?.kind !== "voice") return;
    utilityPresses.set(action.id, {
      kind,
      threadId: frame.focus?.id,
      toggle: shown?.toggle,
    });
    if (kind !== "dictate") return;
    if (dictation) {
      await notice(action, "BUSY");
      return;
    }
    const held = { actionId: action.id, active: false };
    dictation = held;
    held.promise = (async () => {
      try {
        if (!frame.focus?.id) throw new Error("No task");
        await deps.startDictation(frame.focus.id);
        held.active = true;
        await drawAll();
      } catch (e) {
        logger.warn("Travel dictation failed");
        await notice(action, "OPEN TASK");
      }
    })();
    await held.promise;
  }
  async function finishDictation(action) {
    const held = dictation;
    if (!held || held.actionId !== action.id) return;
    await held.promise;
    try {
      await deps.endDictation();
    } catch (e) {
      logger.warn("Travel dictation release failed");
      await action.showAlert();
    } finally {
      dictation = undefined;
      await drawAll();
    }
  }
  async function utilityUp(event) {
    const { action, payload } = event,
      kind = payload.settings.travelUtility,
      start = utilityPresses.get(action.id);
    utilityPresses.delete(action.id);
    if (kind === "dictate") {
      await finishDictation(action);
      return;
    }
    if (start?.kind !== kind || pendingUtilities.has(action.id)) return;
    const binding = visible.get(action.id),
      account = accountGeneration;
    if (!binding || binding.settings.travelUtility !== kind) return;
    generation++;
    pendingUtilities.add(action.id);
    try {
      await drawAll();
      if (
        binding !== visible.get(action.id) ||
        syncAccount() ||
        account !== accountGeneration
      )
        return;
      if (kind === "voice") {
        const result = await voiceActions?.performToggle(start.toggle);
        if (!result?.ok) throw new Error("Unverified Voice");
      } else {
        if (!start.threadId || start.threadId !== store.focusedThread()?.id)
          throw new Error("Target changed");
        const result = await executeCommand(
          commands.find((c) => c.id === kind),
          start.threadId,
        );
        if (typeof result?.active === "boolean")
          modes.set(start.threadId + ":" + kind, {
            active: result.active,
            at: now(),
          });
      }
    } catch (e) {
      logger.warn("Travel utility failed");
      await notice(action, kind === "voice" ? "CHECK CODEX" : "OPEN TASK");
      await action.showAlert();
    } finally {
      generation++;
      pendingUtilities.delete(action.id);
      store.invalidate();
      if (pollPromise) await pollPromise;
      await poll();
      await drawAll();
    }
  }
  async function down(event) {
    if (syncAccount()) return poll({ localOnly: true });
    const { action, payload } = event,
      settings = payload.settings;
    if (settings.travelUtility) return utilityDown(event);
    if (settings.travelRole !== "left" && settings.travelRole !== "right") {
      const snapshot = displayed.get(action.id)?.snapshot;
      if (!displayed.has(action.id)) {
        await action.showAlert();
        return;
      }
      await chooseTask(snapshot, action);
      return;
    }
    if (busy) return;
    const view = displayed.get(action.id);
    if (!view?.command || view.command.operation === "none") {
      await notice(action, "SELECT TASK");
      return;
    }
    if (
      view.command.operation === "native" &&
      now() - frame.observedAt > MAX_FRAME_AGE
    ) {
      await notice(action, "CHECKING");
      void poll();
      return;
    }
    pressed.set(action.id, { ...view, at: now() });
    await draw(action, settings);
  }
  async function up(event) {
    const { action, payload } = event,
      settings = payload.settings;
    if (syncAccount() && settings.travelUtility !== "dictate")
      return poll({ localOnly: true });
    if (settings.travelUtility) return utilityUp(event);
    if (!settings.travelRole) return;
    const start = pressed.get(action.id);
    pressed.delete(action.id);
    if (!start || busy) return;
    if (!displayed.get(action.id)?.command) {
      await notice(action, "CHECK TASK");
      return;
    }
    const pair = currentPair(),
      current = {
        ...pair,
        command: pair[settings.travelRole],
        windowId: frame.native?.windowId,
      };
    if (!sameGesture(start, current, now())) {
      await notice(
        action,
        start.command.hold && now() - start.at < HOLD_MS
          ? "HOLD 0.8s"
          : "CHANGED",
      );
      return;
    }
    busy = true;
    liveInput.pause?.();
    try {
      if (start.command.operation === "native") {
        // Native preflight rechecks the task/window and the exact control token
        // immediately before its AX press. Never replay a changed request.
        const result = await call(
          "act",
          start.threadId,
          start.command.action,
          start.command.token,
        );
        if (!result.ok) throw new Error(result.reason || "Control unavailable");
        await action.showOk();
      } else if (start.command.operation === "open") {
        await navigate(start.threadId);
      } else if (start.command.operation === "review") {
        // The command bridge also requires the same foreground task.
        await executeCommand(
          commands.find((c) => c.id === "review-panel"),
          start.threadId,
        );
      } else if (start.command.operation === "refresh") store.invalidate();
    } catch (error) {
      logger.warn("Travel pilot action cancelled");
      await notice(action, "CHECK TASK");
      await action.showAlert();
    } finally {
      busy = false;
      generation++;
      store.invalidate();
      if (pollPromise) await pollPromise;
      await poll();
      await drawAll();
    }
  }
  function wrapHandler(owner, name, fn) {
    const original = owner[name];
    owner[name] = async function (event) {
      if (name === "onWillAppear" && event.action.isKey()) {
        const migration = settingsTargets[event.action.id.toLowerCase()];
        if (migration) {
          const settings = { ...event.payload.settings, ...migration };
          if (
            Object.entries(migration).some(
              ([k, v]) => event.payload.settings[k] !== v,
            )
          ) {
            await event.action.setSettings(settings);
            logger.info("Travel pilot migrated settings");
          }
          event = { ...event, payload: { ...event.payload, settings } };
        }
      }
      if (enabled(event.action, event.payload?.settings)) return fn(event);
      return original?.call(this, event);
    };
  }
  for (const owner of [workdesk, agentStatus, deps.commandHandler].filter(
    Boolean,
  )) {
    const originalDraw = owner.draw;
    owner.draw = async function (action, settings) {
      const s = settings?.travelPilot ? settings : await action.getSettings();
      if (enabled(action, s)) return draw(action, s);
      return originalDraw?.call(this, action, settings);
    };
    wrapHandler(owner, "onWillAppear", async (e) => {
      await draw(e.action, e.payload.settings);
      logger.info("Travel pilot ready");
      void poll();
    });
    wrapHandler(owner, "onDidReceiveSettings", async (e) => {
      pressed.delete(e.action.id);
      utilityPresses.delete(e.action.id);
      displayed.delete(e.action.id);
      await draw(e.action, e.payload.settings);
      void poll();
    });
    wrapHandler(owner, "onKeyDown", down);
    wrapHandler(owner, "onKeyUp", up);
    const oldDisappear = owner.onWillDisappear;
    owner.onWillDisappear = async function (e) {
      visible.delete(e.action.id);
      if (!visible.size) liveInput.update([]);
      motionCards.delete(e.action.id);
      pressed.delete(e.action.id);
      displayWrites.delete(e.action.id);
      displayed.delete(e.action.id);
      notices.delete(e.action.id);
      utilityPresses.delete(e.action.id);
      if (e.payload?.settings?.travelUtility === "dictate") {
        await finishDictation(e.action);
        return;
      }
      return oldDisappear?.call(this, e);
    };
  }
  return {
    start() {
      if (timer) return;
      timer = setInterval(() => void poll(), 1500);
      timer.unref?.();
      animationTimer = setInterval(
        () =>
          void animate().catch((e) =>
            logger.warn("Travel animation frame failed"),
          ),
        MOTION_INTERVAL_MS,
      );
      animationTimer.unref?.();
      void poll();
      logger.info("Travel pilot v2 active (Travel settings only)");
    },
    stop() {
      liveInput.stop();
      clearInterval(timer);
      clearInterval(animationTimer);
      timer = undefined;
      generation++;
      observationAbort?.abort();
      requestFor.clear?.();
      pressed.clear();
      utilityPresses.clear();
      if (dictation)
        void finishDictation({
          id: dictation.actionId,
          showAlert: async () => {},
        });
      displayed.clear();
      displayWrites.clear();
      visible.clear();
      motionCards.clear();
    },
    poll,
    setOnline,
    animate,
    setVoiceObserver(observer, controls) {
      voiceObserver = observer;
      voiceActions = controls;
    },
    // Dependency-injected controller supports deterministic event tests.
    presentation() {
      return {
        voice: liveVoice(),
        fast: modeState("fast"),
        plan: modeState("plan"),
        dictating: !!dictation?.active,
      };
    },
    inspect() {
      syncAccount();
      return {
        frame,
        visible: visible.size,
        pressed: pressed.size,
        accountGeneration,
      };
    },
  };
}
