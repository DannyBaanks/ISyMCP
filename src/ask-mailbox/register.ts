// src/ask-mailbox/register.ts — Tool MCP `ask_reply` (= gateway `ask.reply`).
//
// Sin gate de permisos a propósito: la autoridad es el token de un solo uso que el worker puso en
// su pregunta. La tool solo deja texto en el buzón local (dato, nunca orden) y pega en el panel del
// worker un aviso FIJO generado por ISyMCP; el texto de GPT no llega a ninguna terminal.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { answerWithToken, isAnswerErr, MAX_REPLY_CHARS, type MailboxDeps } from "./service";

export interface AskActionResult {
  ok: boolean;
  result: unknown;
  error?: string;
}

export function askReplyAction(args: Record<string, any>, deps: MailboxDeps = {}): AskActionResult {
  const r = answerWithToken(String(args.token ?? ""), String(args.text ?? args.reply ?? ""), deps);
  if (isAnswerErr(r)) return { ok: false, result: r.ticket ? { id: r.ticket.id, state: r.ticket.state } : null, error: r.error };
  return {
    ok: true,
    result: {
      id: r.ticket.id,
      state: r.ticket.state,
      chars: r.ticket.reply?.length ?? 0,
      reply_sha256: r.ticket.reply_sha256,
      woke_worker: r.wake.delivered,
      wake: r.wake.reason,
      note: "Respuesta entregada al buzón del worker. El token ya no sirve; no hace falta repetirla en el chat.",
    },
  };
}

export function registerAskMailboxTools(server: McpServer): void {
  server.registerTool(
    "ask_reply",
    {
      description:
        "Responde a una pregunta asíncrona de un agente local (`isymcp ask --async`). Úsala SOLO cuando el mensaje traiga un token isyask-…: pásalo tal cual y tu respuesta completa en text. Entrega la respuesta al buzón del agente y lo despierta. El token sirve una vez y caduca.",
      inputSchema: {
        token: z.string().describe("Token del mensaje: isyask-<32 hex>"),
        text: z.string().max(MAX_REPLY_CHARS).describe("Tu respuesta completa para el agente"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      const r = askReplyAction(input);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(r.ok ? r.result : { error: r.error, ...(r.result ? { ticket: r.result } : {}) }, null, 2) }],
        isError: !r.ok,
      };
    },
  );
}
