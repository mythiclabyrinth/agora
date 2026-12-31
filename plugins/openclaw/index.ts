import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { agoraPlugin } from "./src/channel.ts";

export default defineChannelPluginEntry({
  id: "agora",
  name: "Agorbis",
  description: "Agorbis channel plugin — dials out to an Agorbis server over an authenticated WebSocket",
  plugin: agoraPlugin,
});
