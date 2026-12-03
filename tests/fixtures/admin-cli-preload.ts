import { mock } from "bun:test";
import { existsSync } from "node:fs";

const marker = process.env.FAKE_ADMIN_MARKER!;
mock.module(new URL("../../src/admin/state.ts", import.meta.url).pathname, () => ({
  ADMIN_DIR: process.env.FAKE_ADMIN_DIR!, adminMarker: () => marker, adminEnabled: () => existsSync(marker),
}));
mock.module(new URL("../../src/cli/services.ts", import.meta.url).pathname, () => ({
  serverUp: async () => true, startServer: () => {}, tunnelState: () => ({ ready: false, running: null, state: "stopped" }), tunnel: () => {},
}));
