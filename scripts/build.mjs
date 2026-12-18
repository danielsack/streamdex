import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readVersion } from "./version.mjs";
import {
  readdirSync,
  mkdirSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  cpSync,
  rmSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
const root = resolve(import.meta.dirname, ".."),
  plugin = join(root, "io.streamdex.plugin.sdPlugin"),
  bin = join(plugin, "bin");
process.chdir(root);
const mode = process.argv[2] ?? "all";
if (
  process.argv.length > 3 ||
  !["all", "js", "native", "profiles"].includes(mode)
) {
  throw new Error("Usage: node scripts/build.mjs [all|js|native|profiles]");
}
mkdirSync(bin, { recursive: true });
function run(cmd, args) {
  const r = spawnSync(cmd, args, {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      DEVELOPER_DIR:
        process.env.DEVELOPER_DIR || "/Library/Developer/CommandLineTools",
    },
  });
  if (r.error || r.status !== 0) throw r.error || Error(cmd + " failed");
}
function buildNative() {
  for (const [name, dir] of [
    ["codex-ui-control", "native"],
    ["travel-ui-control", "native/travel"],
    ["voice-control", "native/voice"],
    ["sidebar-approvals", "native/sidebar"],
    ["sidebar-fixtures", "native/sidebar"],
    ["streamdex-setup", "native/setup"],
    ["codex-ui-fixtures", "native"],
  ]) {
    const fixture = name === "codex-ui-fixtures" || name === "sidebar-fixtures";
    const sources = readdirSync(dir)
      .filter(
        (f) => f.endsWith(".swift") && (fixture || f !== "Fixtures.swift"),
      )
      .sort()
      .map((f) => join(dir, f));
    if (name === "travel-ui-control")
      sources.push(join("native", "TaskNavigation.swift"));
    const target =
      name === "streamdex-setup"
        ? join(root, name)
        : fixture
          ? join(
              root,
              ".build/test-bin",
              name === "sidebar-fixtures"
                ? "sidebar-approvals"
                : "codex-ui-control",
            )
          : join(bin, name);
    if (fixture) mkdirSync(join(root, ".build/test-bin"), { recursive: true });
    run("/usr/bin/xcrun", [
      "swiftc",
      ...sources,
      ...(fixture ? ["-D", "STREAMDEX_TESTING"] : []),
      "-target",
      "arm64-apple-macos13.0",
      "-O",
      "-file-prefix-map",
      root + "=/streamdex",
      "-framework",
      "AppKit",
      "-framework",
      "ApplicationServices",
      "-o",
      target,
    ]);
    run("/usr/bin/codesign", ["--force", "--sign", "-", target]);
  }
}
async function buildJavaScript() {
  run(process.execPath, ["scripts/generate-icons.mjs"]);
  await build({
    entryPoints: ["src/plugin.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    banner: {
      js: 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);',
    },
    define: {
      __HELPER_HASHES__: JSON.stringify(
        Object.fromEntries(
          [
            "codex-ui-control",
            "travel-ui-control",
            "voice-control",
            "sidebar-approvals",
          ].map((name) => [
            name,
            createHash("sha256")
              .update(readFileSync(join(bin, name)))
              .digest("hex"),
          ]),
        ),
      ),
      __STREAMDECK_CODEX_BUILD__: JSON.stringify({
        schemaVersion: 1,
        pluginVersion: readVersion(root).pluginVersion,
        commit: "local-candidate",
        treeState: "dirty",
      }),
    },
    sourcemap: false,
    outfile: join(bin, "plugin.js"),
  });
  // Node resolves the worker relative to the installed plugin entry point.
  await build({
    entryPoints: ["src/custom/history-worker.mjs"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    sourcemap: false,
    outfile: join(bin, "history-worker.mjs"),
  });
  for (const f of ["icons.json", "font-metrics.json"])
    copyFileSync(join(root, "src/custom", f), join(bin, f));
  const license = readFileSync("LICENSE", "utf8");
  writeFileSync(join(plugin, "LICENSE.txt"), license);
  const names = [
    "@elgato/streamdeck",
    "@elgato/schemas",
    "@elgato/utils",
    "@streamdeck/core",
    "stream-chain",
    "ws",
    "zod",
    "lucide-static",
    "stream-json",
  ];
  writeFileSync(
    join(plugin, "THIRD_PARTY_LICENSES.txt"),
    names
      .map(
        (n) =>
          n +
          "\n\n" +
          readFileSync(join("node_modules", n, "LICENSE"), "utf8").replace(
            /\r\n/g,
            "\n",
          ),
      )
      .join("\n\n"),
  );
}
function buildProfiles() {
  run(process.execPath, ["scripts/generate-profiles.mjs"]);
  for (const name of ["streamdex-plus", "streamdex-mobile"]) {
    const temp = join(root, ".build", name + ".sdProfile");
    rmSync(temp, { recursive: true, force: true });
    cpSync(join(root, "profile-src", name), temp, { recursive: true });
    run("/usr/bin/ditto", [
      "-c",
      "-k",
      "--norsrc",
      "--keepParent",
      temp,
      join(plugin, name + ".streamDeckProfile"),
    ]);
  }
}
if (mode === "all" || mode === "native") buildNative();
if (mode === "all" || mode === "js") await buildJavaScript();
if (mode === "all" || mode === "profiles") buildProfiles();
console.log(`Built Streamdex ${mode}. No installed plugin was changed.`);
