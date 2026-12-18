import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  cpSync,
  chmodSync,
  readdirSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
const tool = resolve("streamdex-setup");
test("installer verifies integrity, repeats safely, upgrades with backup, and rolls back without touching unrelated setup", () => {
  const dir = mkdtempSync(join(tmpdir(), "streamdex-install-"));
  try {
    writeFileSync(join(dir, ".streamdex-test-root"), "fixture");
    const base = join(dir, "Library/Application Support"),
      deck = join(base, "com.elgato.StreamDeck"),
      other = join(deck, "Plugins/other.sdPlugin");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "keep"), "unchanged");
    const call = (cmd, extra = []) => {
      const r = spawnSync(tool, [cmd, "--test-root", dir, ...extra], {
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return r.stdout;
    };
    assert.match(call("inspect"), /"changesMade" : false/);
    call("install");
    call("verify");
    assert.match(call("install"), /No profiles or settings changed/);
    assert.equal(readFileSync(join(other, "keep"), "utf8"), "unchanged");
    call("rollback");
    assert.equal(
      existsSync(join(deck, "Plugins/io.streamdex.plugin.sdPlugin")),
      false,
    );
    assert.equal(readFileSync(join(other, "keep"), "utf8"), "unchanged");
    const installed = join(deck, "Plugins/io.streamdex.plugin.sdPlugin");
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, "previous"), "prior build");
    call("install", ["--light", "demo-light.local"]);
    call("verify");
    call("rollback");
    assert.equal(
      readFileSync(join(installed, "previous"), "utf8"),
      "prior build",
    );
    assert.equal(readFileSync(join(other, "keep"), "utf8"), "unchanged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("installer refuses unmarked test roots and invalid lighting hosts", () => {
  const r = spawnSync(tool, ["install", "--test-root", "/tmp"], {
    encoding: "utf8",
  });
  assert.notEqual(r.status, 0);
  const invalid = spawnSync(tool, ["install", "--light", "bad/host"], {
    encoding: "utf8",
  });
  assert.notEqual(invalid.status, 0);
});

