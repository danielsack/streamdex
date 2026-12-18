import { parentPort } from "node:worker_threads";
import { createRequestReader } from "./travel-requests.mjs";

const read = createRequestReader({ readInterval: 4 });
parentPort.on("message", async ({ pause, id, rolloutPath, token }) => {
  if (pause) {
    read.pause();
    return;
  }
  const snapshot = await read.snapshot({ id, rolloutPath });
  const result = snapshot?.result;
  // Only the small display projection crosses back into the SDK process.
  if (result)
    snapshot.result = {
      kind: result.kind,
      id: typeof result.id === "string" ? result.id.slice(0, 512) : undefined,
      title:
        typeof result.title === "string"
          ? result.title.slice(0, 256)
          : "Input requested",
    };
  parentPort.postMessage({ id, token, snapshot });
});
