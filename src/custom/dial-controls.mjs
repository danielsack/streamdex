// Device I/O stays independent of Codex observation and display transport.
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const limits = {
  brightness: [0, 100],
  temperature: [143, 344],
  volume: [0, 100],
};
export function createDialControls({
  lightCount,
  lightRequest,
  readAudio,
  writeAudio,
  onChange = () => {},
  onTiming = () => {},
  now = Date.now,
  batchMs = 35,
  maxAgeMs = 1500,
  cacheMs = 800,
  schedule = setTimeout,
  unschedule = clearTimeout,
}) {
  let stopped = false;
  const resources = [
    ...Array.from({ length: lightCount }, (_, i) => ({
      name: `light-${i + 1}`,
      read: () => lightRequest(i),
      write: (patch) => lightRequest(i, patch),
    })),
    { name: "volume", read: readAudio, write: writeAudio },
  ].map((io) => ({
    ...io,
    value: undefined,
    at: -Infinity,
    available: false,
    pending: [],
    busy: false,
    writing: false,
    timer: undefined,
  }));
  const emit = () => {
    if (!stopped) onChange();
  };
  function settle(ops, result) {
    for (const op of ops) op.resolve(result);
  }
  function prune(r, cancelledOwner) {
    // Classify each turn once, even when the clock crosses the expiry boundary.
    const time = now();
    r.pending = r.pending.filter((op) => {
      if (stopped || op.owner === cancelledOwner)
        op.resolve({ ok: false, reason: "inactive" });
      else if (time < op.at || time - op.at > maxAgeMs)
        op.resolve({ ok: false, reason: "expired" });
      else return true;
      return false;
    });
  }
  function validate(r, value) {
    const audio = r.name === "volume";
    const fields = audio ? ["volume"] : ["brightness", "temperature"];
    if (
      !value ||
      fields.some(
        (k) =>
          !Number.isFinite(value[k]) ||
          value[k] < limits[k][0] ||
          value[k] > limits[k][1],
      ) ||
      (audio ? typeof value.muted !== "boolean" : ![0, 1].includes(value.on))
    )
      throw Error("Invalid control state");
    return { ...value };
  }
  function accept(r, value) {
    r.value = validate(r, value);
    r.at = now();
    r.available = true;
  }
  function arm(r) {
    prune(r);
    if (stopped || r.busy || r.timer !== undefined || !r.pending.length) return;
    r.timer = schedule(() => {
      r.timer = undefined;
      void drain(r);
    }, batchMs);
  }
  async function drain(r) {
    prune(r);
    if (stopped || r.busy || !r.pending.length) return;
    r.busy = true;
    let ops = [],
      sent = false,
      started = now(),
      writeAt = started;
    try {
      if (!r.available || now() - r.at > cacheMs) accept(r, await r.read());
      // A read may outlive the gesture or the profile that received it.
      prune(r);
      if (stopped || !r.pending.length) return;
      // A press is an ordering barrier; combine adjacent turns only.
      const first = r.pending[0];
      const barrier = r.pending.findIndex((op) => op.kind === "toggle");
      const count =
        first.kind === "toggle" ? 1 : barrier < 0 ? r.pending.length : barrier;
      ops = r.pending.splice(0, count);
      let target = { ...r.value };
      const patch = {};
      for (const op of ops) {
        if (op.kind === "toggle")
          target[op.field] =
            op.field === "on" ? (target.on ? 0 : 1) : !target[op.field];
        else
          target[op.field] = clamp(
            target[op.field] + op.amount,
            ...limits[op.field],
          );
        patch[op.field] = target[op.field];
      }
      const changed = Object.keys(patch).some(
        (key) => patch[key] !== r.value[key],
      );
      writeAt = now();
      if (changed) {
        r.writing = true;
        sent = true;
        emit();
        accept(r, await r.write(patch));
        if (Object.keys(patch).some((key) => r.value[key] !== patch[key]))
          throw Error("Control change not confirmed");
      }
      settle(ops, { ok: true, unchanged: !changed });
      onTiming({
        control: r.name,
        events: ops.length,
        outcome: "confirmed",
        waitMs: writeAt - ops[0].at,
        ioMs: now() - writeAt,
        totalMs: now() - ops[0].at,
      });
    } catch {
      // Timeout may mean an applied write whose response was lost. Never replay it.
      r.available = false;
      r.at = -Infinity;
      settle([...ops, ...r.pending.splice(0)], {
        ok: false,
        reason: "unavailable",
      });
      onTiming({
        control: r.name,
        events: ops.length,
        outcome: "unavailable",
        waitMs: writeAt - started,
        ioMs: now() - writeAt,
        totalMs: now() - started,
        sent,
      });
    } finally {
      r.busy = false;
      r.writing = false;
      emit();
      arm(r);
    }
  }
  function submit(index, operation, owner) {
    const r = resources[index];
    if (stopped || !r || !owner)
      return Promise.resolve({ ok: false, reason: "inactive" });
    prune(r);
    if (r.pending.length >= 128)
      return Promise.resolve({ ok: false, reason: "busy" });
    const result = new Promise((resolve) =>
      r.pending.push({
        ...operation,
        owner,
        at: now(),
        resolve,
      }),
    );
    emit();
    arm(r);
    return result;
  }
  async function refresh(r) {
    if (stopped || r.busy || r.pending.length || r.timer !== undefined) return;
    r.busy = true;
    try {
      accept(r, await r.read());
    } catch {
      r.available = false;
      r.at = -Infinity;
    } finally {
      r.busy = false;
      emit();
      arm(r);
    }
  }
  return {
    view: () =>
      resources.map((r) => ({
        value: r.value && { ...r.value },
        available: r.available,
        pending: r.writing || r.pending.length > 0,
      })),
    poll: () => Promise.all(resources.map(refresh)),
    rotate(column, ticks, owner) {
      if (!Number.isFinite(ticks) || ticks === 0)
        return Promise.resolve({ ok: true });
      ticks = clamp(Math.trunc(ticks), -20, 20);
      if (column < 2)
        return column < lightCount
          ? submit(
              column,
              { kind: "step", field: "brightness", amount: ticks * 2 },
              owner,
            )
          : Promise.resolve({ ok: true });
      if (column === 2)
        return Promise.all(
          Array.from({ length: lightCount }, (_, i) =>
            submit(
              i,
              { kind: "step", field: "temperature", amount: -ticks * 3 },
              owner,
            ),
          ),
        ).then((results) => ({
          ok: results.every((r) => r.ok),
          reason: results.find((r) => !r.ok)
            ? results.some((r) => r.ok)
              ? "partial"
              : results[0]?.reason
            : undefined,
        }));
      return submit(
        lightCount,
        { kind: "step", field: "volume", amount: ticks * 2 },
        owner,
      );
    },
    press(column, owner) {
      if (column === 2 || (column < 2 && column >= lightCount))
        return Promise.resolve({ ok: true });
      return submit(
        column < 2 ? column : lightCount,
        { kind: "toggle", field: column < 2 ? "on" : "muted" },
        owner,
      );
    },
    cancel(owner) {
      // Even during a slow read, unsent gestures are still in pending.
      for (const r of resources) prune(r, owner);
      emit();
    },
    stop() {
      stopped = true;
      for (const r of resources) {
        if (r.timer !== undefined) unschedule(r.timer);
        r.timer = undefined;
        prune(r);
      }
    },
  };
}

