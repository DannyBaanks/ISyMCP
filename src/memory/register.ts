// src/memory/register.ts — Registro de las 8 herramientas MCP de ISyMem × ISyMCP.
//
// Reglas aplicadas:
//  - Sin turn_token de Codex: el modelo recuerda y consulta sin emitir sesiones de shell.
//  - Sin `annotations` en server.registerTool (@rule#2ede): ChatGPT descarta silenciosamente
//    las tools cuyo tools/list incluye annotations.
//  - Cada llamada valida memory-policy.json en vivo, escribe auditoría en audit/memory.jsonl
//    y traza en mcp-trace.log.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { appendTrace } from "../tool-trace";
import { EVIDENCE_LEVELS } from "./policy";
import {
  memoryAdd,
  memoryContext,
  memoryForget,
  memoryHistory,
  memoryProjects,
  memoryRecall,
  memoryShow,
  memoryUpdate,
  type MemoryServiceOptions,
} from "./service";

const spaceQueryEnum = z.enum(["all", "shared", "agent"]);
const spaceWriteEnum = z.enum(["agent", "shared"]);
const evidenceEnum = z.enum(EVIDENCE_LEVELS as [string, ...string[]]);
const memoryTypeEnum = z.enum(["project", "feedback", "user", "reference"]);
const anchorKindEnum = z.enum(["fail", "todo", "rule", "state", "idea"]);

function runTraced(
  tool: string,
  fn: (input: any) => Record<string, unknown>,
) {
  return async (input: Record<string, unknown>) => {
    const callId = randomUUID();
    appendTrace("call", {
      tool,
      call_id: callId,
      agent: typeof input.agent === "string" ? input.agent : undefined,
      space: typeof input.space === "string" ? input.space : undefined,
      project: typeof input.project === "string" ? input.project : undefined,
      slug: typeof input.slug === "string" ? input.slug : undefined,
    });
    let payload: Record<string, unknown>;
    try {
      payload = fn(input);
    } catch (err) {
      payload = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const ok = payload.ok !== false;
    appendTrace("tool.result", {
      tool,
      call_id: callId,
      ok,
      error: ok ? undefined : String(payload.error ?? "").slice(0, 200),
    });
    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      isError: !ok,
    };
  };
}

