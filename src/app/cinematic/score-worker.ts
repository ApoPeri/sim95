import { composeScore } from "./score.ts";

self.addEventListener("message", (event: MessageEvent<{ readonly lengthS: number; readonly loop: boolean }>) => {
  const channels = composeScore(event.data.lengthS, event.data.loop);
  postMessage(channels, { transfer: channels.map(channel => channel.buffer) });
});
