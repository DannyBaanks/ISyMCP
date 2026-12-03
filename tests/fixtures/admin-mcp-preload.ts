// This preload is used only by the subprocess integration test. Production
// never loads it; it simulates an already-authenticated root-owned marker.
import { mock } from "bun:test";
mock.module(new URL("../../src/admin/state.ts", import.meta.url).pathname, () => ({ adminEnabled: () => true }));