test("tampered prebuilt files fail installation before any local settings change", () => {
  const dir = mkdtempSync(join(tmpdir(), "streamdex-integrity-"));
  try {
    const kit = join(dir, "kit"),
      home = join(dir, "home");
    mkdirSync(kit);
    mkdirSync(home);
    writeFileSync(join(home, ".streamdex-test-root"), "fixture");
    for (const f of [
      "streamdex-setup",
      "payload.json",
      "io.streamdex.plugin.streamDeckPlugin",
      "io.streamdex.plugin.sdPlugin",
    ])
      cpSync(resolve(f), join(kit, f), { recursive: true });
    writeFileSync(
      join(kit, "io.streamdex.plugin.sdPlugin/bin/plugin.js"),
      "tampered",
    );
    const result = spawnSync(
      join(kit, "streamdex-setup"),
      ["install", "--test-root", home],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /integrity check failed/);
    assert.equal(
      existsSync(
        join(home, "Library/Application Support/Streamdex/install.json"),
      ),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const identity = "io.streamdex.plugin";
const pluginName = identity + ".sdPlugin";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "streamdex-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, ".streamdex-test-root"), "fixture");
  const support = join(dir, "Library/Application Support");
  const deck = join(support, "com.elgato.StreamDeck");
  const state = join(support, "Streamdex");
  const profiles = join(deck, "ProfilesV3");
  const installed = join(deck, "Plugins", pluginName);
  const config = join(state, "config.json");
  const receipt = join(state, "install.json");
  const backup = () =>
    join(state, "backups", JSON.parse(readFileSync(receipt, "utf8")).backup);
  const run = (cmd, extra = [], binary = tool) =>
    spawnSync(binary, [cmd, "--test-root", dir, ...extra], {
      encoding: "utf8",
    });
  const call = (cmd, extra) => {
    const r = run(cmd, extra);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  function profile(name, value) {
    const path = join(profiles, name + ".sdProfile");
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, "manifest.json"),
      JSON.stringify({
        InstalledByPluginUUID: identity,
        PreconfiguredName: "streamdex-plus",
      }),
    );
    const file = join(path, "settings.txt");
    writeFileSync(file, value);
    return file;
  }
  return {
    dir,
    state,
    profiles,
    installed,
    config,
    receipt,
    backup,
    run,
    call,
    profile,
  };
}

test("rollback checks the entire backup before replacing anything", (t) => {
  const f = fixture(t);
  const original = f.profile("before", "old");
  mkdirSync(f.installed, { recursive: true });
  writeFileSync(join(f.installed, "prior"), "old");
  f.call("install");
  writeFileSync(original, "installed");
  f.call("verify");
  const saved = join(f.backup(), "profiles/before.sdProfile/settings.txt");
  for (const bad of ["missing", "corrupt", "linked"]) {
    if (bad === "corrupt") writeFileSync(saved, "different");
    else {
      rmSync(saved);
      if (bad === "linked") symlinkSync(original, saved);
    }
    assert.notEqual(f.run("rollback").status, 0);
    assert.equal(readFileSync(original, "utf8"), "installed");
    assert.ok(existsSync(join(f.installed, "manifest.json")));
    assert.ok(existsSync(f.receipt));
    assert.ok(existsSync(f.config));
  }
});

test("rollback preserves new and edited profiles, including after a repeated verification", (t) => {
  const f = fixture(t);
  const old = f.profile("existing", "original");
  const changed = f.profile("changed", "original");
  f.call("install");
  f.profile("existing", "installed");
  f.profile("changed", "installed");
  const stock = f.profile("stock", "installed");
  f.call("verify");
  const extra = f.profile("added", "personalized");
  writeFileSync(changed, "new settings");
  f.call("verify");
  f.call("rollback");
  assert.equal(readFileSync(old, "utf8"), "original");
  assert.equal(readFileSync(changed, "utf8"), "new settings");
  assert.equal(readFileSync(extra, "utf8"), "personalized");
  assert.ok(!existsSync(stock));
  assert.ok(!existsSync(f.receipt));
  assert.ok(readdirSync(join(f.state, "recovery")).length);
});

test(
  "an interrupted restore reverses earlier moves and can be retried",
  {
    skip: process.getuid?.() === 0 || process.platform !== "darwin",
  },
  (t) => {
    const f = fixture(t);
    const original = f.profile("sample", "original");
    f.call("install");
    writeFileSync(original, "installed");
    f.call("verify");
    // A read-only profile directory prevents the final atomic swap.
    chmodSync(f.profiles, 0o500);
    try {
      assert.match(f.run("rollback").stderr, /Current files preserved/);
      assert.equal(readFileSync(original, "utf8"), "installed");
      assert.ok(existsSync(join(f.installed, "manifest.json")));
      assert.ok(existsSync(f.config));
      assert.ok(existsSync(f.receipt));
    } finally {
      chmodSync(f.profiles, 0o700);
    }
    f.call("rollback");
    assert.equal(readFileSync(original, "utf8"), "original");
    assert.ok(!existsSync(f.installed));
  },
);

test("legacy backups without hashes are preserved for manual recovery", (t) => {
  const f = fixture(t);
  f.call("install");
  const record = JSON.parse(readFileSync(f.receipt, "utf8"));
  delete record.backupHash;
  writeFileSync(f.receipt, JSON.stringify(record));
  assert.match(f.run("rollback").stderr, /manual recovery/);
  assert.ok(existsSync(f.backup()));
  assert.ok(existsSync(f.installed));
});

test("state, receipts, and backup copies are private and redirected paths are refused", (t) => {
  const f = fixture(t);
  mkdirSync(f.state, { recursive: true });
  const elsewhere = join(f.dir, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(f.state, "backups"));
  assert.notEqual(f.run("install").status, 0);
  assert.deepEqual(readdirSync(elsewhere), []);
  rmSync(join(f.state, "backups"));
  writeFileSync(f.config, "{}");
  chmodSync(f.config, 0o644);
  f.call("install", ["--light", "192.168.10.24"]);
  for (const p of [f.state, join(f.state, "backups"), f.backup()])
    assert.equal(statSync(p).mode & 0o777, 0o700);
  for (const p of [f.receipt, f.config, join(f.backup(), "config.json")])
    assert.equal(statSync(p).mode & 0o777, 0o600);
  f.call("rollback");
  assert.equal(readFileSync(f.config, "utf8"), "{}");
});

test("an incomplete inventory cannot authorize installation or verification", (t) => {
  const f = fixture(t);
  const kit = join(f.dir, "kit");
  mkdirSync(kit);
  for (const name of [
    "streamdex-setup",
    "payload.json",
    identity + ".streamDeckPlugin",
    pluginName,
  ])
    cpSync(resolve(name), join(kit, name), { recursive: true });
  const manifest = join(kit, "payload.json");
  const binary = join(kit, "streamdex-setup");
  for (const missing of [
    identity + ".streamDeckPlugin",
    pluginName + "/bin/plugin.js",
    pluginName + "/bin/history-worker.mjs",
    "streamdex-setup",
  ]) {
    const data = JSON.parse(readFileSync(resolve("payload.json"), "utf8"));
    delete data.files[missing];
    writeFileSync(manifest, JSON.stringify(data));
    assert.match(f.run("install", [], binary).stderr, /inventory/);
    assert.match(f.run("verify", [], binary).stderr, /inventory/);
    assert.ok(!existsSync(f.state));
  }
});

test("setup rejects ambiguous, public, and loopback light addresses before changing state", (t) => {
  const f = fixture(t);
  for (const host of [
    "127.0.0.1",
    "203.0.113.1",
    "192.168.0.001",
    "0x7f000001",
    "127.1",
    "a..local",
    "bad-.local",
    "a.local\n",
  ]) {
    assert.notEqual(f.run("install", ["--light", host]).status, 0, host);
  }
  assert.ok(!existsSync(f.state));
});

test("verify checks all helper modes but tolerates SDK-created logs", (t) => {
  const f = fixture(t);
  f.call("install");
  mkdirSync(join(f.installed, "logs"));
  writeFileSync(join(f.installed, "logs", "fixture.log"), "fixture");
  for (const helper of [
    "sidebar-approvals",
    "travel-ui-control",
    "voice-control",
    "codex-ui-control",
  ]) {
    const file = join(f.installed, "bin", helper);
    chmodSync(file, 0o644);
    assert.match(f.run("verify").stderr, /not executable/);
    chmodSync(file, 0o777);
    assert.match(f.run("verify").stderr, /unsafe permissions/);
    chmodSync(file, 0o700);
  }
  f.call("verify");
  writeFileSync(join(f.installed, "bin", "unknown.js"), "fixture");
  assert.match(f.run("verify").stderr, /Unexpected plugin file/);
});
