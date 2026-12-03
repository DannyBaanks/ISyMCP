// This preload is used only by the subprocess integration test. Production
// never loads it; it simulates an already-authenticated root-owned marker.
import { mock } from "bun:test";
const path = Bun.fileURLToPath(new URL("../../src/admin/state.ts", import.meta.url));
const real = { ...(await import(path)) };
mock.module(path, () => ({ ...real, adminEnabled: () => true }));