export function dialValues(states, lightCount) {
  const labels = [0, 1].map((i) =>
    i >= lightCount
      ? "Unassigned"
      : !states[i]?.available
        ? `Light ${i + 1} offline`
        : `Light ${i + 1} · ${states[i].value.on ? states[i].value.brightness + "%" : "OFF"}${states[i].pending ? " …" : ""}`,
  );
  const configured = states.slice(0, lightCount),
    online = configured.filter((s) => s.available);
  const kelvin = (s) => Math.round(1e6 / s.value.temperature);
  let temperature = "Lights offline";
  if (online.length) {
    const same = online.every(
      (s) => s.value.temperature === online[0].value.temperature,
    );
    temperature =
      online.length < lightCount
        ? `${kelvin(online[0])} K · partial`
        : !same
          ? "Lights · mixed"
          : `${lightCount === 2 ? "Both" : "Light"} · ${kelvin(online[0])} K`;
    if (same && online.length === lightCount) {
      if (online[0].value.temperature === 344) temperature += " · warmest";
      if (online[0].value.temperature === 143) temperature += " · coolest";
    }
    if (configured.some((s) => s.pending)) temperature += " …";
  }
  labels.push(temperature);
  const audio = states[lightCount];
  labels.push(
    audio?.available
      ? `Volume · ${audio.value.muted ? "MUTED" : audio.value.volume + "%"}${audio.pending ? " …" : ""}`
      : "Volume unavailable",
  );
  return labels;
}
