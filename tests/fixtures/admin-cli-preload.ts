import { mock } from "bun:test";
import { existsSync } from "node:fs";

const marker = process.env.FAKE_ADMIN_MARKER!;
const statePath = Bun.fileURLToPath(new URL("../../src/admin/state.ts", import.meta.url));
const realState = { ...(await import(statePath)) };
mock.module(statePath, () => ({
  ...realState, ADMIN_DIR: process.env.FAKE_ADMIN_DIR!, adminMarker: () => marker, adminEnabled: () => existsSync(marker),
}));
// The CLI test must never see or signal the operator's real tunnel-client processes.
const routingPath = Bun.fileURLToPath(new URL("../../src/tunnel-routing.ts", import.meta.url));
const realRouting = { ...(await import(routingPath)) };
mock.module(routingPath, () => ({ ...realRouting, liveTunnelProcesses: () => [], configuredTunnelAlias: () => "test-alias" }));
const servicesPath = Bun.fileURLToPath(new URL("../../src/cli/services.ts", import.meta.url));
const realServices = { ...(await import(servicesPath)) };
mock.module(servicesPath, () => ({
  ...realServices, serverUp: async () => true, startServer: () => {}, tunnelState: () => ({ ready: false, running: null, state: "stopped" }), tunnel: () => {},
}));
