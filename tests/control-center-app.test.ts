import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const TOOL = "isymcp_control_center_request";
describe("Control Center app uses the real router over MCP", () => {
  let client: Client;
  let home: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "isymcp-app-api-"));
    client = new Client({ name: "control-center-app-test", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["src/mcp/main.ts", "--contract", "native"],
      env: { ...process.env, CODEX_WEB_HTTP_HOME: home, CODEX_WEB_HTTP_MONITOR_DB: join(home, "monitor.sqlite") } as Record<string, string>,
      stderr: "ignore",
    }));
  });
  afterAll(async () => { await client?.close(); if (home) rmSync(home, { recursive: true, force: true }); });

  async function request(path: string, method = "GET", body?: any) {
    const r = await client.callTool({ name: TOOL, arguments: { path, method, body } });
    expect(r.isError).not.toBe(true);
    expect(r.structuredContent).toBeDefined();
    return r.structuredContent as { status: number; contentType: string; body: any };
  }
  it("publishes an app-callable router instead of disconnected UI controls", async () => {
    const tool = (await client.listTools()).tools.find(t => t.name === TOOL);
    expect(tool).toBeDefined();
    expect(tool?._meta?.ui).toEqual({ visibility: ["app"] });
  });
  it("returns a typed catalogue and persisted tasks with no text parsing", async () => {
    const glossary = await request("/api/control-center/glossary");
    expect(glossary.status).toBe(200);
    expect(glossary.body.families.github.actions["github.status"]).toBeDefined();
    const tasks = await request("/api/control-center/tasks");
    expect(tasks.body).toEqual({ ok: true, tasks: [] });
    const overview = await request("/api/control-center/overview");
    expect(overview.body.services.length).toBe(4);
  });
  it("executes the installed CLI and returns actual stdout and exit code", async () => {
    const r = await request("/api/control-center/cli", "POST", { command: "version" });
    expect(r.status).toBe(200);
    expect(r.body.exit_code).toBe(0);
    expect(r.body.stdout).toContain("isymcp");
    expect(r.body.duration_ms).toBeGreaterThan(0);
  });
  it("dispatches a real backend action and preserves operator approval", async () => {
    const protocol = await request("/api/control-center/dispatch", "POST", { action: "protocol.read" });
    expect(protocol.body.ok).toBe(true);
    expect(JSON.stringify(protocol.body.result)).toContain("PROTOCOLO OFICIAL");
    const blocked = await request("/api/control-center/cli", "POST", { command: "down" });
    expect(blocked.status).toBe(403);
    expect(blocked.body.requires_confirmation).toBe(true);
    expect(blocked.body.confirmation.approve_command).toContain("allow confirm");
  });
  it("returns backend validation errors instead of invented success", async () => {
    const r = await request("/api/control-center/dispatch", "POST", { action: "no.such.action" });
    expect(r.status).toBe(400);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain("no.such.action");
  });
});
