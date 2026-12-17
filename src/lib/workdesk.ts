import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
export const run = promisify(execFile);
export const stateDirectory =
  process.env["STREAMDEX_STATE_DIR"] ||
  join(homedir(), "Library", "Application Support", "Streamdex");
export function configuredLights(): string[] {
  try {
    const config = JSON.parse(
      readFileSync(join(stateDirectory, "config.json"), "utf8"),
    );
    if (
      !Array.isArray(config.lights) ||
      config.lights.length > 2 ||
      !config.lights.every(
        (v: unknown) =>
          typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(v),
      )
    )
      return [];
    return config.lights;
  } catch {
    return [];
  }
}
export const LIGHTS = configuredLights();
export const atWork = (): boolean => true;
export const detectWork = async (): Promise<boolean> => true;
export const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

function localAddress(ip: string) {
  return (
    isIPv4(ip) &&
    /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.|169\.254\.)/.test(ip)
  );
}
type Light = { on: number; brightness: number; temperature: number };
const sizeLimit = 16 * 1024;
async function readLight(response: Response): Promise<Light> {
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get("content-length")) > sizeLimit
  ) {
    await response.body?.cancel();
    throw Error("Light unavailable");
  }
  const reader = response.body.getReader();
  const data = new Uint8Array(sizeLimit);
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length > sizeLimit - length) {
        await reader.cancel();
        throw Error("Invalid light response size");
      }
      data.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const light = JSON.parse(new TextDecoder().decode(data.subarray(0, length)))
    ?.lights?.[0];
  if (
    !light ||
    ![0, 1].includes(light.on) ||
    !Number.isInteger(light.brightness) ||
    light.brightness < 0 ||
    light.brightness > 100 ||
    !Number.isInteger(light.temperature) ||
    light.temperature < 143 ||
    light.temperature > 344
  )
    throw Error("Invalid light state");
  return {
    on: light.on,
    brightness: light.brightness,
    temperature: light.temperature,
  };
}

export async function requestConfiguredLight(
  host: string,
  update?: Record<string, number>,
  resolveHost = async (name: string) =>
    (await lookup(name, { family: 4 })).address,
  send = fetch,
): Promise<Light> {
  const signal = AbortSignal.timeout(1800);
  let address = host;
  if (!isIPv4(host)) {
    if (
      !host ||
      host.length > 253 ||
      !host
        .split(".")
        .every((label) =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
        ) ||
      /(?:^|\.)(?:\d+|0x[0-9a-f]+)$/i.test(host)
    )
      throw Error("Invalid light host");
    address = await Promise.race([
      resolveHost(host),
      new Promise<never>((_, reject) =>
        signal.addEventListener(
          "abort",
          () => reject(Error("Light lookup timed out")),
          { once: true },
        ),
      ),
    ]);
  }
  // Pin the checked IPv4 address. A redirect or second DNS answer must not change the destination.
  if (!localAddress(address)) throw Error("Light address is not local");
  const response = await send("http://" + address + ":9123/elgato/lights", {
    method: update ? "PUT" : "GET",
    redirect: "error",
    signal,
    ...(update
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ numberOfLights: 1, lights: [update] }),
        }
      : {}),
  });
  return readLight(response);
}
export async function lightRequest(
  index: number,
  update?: Record<string, number>,
): Promise<Light> {
  const host = LIGHTS[index];
  if (!host) throw Error("No light configured");
  return requestConfiguredLight(host, update);
}
