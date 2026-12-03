// tests/mcp-control-center.test.ts — Pruebas de registro, ejecución e integración de las tools MCP de Control Center
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runInNewContext } from "node:vm";
import { renderControlCenterEmbeddedHtml } from "../src/control-center/ui";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerControlCenterMcpTools } from "../src/mcp/gateway";
import { McpClient } from "./helpers/mcp-client";

describe("MCP Control Center Tools — Unit Suite", () => {
  it("CC-MCP-01: registers 4 discrete read-only tools on McpServer", () => {
    const server = new McpServer({ name: "test-cc", version: "1.0.0" });
    registerControlCenterMcpTools(server);

    const tools = (server as any)._registeredTools;
    expect(tools).toBeDefined();
    expect(Object.keys(tools)).toContain("isymcp_get_overview");
    expect(Object.keys(tools)).toContain("isymcp_get_glossary");
    expect(Object.keys(tools)).toContain("isymcp_get_tasks");
    expect(Object.keys(tools)).toContain("isymcp_get_protocol");
  });

  it("CC-MCP-02: verifies read-only and non-destructive annotations on all tools", () => {
    const server = new McpServer({ name: "test-cc", version: "1.0.0" });
    registerControlCenterMcpTools(server);

    const tools = (server as any)._registeredTools;
    const toolNames = [
      "isymcp_get_overview",
      "isymcp_get_glossary",
      "isymcp_get_tasks",
      "isymcp_get_protocol",
    ];

    for (const name of toolNames) {
      const tool = tools[name];
      expect(tool).toBeDefined();
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    }
  });

  it("CC-MCP-03: executes isymcp_get_overview and returns sanitized status", async () => {
    const server = new McpServer({ name: "test-cc", version: "1.0.0" });
    registerControlCenterMcpTools(server);

    const handler = (server as any)._registeredTools["isymcp_get_overview"].handler;
    const res = await handler({});

    expect(res.content).toBeDefined();
    expect(res.content[0].type).toBe("text");
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.services).toBeDefined();
    expect(parsed.monitor).toBeDefined();
    expect(parsed.bridge).toBeDefined();
    expect(parsed.metrics).toBeDefined();
    // Zero secret tokens
    expect(res.content[0].text).not.toContain("ISYMCP_SECRET");
    expect(res.content[0].text).not.toContain("bearer");
  });

  it("CC-MCP-04: executes isymcp_get_glossary and returns complete family catalog", async () => {
    const server = new McpServer({ name: "test-cc", version: "1.0.0" });
    registerControlCenterMcpTools(server);

    const handler = (server as any)._registeredTools["isymcp_get_glossary"].handler;
    const res = await handler({});

    expect(res.content[0].type).toBe("text");
    const parsed = JSON.parse(res.content[0].text);
    expect(parsed.gateway).toBe("isymcp");
    expect(parsed.families).toBeDefined();
    expect(parsed.families.tui).toBeDefined();
    expect(parsed.families.monitor).toBeDefined();
    expect(parsed.families.github).toBeDefined();
    expect(parsed.families.protocol).toBeDefined();
  });

  it("CC-MCP-05: executes isymcp_get_tasks with limit and returns SQLite tasks", async () => {
    const server = new McpServer({ name: "test-cc", version: "1.0.0" });
    registerControlCenterMcpTools(server);

    const handler = (server as any)._registeredTools["isymcp_get_tasks"].handler;
    const res = await handler({ limit: 5 });

    expect(res.content[0].type).toBe("text");
    const parsed = JSON.parse(res.content[0].text);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeLessThanOrEqual(5);
  });

  it("CC-MCP-06: executes isymcp_get_protocol and returns markdown document", async () => {
    const server = new McpServer({ name: "test-cc", version: "1.0.0" });
    registerControlCenterMcpTools(server);

    const handler = (server as any)._registeredTools["isymcp_get_protocol"].handler;
    const res = await handler({});

    expect(res.content[0].type).toBe("text");
    expect(res.content[0].text).toContain("PROTOCOLO OFICIAL DE COORDINACIÓN DE AGENTES");
    expect(res.content[0].text).toContain("monitor wait-next 3600");
  });
});

