// MCP transport for the same API used by the local Control Center.
// The iframe never contacts loopback or executes commands on its own.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const PATHS = [
  "/api/control-center/agents", "/api/control-center/diagnostic", "/api/control-center/overview", "/api/control-center/glossary",
  "/api/control-center/tasks", "/api/control-center/protocol",
  "/api/control-center/dispatch", "/api/control-center/cli",
  "/api/control-center/tasks/approve",
] as const;

export function registerControlCenterAppTool(server: McpServer, readOnly: boolean): void {
  server.registerTool("isymcp_control_center_request", {
    title: "ISyMCP Control Center API",
    description: "Transporta las solicitudes del panel embebido al router real de ISyMCP, conservando validación, resultados y confirmaciones del operador.",
    inputSchema: {
      path: z.enum(PATHS),
      method: z.enum(["GET", "POST"]).default("GET"),
      limit: z.number().int().min(1).max(100).optional(),
      body: z.record(z.string(), z.unknown()).optional(),
    },
    _meta: { ui: { visibility: ["app"] } },
    annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: !readOnly },
  }, async ({ path, method, limit, body }) => {
    // The readonly profile keeps its promise even if an app asks for a write.
    if (readOnly && method !== "GET") {
      const payload = { status: 403, contentType: "application/json", body: { ok: false, error: "Este servidor está en modo de solo lectura." } };
      return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
    }
    const { handleControlCenterApi } = await import("../control-center/router");
    const url = new URL(path, "http://127.0.0.1");
    if (limit !== undefined) url.searchParams.set("limit", String(limit));
    const request = new Request(url, {
      method,
      ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) } : {}),
    });
    const response = await handleControlCenterApi(request, url);
    const contentType = response.headers.get("content-type") || "text/plain";
    const responseBody = contentType.includes("application/json") ? await response.json() : await response.text();
    const payload = { status: response.status, contentType, body: responseBody };
    // structuredContent is the app's data contract. Text is only a fallback for
    // older hosts and must not be concatenated with host-added commentary.
    return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
  });
}
