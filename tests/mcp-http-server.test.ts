// tests/mcp-http-server.test.ts — Pruebas de integración para el servidor MCP Streamable HTTP (SSE) de CC-04
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { createMcpHttpServer } from "../src/mcp/http-server";

describe("CC-04 — MCP Streamable HTTP (SSE) Suite", () => {
  const token = "isymcp-mcp-http-test-token";
  const headers = { Authorization: `Bearer ${token}` };
  let previousToken: string | undefined;
  let TEST_PORT: number;
  let server: http.Server;

  beforeAll(async () => {
    previousToken = process.env.CODEX_WEB_HTTP_TOKEN;
    process.env.CODEX_WEB_HTTP_TOKEN = token;
    server = createMcpHttpServer(0, "127.0.0.1");
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    TEST_PORT = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    if (previousToken === undefined) delete process.env.CODEX_WEB_HTTP_TOKEN;
    else process.env.CODEX_WEB_HTTP_TOKEN = previousToken;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it("SSE-01: Health check retorna transporte mcp-sse, herramientas autorizadas y recursos Apps SDK", async () => {
    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.transport).toBe("mcp-sse");
    expect(body.tools_count).toBe(body.allowed_tools.length);
    expect(body.allowed_tools).toEqual([
      "isymcp_control_center_request",
      "isymcp_get_overview",
      "isymcp_get_glossary",
      "isymcp_get_tasks",
      "isymcp_get_protocol",
      "isymcp_get_consoles",
      "isymcp_get_console_log",
      "isymcp_open_control_center",
      "isymcp_video_library",
      "isymcp_video_preview",
      "isymcp_github_explore",
    ]);
    expect(body.resources_count).toBe(3);
    expect(body.allowed_resources).toEqual([
      "isymcp://protocol/agents.md",
      "ui://isymcp/control-center",
      "ui://widgets/control-center",
    ]);
  });

  it("SSE-02: Rechaza peticiones con Host header ajeno (DNS Rebinding)", async () => {
    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/health`, {
      headers: { Host: "evil-attacker.com" },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as any;
    expect(body.error).toBe("forbidden_host");
  });

  it("SSE-03: Rechaza orígenes no autorizados por CORS", async () => {
    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/health`, {
      headers: { Origin: "http://malicious-site.com" },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as any;
    expect(body.error).toBe("forbidden_origin");
  });

  it("SSE-04: Inicia stream SSE y emite evento de endpoint con sessionId", async () => {
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/sse`, {
      signal: controller.signal,
      headers,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();

    const decoder = new TextDecoder();
    let received = "";
    while (true) {
      const { value, done } = await reader!.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
      if (received.includes("endpoint") || received.includes("/messages")) {
        break;
      }
    }

    controller.abort();
    expect(received).toContain("/messages");
    expect(received).toContain("sessionId=");
  });

  it("SSE-05: Petición POST a /messages sin sessionId válido es rechazada", async () => {
    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/messages`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error).toBe("invalid_session");
  });

  it("exige credenciales en ambos tramos del transporte", async () => {
    const base = `http://127.0.0.1:${TEST_PORT}`;
    expect((await fetch(`${base}/sse`, { signal: AbortSignal.timeout(1000) })).status).toBe(401);
    expect((await fetch(`${base}/messages`, { method: "POST" })).status).toBe(401);

    const preflight = await fetch(`${base}/sse`, {
      method: "OPTIONS",
      headers: { Origin: "https://chatgpt.com" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://chatgpt.com");

    const client = new Client({ name: "local-test", version: "1" });
    try {
      await client.connect(new SSEClientTransport(new URL(`${base}/sse`), {
        requestInit: { headers: { "x-isymcp-token": token } },
      }));
      const catalog = await client.listTools(undefined, { timeout: 2000 });
      expect(catalog.tools.map((tool) => tool.name)).toContain("isymcp_get_console_log");
    } finally {
      await client.close();
    }
  });
});