describe("MCP Control Center Tools — End-to-End stdio Suite", () => {
  let home: string;
  let client: McpClient;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "isyco-cc-mcp-"));
    client = await McpClient.start(home);
  }, 30_000);

  afterAll(() => {
    client?.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("CC-MCP-07: lists all 4 Control Center tools in tools/list via JSON-RPC stdio", async () => {
    const tools = await client.listTools();
    const names = tools.map((t) => t.name);

    expect(names).toContain("isymcp_get_overview");
    expect(names).toContain("isymcp_get_glossary");
    expect(names).toContain("isymcp_get_tasks");
    expect(names).toContain("isymcp_get_protocol");

    const overviewTool = tools.find((t) => t.name === "isymcp_get_overview");
    // main.ts quita `annotations` del ANUNCIO (ChatGPT descarta toda tool que las lleva; ver
    // fix/drop-tool-annotations). Las hints siguen en el registro y las verifica CC-MCP-02;
    // con ISYMCP_TOOL_ANNOTATIONS=1 el anuncio las conserva.
    if (process.env.ISYMCP_TOOL_ANNOTATIONS === "1") {
      expect(overviewTool?.annotations?.readOnlyHint).toBe(true);
    } else {
      expect(overviewTool).toBeDefined();
      expect(overviewTool?.annotations).toBeUndefined();
    }
  });

  it("CC-MCP-08: invokes isymcp_get_overview via tools/call over live stdio", async () => {
    const res = await client.call("isymcp_get_overview", {});
    expect(res.services).toBeDefined();
    expect(res.monitor).toBeDefined();
    expect(res.bridge).toBeDefined();
    expect(res.metrics).toBeDefined();
  });

  it("CC-MCP-09: invokes isymcp_get_glossary via tools/call over live stdio", async () => {
    const res = await client.call("isymcp_get_glossary", {});
    expect(res.gateway).toBe("isymcp");
    expect(res.families).toBeDefined();
  });

  it("CC-MCP-10: invokes isymcp_get_tasks via tools/call over live stdio", async () => {
    const res = await client.call("isymcp_get_tasks", { limit: 3 });
    expect(Array.isArray(res)).toBe(true);
    expect((res as unknown as any[]).length).toBeLessThanOrEqual(3);
  });

  it("CC-MCP-11: invokes isymcp_get_protocol via tools/call over live stdio", async () => {
    const res = await client.call("isymcp_get_protocol", {});
    expect(res.text).toBeDefined();
    expect(String(res.text)).toContain("PROTOCOLO OFICIAL DE COORDINACIÓN DE AGENTES");
  });
});


