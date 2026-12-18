import {
  DeviceType,
  type Device,
  type SingletonAction,
  type WillAppearEvent,
} from "@elgato/streamdeck";
import { setRenderEnabled } from "./render-cache.js";

type Deck = Pick<Device, "type" | "isConnected">;
type Binding = {
  owner: SingletonAction;
  view: WillAppearEvent;
  active: boolean;
  pressed: boolean;
};

function supported(device: Deck) {
  return (
    device.type === DeviceType.StreamDeckPlus ||
    device.type === DeviceType.StreamDeckMobile
  );
}

// The editor can retain visible actions after a disconnect. Save only each
// current layout binding. Reconnect restores visibility, never an input event.
export function createDeckLifecycle(
  devices: Iterable<Deck>,
  setOnline: (value: boolean) => void,
  onError: () => void,
) {
  const bindings = new Map<string, Binding>();
  const online = () => [...devices].some((d) => supported(d) && d.isConnected);

  function current(action: { id: string }) {
    const binding = bindings.get(action.id);
    return binding?.active &&
      binding.view.action === action &&
      binding.view.action.device.isConnected
      ? binding
      : undefined;
  }

  async function change(binding: Binding, visible: boolean) {
    if (binding.active === visible) return;
    binding.active = visible;
    binding.pressed = false;
    const { owner, view } = binding;
    setRenderEnabled(view.action, visible);
    if (visible) return owner.onWillAppear?.(view);
    // Reuse the controller's normal cleanup for dials, dictation and holds.
    return owner.onWillDisappear?.({ ...view, type: "willDisappear" });
  }

  function reconcile() {
    setOnline(online());
    for (const binding of bindings.values()) {
      const device = binding.view.action.device;
      void change(binding, supported(device) && device.isConnected).catch(
        onError,
      );
    }
  }

  // Register this adapter after the controllers have attached their handlers.
  function route(owner: SingletonAction): SingletonAction {
    function press(action: { id: string }) {
      const binding = current(action);
      if (!binding) return false;
      binding.pressed = true;
      return true;
    }
    function release(action: { id: string }) {
      const binding = current(action);
      if (!binding?.pressed) return false;
      binding.pressed = false;
      return true;
    }
    return {
      manifestId: owner.manifestId,
      get actions() {
        return owner.actions;
      },
      onWillAppear(view) {
        const { id, device } = view.action;
        const old = bindings.get(id);
        if (old) void change(old, false).catch(onError);
        if (!supported(device)) {
          bindings.delete(id);
          return;
        }
        const binding = { owner, view, active: false, pressed: false };
        bindings.set(id, binding);
        return change(binding, device.isConnected);
      },
      onWillDisappear({ action }) {
        // The SDK sends a new ActionContext here, not the original Action.
        const binding = bindings.get(action.id);
        if (
          !binding ||
          binding.owner !== owner ||
          binding.view.action.device.id !== action.device.id
        )
          return;
        bindings.delete(action.id);
        return change(binding, false);
      },
      onDidReceiveSettings(event) {
        const binding = bindings.get(event.action.id);
        if (!binding || binding.view.action !== event.action) return;
        const view = binding.view;
        binding.view = {
          ...view,
          payload: { ...view.payload, settings: event.payload.settings },
        };
        if (current(event.action)) return owner.onDidReceiveSettings?.(event);
      },
      onKeyDown(event) {
        if (press(event.action)) return owner.onKeyDown?.(event);
      },
      onKeyUp(event) {
        if (release(event.action)) return owner.onKeyUp?.(event);
      },
      onDialDown(event) {
        if (press(event.action)) return owner.onDialDown?.(event);
      },
      onDialUp(event) {
        if (release(event.action)) return owner.onDialUp?.(event);
      },
      onDialRotate(event) {
        if (current(event.action)) return owner.onDialRotate?.(event);
      },
      onTouchTap(event) {
        if (current(event.action)) return owner.onTouchTap?.(event);
      },
    };
  }
  return {
    route,
    online,
    reconcile,
    active: (a: { id: string }) => !!current(a),
  };
}