export function registerMemoryTools(server: McpServer, opts?: MemoryServiceOptions): void {
  server.registerTool(
    "memory_projects",
    {
      description:
        "Lista los proyectos disponibles en ISyMem (L0/L1): conteo de memorias, todos/fails abiertos y espacios personales por agente. No requiere turn_token.",
      inputSchema: {
        space: spaceQueryEnum.optional().default("all").describe("Espacio a consultar: 'all' (shared + personal), 'shared' o 'agent'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt', ej. 'claude', 'codex', 'gemini')."),
      },
    },
    runTraced("memory_projects", (i) => memoryProjects(i, opts)),
  );

  server.registerTool(
    "memory_context",
    {
      description:
        "Recupera el contexto compacto de un proyecto (L1 tarjeta + L2 anclas filtradas: open, rules, state, fails, todo, ideas, done, all) sin leer notas completas innecesarias.",
      inputSchema: {
        project: z.string().min(1).max(64).describe("Nombre del proyecto en ISyMem (ej. 'isymcp', 'malbolge', 'isyinfer', 'isymusic', 'wins')."),
        kinds: z
          .array(z.enum(["open", "all", "done", "fail", "fails", "todo", "todos", "rules", "rule", "state", "ideas", "idea"]))
          .optional()
          .describe("Tipos de anclas L2 a incluir (por defecto ['open', 'rules'])."),
        include_anchors: z.boolean().optional().default(true).describe("false para devolver solo la tarjeta L1."),
        space: spaceQueryEnum.optional().default("all").describe("Espacio: 'all', 'shared' o 'agent'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
      },
    },
    runTraced("memory_context", (i) => memoryContext(i, opts)),
  );

  server.registerTool(
    "memory_recall",
    {
      description:
        "Busca recuerdos relevantes por ranking (y fallback literal) respetando niveles progresivos de ISyMem. Devuelve claramente qué proviene del banco compartido ('shared') y qué del espacio personal ('agent:<id>').",
      inputSchema: {
        query: z.string().min(1).max(400).describe("Consulta en español o inglés sobre lo que quieres recordar o investigar."),
        limit: z.number().int().min(1).max(20).optional().default(6).describe("Máximo de resultados por espacio (por defecto 6)."),
        show: z.boolean().optional().default(false).describe("true para incluir el texto completo de cada hit (L3)."),
        space: spaceQueryEnum.optional().default("all").describe("Espacio: 'all', 'shared' o 'agent'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        literal_fallback: z.boolean().optional().default(true).describe("Si recall no halla hits, intenta búsqueda literal."),
      },
    },
    runTraced("memory_recall", (i) => memoryRecall(i, opts)),
  );

  server.registerTool(
    "memory_show",
    {
      description:
        "Recupera una nota completa de ISyMem (L3) con sus metadatos (autor, fecha, nivel de evidencia, fuente, revisión) y enlaces [[links]]/backlinks. Usa 'MEMORY' para ver el índice L0.",
      inputSchema: {
        slug: z.string().min(1).max(120).describe("Slug de la nota (sin .md) o 'MEMORY' para el índice L0."),
        space: spaceQueryEnum.optional().default("all").describe("Espacio: 'all', 'shared' o 'agent'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        include_links: z.boolean().optional().default(true).describe("Incluir enlaces salientes y backlinks."),
      },
    },
    runTraced("memory_show", (i) => memoryShow(i, opts)),
  );

  server.registerTool(
    "memory_add",
    {
      description:
        "Guarda un hallazgo persistente en ISyMem (nota estructurada o ancla de 1 línea en el ledger de un proyecto). " +
        "Por defecto guarda en space='agent' (espacio personal del agente) para no mezclar hipótesis con hechos verificados; usa space='shared' para hechos verificados por proyecto. " +
        "Rechaza secretos automáticamente. Nunca otorga permisos de ejecución.",
      inputSchema: {
        space: spaceWriteEnum.optional().default("agent").describe("Destino: 'agent' (espacio personal, por defecto) o 'shared' (banco compartido por proyecto)."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        author: z.string().max(32).optional().describe("Autor registrado en la nota (por defecto igual a agent)."),
        project: z.string().max(64).optional().describe("Proyecto asociado (obligatorio si usas `kind`; en notas las agrupa bajo hub-<project>)."),
        kind: anchorKindEnum.optional().describe("Si se especifica, guarda un ancla de 1 línea en el ledger del proyecto: fail | todo | rule | state | idea."),
        text: z.string().max(2000).optional().describe("Texto del ancla (o respaldo de body)."),
        link: z.string().max(120).optional().describe("Slug enlazado como [[slug]] al guardar un ancla."),
        slug: z.string().max(120).optional().describe("Slug kebab-case para nota completa (se deriva de `name` si se omite)."),
        name: z.string().max(160).optional().describe("Título corto de la nota."),
        desc: z.string().max(260).optional().describe("Resumen en 1 línea (<150 chars recomendado)."),
        type: memoryTypeEnum.optional().default("project").describe("Tipo de nota: project | feedback | user | reference."),
        body: z.string().max(20000).optional().describe("Cuerpo con hechos, observaciones, hipótesis o decisiones."),
        why: z.string().max(4000).optional().describe("Por qué importa / incidente o razón."),
        how: z.string().max(4000).optional().describe("Cómo aplicar este conocimiento en el futuro."),
        evidence: evidenceEnum.optional().describe("Nivel de evidencia: hypothesis | observed | verified | demonstrated."),
        source: z.string().max(240).optional().describe("Fuente del recuerdo (conversación, benchmark, archivo, etc.)."),
        revision: z.string().max(120).optional().describe("Commit SHA, tag o revisión asociada."),
        verified_by: z.string().max(64).optional().describe("Quién verificó el hallazgo (ej. 'codex', 'gemini', 'danny')."),
      },
    },
    runTraced("memory_add", (i) => memoryAdd(i, opts)),
  );

  server.registerTool(
    "memory_update",
    {
      description:
        "Actualiza una memoria existente (anexa actualización por defecto, reemplaza con snapshot previo si mode='replace', cierra un ancla todo/fail si mode='close' o anchor_id, o promueve una observación personal al banco compartido con mode='promote').",
      inputSchema: {
        space: spaceWriteEnum.optional().default("agent").describe("Espacio a actualizar: 'agent' o 'shared'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        author: z.string().max(32).optional().describe("Autor de la actualización (por defecto igual a agent)."),
        mode: z.enum(["append", "replace", "close", "promote"]).optional().describe("Modo: append (anexar), replace (reescribir con snapshot), close (cerrar ancla) o promote (promover de agent a shared)."),
        slug: z.string().max(120).optional().describe("Slug de la nota a actualizar o promover."),
        anchor_id: z.string().max(16).optional().describe("ID hex de 4-8 chars del ancla a cerrar (ej. 'a1b2')."),
        note: z.string().max(500).optional().describe("Nota de cierre para el ancla (commit/evidencia)."),
        name: z.string().max(160).optional().describe("Nuevo título opcional."),
        desc: z.string().max(260).optional().describe("Nueva descripción de 1 línea opcional."),
        type: memoryTypeEnum.optional().describe("Nuevo tipo opcional."),
        project: z.string().max(64).optional().describe("Proyecto asociado opcional."),
        body: z.string().max(20000).optional().describe("Texto nuevo a anexar o reemplazar."),
        why: z.string().max(4000).optional().describe("Actualización del porqué."),
        how: z.string().max(4000).optional().describe("Actualización de cómo aplicar."),
        evidence: evidenceEnum.optional().describe("Nuevo nivel de evidencia: hypothesis | observed | verified | demonstrated."),
        source: z.string().max(240).optional().describe("Fuente de la actualización o verificación."),
        revision: z.string().max(120).optional().describe("Commit SHA o revisión verificada."),
        verified_by: z.string().max(64).optional().describe("Agente u operador que verificó."),
        supersedes: z.string().max(120).optional().describe("Slug anterior que esta nota reemplaza (`Supersedes [[slug]]`)."),
      },
    },
    runTraced("memory_update", (i) => memoryUpdate(i, opts)),
  );

  server.registerTool(
    "memory_history",
    {
      description:
        "Consulta el historial de snapshots/archivos de una nota o la evolución completa (ledger + auditoría reciente) de un proyecto en ISyMem.",
      inputSchema: {
        slug: z.string().max(120).optional().describe("Slug específico para listar sus snapshots y versiones archivadas."),
        project: z.string().max(64).optional().describe("Proyecto para incluir su línea de tiempo completa de anclas (--all)."),
        space: spaceQueryEnum.optional().default("all").describe("Espacio: 'all', 'shared' o 'agent'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        include_audit: z.boolean().optional().default(true).describe("Incluir registro de auditoría reciente de consultas/escrituras."),
        audit_limit: z.number().int().min(1).max(100).optional().default(15).describe("Máximo de eventos de auditoría a devolver."),
      },
    },
    runTraced("memory_history", (i) => memoryHistory(i, opts)),
  );

  server.registerTool(
    "memory_forget",
    {
      description:
        "Archiva de forma NO destructiva un recuerdo externo (`isymem archive <slug>`: mueve el archivo a archive/ y quita su entrada del índice; siempre restaurable). " +
        "Por defecto opera en space='agent'. Archivar en space='shared' está denegado salvo que el operador lo habilite explícitamente.",
      inputSchema: {
        slug: z.string().min(1).max(120).describe("Slug del recuerdo a archivar."),
        space: spaceWriteEnum.optional().default("agent").describe("Espacio: 'agent' (por defecto) o 'shared' (requiere permiso forget_shared)."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        reason: z.string().max(240).optional().describe("Motivo breve para dejar registrado en la auditoría."),
      },
    },
    runTraced("memory_forget", (i) => memoryForget(i, opts)),
  );
}
