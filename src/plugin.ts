import streamDeck from "@elgato/streamdeck";
import { createDeckLifecycle } from "./lib/deck-lifecycle.js";
import { prepareHelper } from "./lib/helper-integrity.js";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { WorkdeskAction } from "./actions/workdesk.js";
import { AgentStatusAction } from "./actions/agent-status.js";
import { CommandAction } from "./actions/command.js";
import { codexStore } from "./lib/codex-store.js";
import { renderKey, renderFeedback } from "./lib/render-cache.js";
import { svgDataUrl } from "./lib/visuals.js";
import {
  openThread,
  openNewChat,
  executeCommand,
  startDictation,
  endDictation,
  applyReasoning,
} from "./lib/automation.js";
import { runWorkdeskGlobal as dispatchGlobal } from "./lib/codex-ui-control.js";
import { COMMANDS } from "./lib/commands.js";
import { LIGHTS, lightRequest, stateDirectory } from "./lib/workdesk.js";
import { reasoningPickerLabel, stepReasoning } from "./lib/reasoning.js";
import { createRefreshCoordinator } from "./lib/refresh-coordinator.js";
import { installTravelPilot } from "./custom/travel-pilot.mjs";
import { installTravelVoice } from "./custom/travel-voice.mjs";
import { installTravelMore } from "./custom/travel-more.mjs";
import { installPlusV2 } from "./custom/plus-v2.mjs";
import { createReasoningController } from "./custom/reasoning-control.mjs";
declare const __HELPER_HASHES__: Record<string, string>;
for (const [name, digest] of Object.entries(__HELPER_HASHES__)) {
  prepareHelper(fileURLToPath(new URL("./" + name, import.meta.url)), digest);
}
const workdesk = new WorkdeskAction(),
  agentStatus = new AgentStatusAction(),
  command = new CommandAction();
streamDeck.logger.setLevel("warn");
const common = {
  workdesk,
  store: codexStore,
  renderKey,
  renderFeedback,
  svgDataUrl,
  openThread,
  openNewChat,
  executeCommand,
  async runWorkdeskGlobal(command: string): Promise<void> {
    await dispatchGlobal(command);
  },
  startDictation,
  endDictation,
  commands: COMMANDS,
  logger: streamDeck.logger,
};
const travelPilot = installTravelPilot({
  ...common,
  agentStatus,
  commandHandler: command,
  initiallyOnline: false,
  readStatePath: join(stateDirectory, "read.json"),
  settingsTargets: {},
});
const travelVoice = installTravelVoice({ ...common, travelPilot });
const travelMore = installTravelMore(common);
const reasoning = createReasoningController({
  snapshot: () => codexStore.reasoningSnapshot(),
  apply: applyReasoning,
  label: reasoningPickerLabel,
  step: stepReasoning,
});
const plus = installPlusV2({
  ...common,
  travelPilot,
  travelVoice,
  profiles: streamDeck.profiles,
  lightRequest,
  lightCount: LIGHTS.length,
  reasoning,
});
const decks = createDeckLifecycle(
  streamDeck.devices,
  (online) => {
    if (!online) codexStore.suspendTails();
    travelPilot.setOnline(online);
  },
  () => streamDeck.logger.warn("Deck bindings unavailable"),
);
codexStore.onTailRefresh = () => {
  if (decks.online())
    void travelPilot
      .poll({ localOnly: true })
      .catch(() => streamDeck.logger.warn("Task refresh unavailable"));
};
streamDeck.devices.onDeviceDidConnect(decks.reconcile);
streamDeck.devices.onDeviceDidDisconnect(decks.reconcile);
for (const action of [workdesk, agentStatus, command])
  streamDeck.actions.registerAction(decks.route(action));
const refresh = createRefreshCoordinator(
  async () => {
    if (!decks.online()) return;
    await codexStore.refreshLiveComposer();
    if (!decks.online()) return;
    // Refresh local task state after the composer read. The task observer
    // already owns the recurring native check on both devices.
    await Promise.all([
      agentStatus.refreshAll(decks.active),
      travelPilot.poll({ localOnly: true }),
    ]);
  },
  1500,
  () => streamDeck.logger.warn("Codex observation unavailable"),
);
process.once("exit", () => {
  refresh.stop();
  plus.stop();
  travelPilot.stop();
  travelVoice.stop();
  travelMore.stop();
  codexStore.close();
});
await streamDeck.connect();
decks.reconcile();
travelPilot.start();
refresh.start();
await refresh.runNow();
