import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  writeFileSync,
  symlinkSync,
  statSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareHelper } from "../src/lib/helper-integrity.js";
import { controlSvg } from "../src/custom/travel-visuals.mjs";

describe("minimum disclosure and helper integrity", () => {
  it("omits question and permission details from key metadata", () => {
    const marker = "FICTIONAL-QUESTION-DETAIL";
    for (const role of ["left", "right"]) {
      const result = controlSvg(
        { detail: marker, [role]: { operation: "open", label: "OPEN TASK" } },
        role,
      );
      expect(result).not.toContain(marker);
      expect(result).toContain("<title>OPEN TASK</title>");
    }
  });
  it("repairs only a known regular helper's owner execute bit", () => {
    const dir = mkdtempSync(join(tmpdir(), "streamdex-helper-"));
    try {
      const path = join(dir, "sidebar-approvals");
      writeFileSync(path, "fixture");
      chmodSync(path, 0o644);
      const hash = createHash("sha256").update("fixture").digest("hex");
      expect(() => prepareHelper(path, "bad")).toThrow();
      symlinkSync(path, join(dir, "link"));
      expect(() => prepareHelper(join(dir, "link"), hash)).toThrow();
      expect(statSync(path).mode & 0o777).toBe(0o644);
      prepareHelper(path, hash);
      expect(statSync(path).mode & 0o777).toBe(0o744);
      chmodSync(path, 0o666);
      expect(() => prepareHelper(path, hash)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
it("limits lighting to the resolved LAN address and rejects untrusted responses", async () => {
  const root = mkdtempSync(join(tmpdir(), "streamdex-lights-"));
  vi.stubEnv("STREAMDEX_STATE_DIR", root);
  try {
    const { requestConfiguredLight: request } =
      await import("../src/lib/workdesk.js");
    const state = { on: 1, brightness: 20, temperature: 312 };
    const send = vi.fn(
      async (_url: Parameters<typeof fetch>[0], _opts?: RequestInit) =>
        Response.json({ lights: [state] }),
    );
    const resolve = vi.fn(async () => "192.168.10.3");
    expect(await request("desk.local", { on: 1 }, resolve, send)).toEqual(
      state,
    );
    expect(send).toHaveBeenCalledWith(
      "http://192.168.10.3:9123/elgato/lights",
      expect.objectContaining({ method: "PUT", redirect: "error" }),
    );
    for (const host of [
      "127.0.0.1",
      "203.0.113.8",
      "169.1.1.1",
      "0x7f000001",
      "127.1",
      "desk/other",
      "bad.local:80",
    ]) {
      await expect(request(host, undefined, resolve, send)).rejects.toThrow();
    }
    await expect(
      request("desk.local", undefined, async () => "203.0.113.1", send),
    ).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    for (const response of [
      new Response(" ".repeat(17000)),
      Response.json({ lights: [{ ...state, brightness: 115 }] }),
      Response.json({ lights: [{ ...state, on: 2 }] }),
      Response.json({ lights: [{ ...state, temperature: 0 }] }),
    ]) {
      await expect(
        request("10.0.0.3", undefined, resolve, async () => response),
      ).rejects.toThrow();
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
