import { Worker } from "node:worker_threads";
import { historyRevision, sameVersion, grew } from "./travel-requests.mjs";

function launch() {
  const thread = new Worker(new URL("./history-worker.mjs", import.meta.url), {
    execArgv: [],
  });
  return thread;
}

// Keep the SDK loop on a synchronous, revision-checked view. The worker owns
// the slow reads and JSON parsing. Neither side persists a task or a cursor.
export function createBackgroundReader({
  onChange,
  startWorker = launch,
  now = () => performance.now(),
} = {}) {
  const views = new Map();
  let worker,
    scope,
    owner,
    sequence = 0,
    retryAt = 0;

  function dropWorker() {
    const old = worker;
    worker = undefined;
    views.clear();
    if (old) void old.terminate().catch(() => {});
  }
  function failed() {
    dropWorker();
    retryAt = now() + 5000;
  }
  function getWorker() {
    if (worker) return worker;
    const thread = startWorker();
    worker = thread;
    const lost = () => {
      if (thread === worker) failed();
    };
    thread.on("exit", lost);
    thread.on("error", lost);
    thread.on("message", ({ id, token, snapshot }) => {
      const view = views.get(id);
      // A late worker reply cannot cross an account change, a pause, or
      // an append. The next lookup checks the file on disk again.
      if (thread !== worker || !scope || !view || token !== view.token) return;
      if (view.dirty) {
        // Several appends during one large replay need only one follow-up.
        send(id, view);
        return;
      }
      view.pending = false;
      if (!snapshot || !sameVersion(view.version, snapshot.version)) {
        views.delete(id);
        return;
      }
      const redraw = view.hint !== undefined || !!snapshot.result;
      view.result = snapshot.result;
      view.hint = undefined;
      if (redraw)
        void Promise.resolve()
          .then(onChange)
          .catch(() => {});
    });
    thread.unref();
    return thread;
  }
  function send(id, view) {
    view.token = ++sequence;
    view.pending = true;
    view.dirty = false;
    try {
      getWorker().postMessage({
        id,
        rolloutPath: view.path,
        token: view.token,
      });
    } catch {
      failed();
    }
  }
  function lookup(task) {
    if (!scope || !task?.id || !task.rolloutPath || now() < retryAt) return;
    const { id, rolloutPath } = task;
    let version;
    try {
      version = historyRevision(rolloutPath);
    } catch {
      views.delete(id);
      return;
    }
    const last = views.get(id);
    views.delete(id);
    if (last?.path === rolloutPath && sameVersion(last.version, version)) {
      views.set(id, last);
      return last.result;
    }
    const hint =
      last?.path === rolloutPath && grew(last.version, version)
        ? (last.hint ?? (last.result?.kind === "question" ? now() : undefined))
        : undefined;
    const view = { path: rolloutPath, version, hint };
    views.set(id, view);
    if (views.size > 32) views.delete(views.keys().next().value);
    if (last?.pending) {
      view.pending = true;
      view.token = last.token;
      view.dirty = true;
    } else send(id, view);
  }
  // The key may keep its old label briefly. No action gets that old request.
  lookup.checkingQuestion = (task) => {
    const view = views.get(task?.id);
    if (view?.hint === undefined || view.path !== task.rolloutPath)
      return false;
    const age = now() - view.hint;
    if (age < 0 || age >= 3000) return false;
    try {
      const current = historyRevision(view.path);
      return sameVersion(view.version, current) || grew(view.version, current);
    } catch {
      return false;
    }
  };
  lookup.setScope = (next) => {
    views.clear();
    scope = next;
    if (!next) {
      // Quarantine the cursor until the same verified owner returns.
      try {
        worker?.postMessage({ pause: true });
      } catch {
        failed();
      }
    } else {
      if (owner !== next) dropWorker();
      owner = next;
    }
  };
  lookup.clear = () => {
    scope = owner = undefined;
    dropWorker();
  };
  return lookup;
}
