#!/usr/bin/env bun
// src/mcp/http-server.ts — Servidor MCP Streamable HTTP (SSE) de solo lectura para ChatGPT (CC-04)
import http from "node:http";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createReadOnlyMcpServer } from "./readonly";
import { VIDEO_LIBRARY_TOOL, VIDEO_PREVIEW_TOOL } from "../control-center/video";
import { GITHUB_EXPLORE_TOOL } from "../control-center/github";
import { guardLocalRequest, TOKEN_HEADER } from "../local-guard";

const PORT = Number(process.env.ISYMCP_MCP_HTTP_PORT || 8794);
const HOST = "127.0.0.1";
const CHATGPT_ORIGINS = ["https://chatgpt.com"];

export function createMcpHttpServer(port = PORT, host = HOST): http.Server {
  const sessions = new Map<string, { transport: SSEServerTransport; server: any }>();
  const base = `http://${host}:${port}`;

  const server = http.createServer(async (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", base);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const health = req.method === "GET" && url.pathname === "/health";
    const headers = new Headers({ host: req.headers.host ?? "" });
    for (const name of ["origin", "authorization", TOKEN_HEADER]) {
      const value = req.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    // Validate only request metadata here. The SDK consumes the original POST body.
    const denied = guardLocalRequest(new Request(base, { headers }), {
      loopbackOnly: true,
      additionalOrigins: CHATGPT_ORIGINS,
      requireToken: !health && req.method !== "OPTIONS",
      allowBearer: true,
    });
    if (denied) {
      res.writeHead(denied.status, { "Content-Type": "application/json" });
      const { error } = await denied.json() as { error: { type: string; message: string } };
      res.end(JSON.stringify({ error: error.type, message: error.message }));
      return;
    }

    const origin = headers.get("origin");
    res.setHeader("Vary", "Origin");
    if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", `Content-Type, Authorization, MCP-Protocol-Version, ${TOKEN_HEADER}`);
    res.setHeader("Cache-Control", "no-store");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // 2. Health check
    if (health) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          transport: "mcp-sse",
          profile: "readonly",
          active_sessions: sessions.size,
          tools_count: 11,
          allowed_tools: [
            "isymcp_control_center_request",
            "isymcp_get_overview",
            "isymcp_get_glossary",
            "isymcp_get_tasks",
            "isymcp_get_protocol",
            "isymcp_get_consoles",
            "isymcp_get_console_log",
            "isymcp_open_control_center",
            VIDEO_LIBRARY_TOOL,
            VIDEO_PREVIEW_TOOL,
            GITHUB_EXPLORE_TOOL,
          ],
          resources_count: 3,
          allowed_resources: [
            "isymcp://protocol/agents.md",
            "ui://isymcp/control-center",
            "ui://widgets/control-center",
          ],
        })
      );
      return;
    }

    // 3. GET /sse — Iniciar sesión SSE Streamable
    if (req.method === "GET" && (url.pathname === "/sse" || url.pathname === "/mcp/sse")) {
      const mcpServer = createReadOnlyMcpServer();
      const transport = new SSEServerTransport("/messages", res);
      const sessionId = transport.sessionId;

      sessions.set(sessionId, { transport, server: mcpServer });

      res.once("close", () => {
        sessions.delete(sessionId);
      });

      await mcpServer.connect(transport);
      return;
    }

    // 4. POST /messages — Despacho de JSON-RPC a la sesión activa
    if (req.method === "POST" && (url.pathname === "/messages" || url.pathname === "/mcp/messages")) {
      const sessionId = url.searchParams.get("sessionId");
      if (!sessionId || !sessions.has(sessionId)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_session", message: "Sesión SSE no encontrada o cerrada" }));
        return;
      }

      const active = sessions.get(sessionId)!;
      await active.transport.handlePostMessage(req, res);
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  return server;
}

if (import.meta.main) {
  const srv = createMcpHttpServer(PORT, HOST);
  srv.listen(PORT, HOST, () => {
    console.log(`[ISyMCP] Servidor MCP Streamable HTTP (SSE) activo en http://${HOST}:${PORT}/sse`);
    console.log(`[ISyMCP] Herramientas de solo lectura listas para conexión con ChatGPT.`);
  });
}