for (const entrypoint of ["src/mcp/main.ts", "src/mcp/readonly.ts"]) {
  it(`sidebar contract is discoverable and opens with {} over ${entrypoint}`, async () => {
    const home = mkdtempSync(join(tmpdir(), "isyco-sidebar-"));
    const client = new Client({ name: "sidebar-test", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entrypoint, ...(entrypoint.endsWith("main.ts") ? ["--contract", "native"] : [])],
      env: { ...process.env, CODEX_WEB_HTTP_HOME: home } as Record<string, string>,
      stderr: "ignore",
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const opener = tools.find(t => t.name === "isymcp_open_control_center")!;
      expect(opener.title).toBe("ISyMCP");
      expect(opener._meta?.["openai/ui"]).toEqual({ entrypoints: [{ type: "global" }, { type: "thread" }] });
      const uri = (opener._meta?.ui as any).resourceUri;
      expect((await client.listResources()).resources.some(r => r.uri === uri)).toBe(true);
      const resource = (await client.readResource({ uri })).contents[0]!;
      expect(resource.mimeType).toBe("text/html;profile=mcp-app");
      expect((resource as any).text).toContain("<!doctype html>");
      expect(resource._meta?.["openai/ui"]).toMatchObject({ preferredDisplayMode: "fullscreen" });
      const result = await client.callTool({ name: opener.name, arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(result._meta?.["ui.initialTab"]).toBe("dashboard");
    } finally {
      await client.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
}

it("embedded view initializes with host and reads data through MCP, without HTTP to ChatGPT", async () => {
  const html = renderControlCenterEmbeddedHtml();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  let onMessage: (event: any) => void;
  const messages: any[] = [];
  const hostVariables: Record<string, string> = {};
  const hostFonts: any[] = [];
  const elements = new Map<string, any>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { value: "", checked: false, style: {}, addEventListener() {}, textContent: "" });
    return elements.get(id);
  };
  const parent = { postMessage: (message: any) => messages.push(message) };
  const context: any = {
    window: {
      parent, location: { href: "about:srcdoc" },
      fetch: () => { throw new Error("unexpected HTTP request"); },
      addEventListener: (_: string, handler: any) => { onMessage = handler; },
    },
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: element,
      documentElement: { setAttribute() {}, style: { setProperty(key: string, value: string) { hostVariables[key] = value; } } },
      createElement: () => ({}),
      head: { appendChild(element: any) { hostFonts.push(element); } },
    },
    URL, Response, console, setTimeout: () => 1, clearTimeout() {},
  };
  context.fetch = (...args: any[]) => context.window.fetch(...args);
  runInNewContext(script, context);
  const init = messages.shift();
  expect(init.method).toBe("ui/initialize");
  expect(init.params.protocolVersion).toBe("2026-01-26");
  // Unrelated frames cannot resolve the handshake.
  onMessage!({ source: {}, data: { jsonrpc: "2.0", id: init.id, result: {} } });
  expect(messages).toHaveLength(0);
  onMessage!({ source: parent, data: { jsonrpc: "2.0", id: init.id, result: { hostContext: { theme: "dark", styles: { variables: { "--font-sans": "Host Sans" } } } } } });
  await Promise.resolve();
  expect(messages.shift().method).toBe("ui/notifications/initialized");
  expect(hostVariables["--font-sans"]).toBe("Host Sans");
  const response = context.window.fetch("/api/control-center/tasks?limit=3");
  await Promise.resolve();
  const call = messages.shift();
  expect(call.params).toEqual({ name: "isymcp_control_center_request", arguments: { path: "/api/control-center/tasks", method: "GET", limit: 3 } });
  const payload = { status: 200, contentType: "application/json", body: { ok: true, tasks: [] } };
  onMessage!({ source: parent, data: { jsonrpc: "2.0", id: call.id, result: {
    structuredContent: payload,
    content: [{ type: "text", text: JSON.stringify(payload) }, { type: "text", text: "Host-added tool context after JSON" }],
  } } });
  expect(await (await response).json()).toEqual({ ok: true, tasks: [] });
  const execution = context.window.fetch("/api/control-center/cli", { method: "POST", body: JSON.stringify({ command: "version" }) });
  await Promise.resolve();
  const write = messages.shift();
  expect(write.params.arguments.body).toEqual({ command: "version" });
  // An older host without structuredContent may append extra text blocks.
  onMessage!({ source: parent, data: { jsonrpc: "2.0", id: write.id, result: {
    content: [{ type: "text", text: JSON.stringify({ status: 500, body: { ok: false, error: "real process failure" } }) }, { type: "text", text: "Host-added context" }],
  } } });
  const failure = await execution;
  expect(failure.status).toBe(500);
  expect(await failure.json()).toEqual({ ok: false, error: "real process failure" });

  element("cc-tui-prompt").value = "Verificar consola";
  element("cc-tui-mode").value = "accept-edits";
  element("cc-tui-terminal").value = "tmux";
  element("cc-tui-confirm").checked = true;
  const firstLaunch = context.ccSpawnTui({ preventDefault() {} });
  await Promise.resolve();
  const launchRequest = messages.shift();
  expect(launchRequest.params.arguments.body.action).toBe("tui.spawn");
  onMessage!({ source: parent, data: { jsonrpc: "2.0", id: launchRequest.id, result: {
    structuredContent: { status: 403, body: { requires_confirmation: true, confirmation: { confirmation_id: "confirm-browser-test" } } },
  } } });
  await firstLaunch;
  const retry = context.ccSpawnTui({ preventDefault() {} });
  await Promise.resolve();
  const retryRequest = messages.shift();
  expect(retryRequest.params.arguments.body.confirmation_id).toBe("confirm-browser-test");
  onMessage!({ source: parent, data: { jsonrpc: "2.0", id: retryRequest.id, result: { structuredContent: { status: 200, body: { ok: true } } } } });
  await retry;

});
