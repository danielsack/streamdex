import type { SingletonAction } from "@elgato/streamdeck";
import { describe, expect, it, vi } from "vitest";
import { createDeckLifecycle } from "../src/lib/deck-lifecycle.js";
import { renderFeedback, renderKey } from "../src/lib/render-cache.js";

vi.mock("@elgato/streamdeck", () => ({
  DeviceType: { StreamDeckPlus: 7, StreamDeckMobile: 3 },
}));

function fixture() {
  const desk = { id: "desk", type: 7, isConnected: false };
  const phone = { id: "phone", type: 3, isConnected: false };
  const other = { id: "other", type: 0, isConnected: true };
  const devices = [desk, phone, other];
  const setOnline = vi.fn();
  const lifecycle = createDeckLifecycle(devices, setOnline, () => {
    throw Error("unexpected lifecycle error");
  });
  const owner = {
    manifestId: "demo",
    onWillAppear: vi.fn(),
    onWillDisappear: vi.fn(),
    onDidReceiveSettings: vi.fn(),
    onKeyDown: vi.fn(),
    onKeyUp: vi.fn(),
    onDialUp: vi.fn(),
    onDialRotate: vi.fn(),
    onTouchTap: vi.fn(),
  };
  const router = lifecycle.route(owner as unknown as SingletonAction);
  function send(name: keyof SingletonAction, action: object, version = 1) {
    const event = { action, payload: { settings: { version } } };
    const handler = router[name];
    if (typeof handler !== "function") throw Error("missing " + name);
    return handler(event as never);
  }
  function connection(device: typeof desk, value: boolean) {
    device.isConnected = value;
    lifecycle.reconcile();
  }
  return { desk, phone, other, owner, connection, send, setOnline, lifecycle };
}

describe("connected layouts", () => {
  it("keeps retained editor actions idle and restores the latest settings independently", async () => {
    const {
      desk,
      phone,
      other,
      owner,
      connection,
      send,
      setOnline,
      lifecycle,
    } = fixture();
    const key = { id: "task", device: phone },
      dial = { id: "dial", device: desk };
    await send("onWillAppear", key);
    await send("onWillAppear", { id: "none", device: other });
    await send("onDidReceiveSettings", key, 2);
    await send("onKeyDown", key);
    expect(lifecycle.online()).toBe(false);
    expect(owner.onWillAppear).not.toHaveBeenCalled();
    expect(owner.onDidReceiveSettings).not.toHaveBeenCalled();
    expect(owner.onKeyDown).not.toHaveBeenCalled();

    connection(desk, true);
    await send("onWillAppear", dial);
    expect(lifecycle.active(dial)).toBe(true);
    expect(lifecycle.active(key)).toBe(false);
    connection(phone, true);
    expect(owner.onWillAppear).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: key,
        payload: { settings: { version: 2 } },
      }),
    );
    await send("onDidReceiveSettings", key, 3);
    expect(owner.onDidReceiveSettings).toHaveBeenCalledOnce();
    await send("onDialDown", dial);
    connection(desk, false);
    expect(owner.onWillDisappear).toHaveBeenCalledOnce();
    expect(setOnline).toHaveBeenLastCalledWith(true);
    expect(lifecycle.active(dial)).toBe(false);
    await send("onDialRotate", dial);
    await send("onTouchTap", dial);
    await send("onKeyDown", key);
    await send("onKeyUp", key);
    expect(owner.onKeyUp).toHaveBeenCalledOnce();
    connection(desk, true);
    await send("onDialUp", dial);
    expect(owner.onDialUp).not.toHaveBeenCalled();
    expect(owner.onDialRotate).not.toHaveBeenCalled();
    expect(owner.onTouchTap).not.toHaveBeenCalled();
    await send("onDialDown", dial);
    await send("onDialUp", dial);
    await send("onTouchTap", dial);
    expect(owner.onDialUp).toHaveBeenCalledOnce();
    expect(owner.onTouchTap).toHaveBeenCalledOnce();
    connection(desk, false);
    connection(phone, false);
    expect(setOnline).toHaveBeenLastCalledWith(false);
    expect(lifecycle.online()).toBe(false);
    await send("onWillDisappear", { ...dial });
    connection(desk, true);
    expect(lifecycle.active(dial)).toBe(false);
    expect(owner.onWillDisappear).toHaveBeenCalledTimes(3);
  });
  it("invalidates old presses and queued draws while repainting on reconnect", async () => {
    const { desk, owner, connection, send, lifecycle } = fixture();
    const key = {
      id: "key",
      device: desk,
      setImage: vi.fn(),
      setTitle: vi.fn(),
    };
    const dial = { id: "dial", device: desk, setFeedback: vi.fn() };
    connection(desk, true);
    await send("onWillAppear", key);
    await send("onWillAppear", dial);
    await send("onKeyDown", key);
    let release!: () => void;
    const pendingTransport = new Promise<void>((resolve) => {
      release = resolve;
    });
    key.setImage.mockReturnValueOnce(pendingTransport);
    const first = renderKey(key, "task");
    await Promise.resolve();
    expect(key.setImage).toHaveBeenCalledWith("task");
    const pending = renderKey(key, "stale");
    const feedback = renderFeedback(dial, { value: "stale" });
    connection(desk, false);
    await renderKey(key, "offline");
    connection(desk, true);
    release();
    await Promise.all([first, pending, feedback]);
    expect(key.setImage).toHaveBeenCalledTimes(1);
    expect(key.setTitle).not.toHaveBeenCalled();
    expect(dial.setFeedback).not.toHaveBeenCalled();
    await send("onKeyUp", key);
    expect(owner.onKeyUp).not.toHaveBeenCalled();
    await renderKey(key, "task");
    expect(key.setImage).toHaveBeenCalledTimes(2);
    const replacement = { ...key };
    await send("onWillAppear", replacement);
    expect(lifecycle.active(replacement)).toBe(true);
    expect(lifecycle.active(key)).toBe(false);
    await send("onWillDisappear", { ...replacement });
    expect(lifecycle.active(replacement)).toBe(false);
  });
});
