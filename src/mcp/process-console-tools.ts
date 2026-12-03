// src/mcp/process-console-tools.ts — Tools MCP tipadas y DELGADAS para ChatGPT (.com y Dot).
//
// Mismo backend que el gateway (`isymcp(action='process.top'|'process.get'|'tui.consoles'|
// 'tui.message'|'tui.message_status')`): aquí solo hay schemas tipados para que el catálogo del
// cliente las muestre sin pasar por el glosario. Ninguna autoridad nueva: tui.message conserva
// su gate agent_spawn; las de lectura no tienen gate.
//
// Desactivables sin tocar código: ISYMCP_DISABLE_PROCESS_METRICS=1 / ISYMCP_DISABLE_CONSOLE_MESSAGE=1
// (no se registran y la acción del gateway responde *_disabled).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { dispatchIsyMcpAction } from "./gateway";
import { MESSAGE_ADAPTERS } from "../console-message";

function out(res: { ok: boolean; result: unknown; error?: string }) {
  const payload = res.ok ? res.result : { ok: false, error: res.error, ...(res.result ? { receipt: res.result } : {}) };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    ...(res.ok ? {} : { isError: true as const }),
  };
}

export function registerProcessConsoleTools(server: McpServer, env: Record<string, string | undefined> = process.env): string[] {
  const names: string[] = [];
  if (env.ISYMCP_DISABLE_PROCESS_METRICS !== "1") {
    server.registerTool(
      "process_top",
      {
        description:
          "Solo lectura. Procesos que más consumen la máquina de Danny (ISyTask, esquema isytask.process-metrics/v1): cpu_pct (% de TODA la máquina), " +
          "mem_private_bytes, io_bps, hilos, estado, pid/ppid e identidad (boot_id, pid, starttime). null + *_unknown = no medido, distinto de 0. " +
          "Sin argv ni entorno. console_id solo si el registro lo verifica; ver un proceso no da permiso para controlarlo.",
        inputSchema: {
          sort: z.enum(["cpu", "mem", "io", "pid"]).optional().describe("Orden (defecto cpu)"),
          limit: z.number().int().min(1).max(100).optional().describe("1..100 (defecto 10)"),
          min_cpu_pct: z.number().min(0).optional(),
          min_mem_bytes: z.number().min(0).optional(),
          min_io_bps: z.number().min(0).optional(),
          include_kernel: z.boolean().optional(),
        },
      },
      async (input) => out(await dispatchIsyMcpAction("process.top", input as Record<string, unknown>)),
    );
    server.registerTool(
      "process_get",
      {
        description:
          "Solo lectura. Detalle de un proceso por PID (mismo esquema que process_top). Con starttime_ticks/boot_id de una lectura anterior exige el MISMO proceso " +
          "(PID reciclado → identity_mismatch).",
        inputSchema: {
          pid: z.number().int().positive(),
          starttime_ticks: z.number().int().min(0).optional(),
          boot_id: z.string().max(64).optional(),
        },
      },
      async (input) => out(await dispatchIsyMcpAction("process.get", input as Record<string, unknown>)),
    );
    names.push("process_top", "process_get");
  }
  if (env.ISYMCP_DISABLE_CONSOLE_MESSAGE !== "1") {
    server.registerTool(
      "console_list",
      {
        description:
          "Solo lectura. Consolas TUI registradas en ISyMCP con su console_id exacto, agente, título, cwd, vivo/estado y si aceptan console_message_send " +
          "(message_capable). Úsala para elegir el destino exacto antes de enviar.",
        inputSchema: { limit: z.number().int().min(1).max(50).optional() },
      },
      async (input) => {
        const res = await dispatchIsyMcpAction("tui.consoles", { limit: input.limit ?? 20 });
        if (!res.ok || !Array.isArray(res.result)) return out(res);
        const rows = (res.result as Array<Record<string, any>>).map((c) => ({
          console_id: c.console_id,
          agent: c.agent,
          title: c.title,
          cwd: c.cwd,
          alive: c.alive,
          state: c.state,
          created_at: new Date(c.created_at).toISOString(),
          message_capable: Boolean(MESSAGE_ADAPTERS[c.agent] && c.tmux_session && c.alive === true),
        }));
        return out({ ok: true, result: rows });
      },
    );
    server.registerTool(
      "console_message_send",
      {
        description:
          "Escribe un mensaje de TEXTO LITERAL en el editor de UNA consola registrada (console_id exacto de console_list; hoy: claude) y lo envía. " +
          "Rehúsa si el editor no está vacío, hay un diálogo de confirmación, modo shell, otro proceso en primer plano o el destino cambió. " +
          "Recibo: PREPARED → DELIVERED_TO_EDITOR → SUBMITTED (enviar no prueba que el agente lo leyó). Si queda incierto NO reinyecta. " +
          "Requiere permiso agent_spawn del operador.",
        inputSchema: {
          console_id: z.string().regex(/^con-[a-f0-9]{8}$/).describe("console_id exacto de console_list"),
          text: z.string().min(1).max(4000).describe("Texto literal; multilínea = un mensaje. No empieces por / ! # ?"),
          message_id: z.string().regex(/^[A-Za-z0-9._:-]{8,64}$/).optional().describe("Idempotencia: el mismo id nunca se envía dos veces"),
          submit: z.boolean().optional().describe("false = dejar en el editor sin Enter"),
        },
      },
      async (input) => out(await dispatchIsyMcpAction("tui.message", input as Record<string, unknown>)),
    );
    server.registerTool(
      "console_message_status",
      {
        description: "Solo lectura. Recibo de un console_message_send por message_id (estado y línea de tiempo; nunca el texto).",
        inputSchema: { message_id: z.string().regex(/^[A-Za-z0-9._:-]{8,64}$/) },
      },
      async (input) => out(await dispatchIsyMcpAction("tui.message_status", input as Record<string, unknown>)),
    );
    names.push("console_list", "console_message_send", "console_message_status");
  }
  return names;
}
