// Toda tools/call deja rastro en mcp-trace.log, también las tools registradas fuera de main.ts
// (process_top, console_list, ask_reply), que antes no pasaban por sessionFrom y eran invisibles
// al cruzar una llamada de Dot/ChatGPT con el servidor. Nunca se trazan argumentos.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("RPC-TRACE-01: tools/call de una tool externa deja rpc.call + rpc.result sin argumentos", async () => {
  const home = mkdtempSync(join(tmpdir(), "isymcp-rpctrace-"));
  try {
    const secret = "isyask-" + "f".repeat(32);
    const input = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_reply", arguments: { token: secret, reply: "x" } } },
    ].map((m) => JSON.stringify(m)).join("\n") + "\n";
    const proc = Bun.spawn([process.execPath, "run", join(import.meta.dir, "..", "src", "mcp", "main.ts"), "--contract", "native"], {
      env: { ...process.env, CODEX_WEB_HTTP_HOME: home, HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    proc.stdin.write(input);
    proc.stdin.flush();
    const reader = proc.stdout.getReader();
    let text = "";
    const deadline = Date.now() + 20_000;
    while (!text.includes('"id":7') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    proc.kill();
    await proc.exited;
    expect(text).toContain('"id":7');
    const trace = readFileSync(join(home, "mcp-trace.log"), "utf8");
    expect(trace).toMatch(/ rpc\.call \{[^\n]*"tool":"ask_reply"[^\n]*"rpc_id":7/);
    expect(trace).toMatch(/ rpc\.result \{[^\n]*"tool":"ask_reply"[^\n]*"rpc_id":7[^\n]*"ok":/);
    expect(trace).not.toContain(secret);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
