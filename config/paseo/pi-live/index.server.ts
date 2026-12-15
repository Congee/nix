import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createLiveProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createLiveProvider());
  return () => {};
}
