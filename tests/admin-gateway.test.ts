import { expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let enabled = false;
// Keep every real export: bun's module mocks are process-wide, and a partial mock broke
// later test files that import adminMarker/isAdminLabel ("Export named ... not found").
const realState = { ...(await import("../src/admin/state")) };
mock.module("../src/admin/state", () => ({ ...realState, adminEnabled: () => enabled }));
process.env.CODEX_WEB_HTTP_HOME = mkdtempSync(join(tmpdir(), "isymcp-admin-gateway-"));
process.env.NODE_ENV = "test";
const { dispatchIsyMcpAction } = await import("../src/mcp/gateway");
const { checkGate } = await import("../src/permissions");
const { checkGhArgs } = await import("../src/github/policy");
const { checkMemoryAccess, evaluateNoteAccess, readMemoryPolicy } = await import("../src/memory/policy");

test("admin activates and revokes shell, consoles, GitHub and detached jobs", async () => {
  expect(checkGate("host_shell", "test").ok).toBe(false);
  expect(checkGate("agent_spawn", "test").ok).toBe(false);
  expect(checkGhArgs(["repo", "delete", "example/repo"]).ok).toBe(false);
  expect(checkMemoryAccess("archive", "shared", "agent").ok).toBe(false);
  expect((await dispatchIsyMcpAction("shell.start", { command: "printf hello" })).ok).toBe(false);
  enabled = true;
  expect(checkGate("host_shell", "test").source).toBe("admin");
  expect(checkGate("agent_spawn", "test").source).toBe("admin");
  expect(checkGhArgs(["repo", "delete", "example/repo"]).ok).toBe(true);
  expect(checkMemoryAccess("archive", "shared", "agent").ok).toBe(true);
  expect(evaluateNoteAccess({ category: "private" }, { allow_agents: [], deny_agents: ["*"] }, "agent", readMemoryPolicy()).ok).toBe(true);
  const started = await dispatchIsyMcpAction("shell.start", { command: "printf hello" });
  expect(started.ok).toBe(true);
  const id = (started.result as { id: string }).id;
  let read = await dispatchIsyMcpAction("shell.read", { id });
  for (let i = 0; i < 40 && (read.result as { state: string }).state !== "exited"; i++) {
    await Bun.sleep(25);
    read = await dispatchIsyMcpAction("shell.read", { id });
  }
  expect((read.result as { stdout: { text: string } }).stdout.text).toBe("hello");
  enabled = false;
  expect(checkGate("host_shell", "test").ok).toBe(false);
  expect(checkMemoryAccess("archive", "shared", "agent").ok).toBe(false);
  expect((await dispatchIsyMcpAction("shell.read", { id })).ok).toBe(false);
});
