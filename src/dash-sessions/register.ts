// src/dash-sessions/register.ts — Tools MCP `dash_sessions` y `dash_send`.
//
// Las dos comparten handler con las acciones del gateway `dash.sessions` / `dash.send`
// (src/mcp/gateway-actions.ts): misma autoridad por cualquiera de los dos caminos.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkGate } from "../permissions";
import { listDashSessions, sendToDashSession, type DashDeps, type DashName } from "./service";

export interface DashActionResult {
  ok: boolean;
  result: unknown;
  error?: string;
}

export function dashSessionsAction(args: Record<string, any>, deps: DashDeps = {}): DashActionResult {
  const dash: DashName | "all" = args.dash === "claude" || args.dash === "agy" ? args.dash : "all";
  const r = listDashSessions(
    { dash, limit: args.limit === undefined ? undefined : Number(args.limit), include_saved: args.include_saved !== false },
    deps,
  );
  const anyOk = Object.values(r.sources).some((s) => s.ok);
  return {
    ok: anyOk,
    result: {
      count: r.sessions.length,
      live: r.sessions.filter((s) => s.pid !== null).length,
      sources: r.sources,
      sessions: r.sessions,
    },
    error: anyOk ? undefined : "ningún dashboard respondió",
  };
}

export function dashSendAction(args: Record<string, any>, deps: DashDeps = {}): DashActionResult {
  const id = String(args.id ?? args.session_id ?? "");
  const text = String(args.text ?? args.message ?? "");
  if (!id) return { ok: false, result: null, error: "dash.send requiere 'id' (de dash_sessions)" };
  if (!text.trim()) return { ok: false, result: null, error: "dash.send requiere 'text'" };
  const gate = checkGate("agent_spawn", "dash.send", { id, text });
  if (!gate.ok) return { ok: false, result: null, error: gate.message };
  const r = sendToDashSession({ id, text, submit: args.submit !== false }, deps);
  return { ok: r.delivered, result: r, error: r.delivered ? undefined : r.reason };
}

function asText(r: DashActionResult) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(r.ok ? r.result : { error: r.error, ...(r.result ? { detail: r.result } : {}) }, null, 2) }],
    isError: !r.ok,
  };
}

export function registerDashSessionTools(server: McpServer): void {
  server.registerTool(
    "dash_sessions",
    {
      description:
        "Lista las sesiones de agentes de la máquina de Danny en claude-dash (Claude Code) y agy-dash (Antigravity): id estable ('claude:<uuid>' / 'agy:<uuid>'), estado (status busy/background/idle/saved/hibernated, con etiqueta En tarea/Libre/Guardado...), título, edad, % de contexto, carpeta, y si se le puede mandar un mensaje (deliverable). Vivas primero. Solo lectura.",
      inputSchema: {
        dash: z.enum(["all", "claude", "agy"]).optional().default("all").describe("Qué dashboard listar (por defecto los dos)"),
        limit: z.number().int().min(1).max(200).optional().default(40).describe("Máximo de sesiones por dashboard"),
        include_saved: z.boolean().optional().default(true).describe("false = solo sesiones vivas"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => asText(dashSessionsAction(input)),
  );

  server.registerTool(
    "dash_send",
    {
      description:
        "Manda un mensaje a UNA sesión viva de claude-dash o agy-dash, por el id que da dash_sessions: lo pega en su terminal como si Danny lo tecleara (multilínea = un solo mensaje) y pulsa Enter. Solo sesiones con deliverable=true; si la sesión está trabajando el mensaje queda en su cola.",
      inputSchema: {
        id: z.string().describe("Id de dash_sessions: 'claude:<uuid>' o 'agy:<uuid>' (vale un prefijo único de 8+ caracteres)"),
        text: z.string().describe("Mensaje a enviar (o un comando slash, ej. '/compact')"),
        submit: z.boolean().optional().default(true).describe("false = pegar sin pulsar Enter"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => asText(dashSendAction(input)),
  );
}
