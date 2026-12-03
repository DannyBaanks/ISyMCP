import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintSession } from "../src/codex-sessions";

test.skipIf(process.platform === "win32")("MCP admin session executes and applies a native patch outside its initial directory", async () => {
  const home = mkdtempSync(join(tmpdir(), "isymcp-admin-mcp-home-"));
  const workspace = mkdtempSync(join(tmpdir(), "isymcp-admin-mcp-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "isymcp-admin-mcp-out-"));
  process.env.CODEX_WEB_HTTP_HOME = home;
  const session = mintSession(workspace, { label: "isymcp-admin", writable: true, ttlHours: 0, admin: true });
  async function call(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
    const proc = Bun.spawn([process.execPath, "--preload", "./tests/fixtures/admin-mcp-preload.ts", "src/mcp/main.ts", "--contract", "native"], {
      cwd: process.cwd(), env: { ...process.env, CODEX_WEB_HTTP_HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    const send = (value: object) => { proc.stdin.write(`${JSON.stringify(value)}\n`); proc.stdin.flush(); };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: { turn_token: session.token, ...args } } });
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      text += decoder.decode(part.value, { stream: true });
      if (text.includes('"id":2')) break;
    }
    proc.kill();
    await proc.exited;
    const line = text.split("\n").find((s) => s.includes('"id":2'));
    if (!line) throw new Error(`sin respuesta MCP admin: ${await new Response(proc.stderr).text()}`);
    const response = JSON.parse(line);
    return JSON.parse(response.result.content.find((item: { type: string }) => item.type === "text").text);
  }
  const exec = await call("codex_exec", { command: ["pwd"], cwd: outside });
  expect(exec.executed).toBe(true);
  expect(exec.sandbox).toBe("none");
  expect(exec.stdout.trim()).toBe(outside);
  const noisy = await call("codex_exec", { command: ["python3", "-c", "import sys; sys.stderr.write('x' * 262144); print('done')"] });
  expect(noisy.executed).toBe(true);
  expect(noisy.exit_code).toBe(0);
  expect(noisy.stdout.trim()).toBe("done");
  const inventory = await call("codex_tool_inventory", {});
  expect(inventory.sandbox).toBe("none (admin)");
  const target = join(outside, "result.txt");
  const result = await call("codex_apply_patch", { patch: `*** Begin Patch\n*** Add File: ${target}\n+admin ok\n*** End Patch\n` });
  expect(result.executed).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("admin ok\n");
}, 30000);
