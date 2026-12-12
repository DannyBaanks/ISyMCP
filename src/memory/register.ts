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
import { EVIDENCE_LEVELS, SENSITIVITY_LEVELS } from "./policy";
import {
  memoryAdd,
  memoryContext,
  memoryExport,
  memoryForget,
  memoryHistory,
  memoryImport,
  memoryProjects,
  memoryRecall,
  memoryShow,
  memoryUpdate,
  type MemoryServiceOptions,
} from "./service";

const spaceQueryEnum = z.enum(["all", "shared", "agent", "personal"]);
const spaceWriteEnum = z.enum(["agent", "shared", "personal"]);
const evidenceEnum = z.enum(EVIDENCE_LEVELS as [string, ...string[]]);
const sensitivityEnum = z.enum(SENSITIVITY_LEVELS as [string, ...string[]]);
const claimKindEnum = z.enum(["user_statement", "observation", "inference"]);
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
        "Lista los proyectos o categorías disponibles en ISyMem (L0/L1): conteo de memorias, todos/fails abiertos, espacios personales por agente y contexto personal del usuario (`personal:<user>`). No requiere turn_token.",
      inputSchema: {
        space: spaceQueryEnum.optional().default("all").describe("Espacio a consultar: 'all', 'shared', 'agent' o 'personal'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt', ej. 'claude', 'codex', 'gemini')."),
        user: z.string().max(32).optional().describe("ID de usuario para space='personal' (por defecto configurado por política)."),
      },
    },
    runTraced("memory_projects", (i) => memoryProjects(i, opts)),
  );

  server.registerTool(
    "memory_context",
    {
      description:
        "Recupera el contexto compacto de un proyecto o categoría personal (L1 tarjeta + L2 anclas filtradas: open, rules, state, fails, todo, ideas, done, all) sin leer notas completas innecesarias.",
      inputSchema: {
        project: z.string().min(1).max(64).describe("Nombre del proyecto en shared/agent o categoría en personal (ej. 'identity', 'interests', 'communication', 'instructions', 'ecosystem')."),
        kinds: z
          .array(z.enum(["open", "all", "done", "fail", "fails", "todo", "todos", "rules", "rule", "state", "ideas", "idea"]))
          .optional()
          .describe("Tipos de anclas L2 a incluir (por defecto ['open', 'rules'])."),
        include_anchors: z.boolean().optional().default(true).describe("false para devolver solo la tarjeta L1."),
        space: spaceQueryEnum.optional().default("all").describe("Espacio: 'all', 'shared', 'agent' o 'personal'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        user: z.string().max(32).optional().describe("ID de usuario para space='personal'."),
      },
    },
    runTraced("memory_context", (i) => memoryContext(i, opts)),
  );

  server.registerTool(
    "memory_recall",
    {
      description:
        "Busca recuerdos relevantes por ranking (y fallback literal) respetando niveles progresivos de ISyMem. Distingue claramente entre banco compartido ('shared'), memoria del agente ('agent:<id>') y contexto personal del usuario ('personal:<user>').",
      inputSchema: {
        query: z.string().min(1).max(400).describe("Consulta en español o inglés sobre lo que quieres recordar o investigar."),
        limit: z.number().int().min(1).max(20).optional().default(6).describe("Máximo de resultados por espacio (por defecto 6)."),
        show: z.boolean().optional().default(false).describe("true para incluir el texto completo de cada hit (L3)."),
        space: spaceQueryEnum.optional().default("all").describe("Espacio: 'all', 'shared', 'agent' o 'personal'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        user: z.string().max(32).optional().describe("ID de usuario para space='personal'."),
        literal_fallback: z.boolean().optional().default(true).describe("Si recall no halla hits, intenta búsqueda literal."),
      },
    },
    runTraced("memory_recall", (i) => memoryRecall(i, opts)),
  );

  server.registerTool(
    "memory_show",
    {
      description:
        "Recupera una nota completa de ISyMem (L3) con sus metadatos (autor, fecha, nivel de evidencia, procedencia, sensibilidad) y enlaces [[links]]/backlinks. Usa 'MEMORY' para ver el índice L0.",
      inputSchema: {
        slug: z.string().min(1).max(120).describe("Slug de la nota (sin .md) o 'MEMORY' para el índice L0."),
        space: spaceQueryEnum.optional().default("all").describe("Espacio: 'all', 'shared', 'agent' o 'personal'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        user: z.string().max(32).optional().describe("ID de usuario para space='personal'."),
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
        "Rechaza secretos automáticamente. Nunca otorga permisos de ejecución. " +
        "La respuesta incluye `destination` (visibilidad, persistencia, discoverable_by_others) y `warnings`: si no pasas space, una nota de proyecto queda privada y se avisa con DESTINATION_IMPLICIT; pregunta a Danny antes de publicarla en shared. Privado no equivale a temporal.",
      inputSchema: {
        space: spaceWriteEnum.optional().describe("Destino: 'agent' (espacio del agente, por defecto si omites space), 'shared' (banco compartido, visible para otros agentes) o 'personal' (contexto personal del usuario)."),
        destination: z.enum(["shared", "private"]).optional().describe("Contrato: 'shared' rechaza la escritura si el destino efectivo no es compartido; 'private' rechaza si lo es. Omitido = sin contrato, con aviso."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        user: z.string().max(32).optional().describe("ID de usuario para space='personal'."),
        author: z.string().max(32).optional().describe("Autor registrado en la nota (por defecto igual a agent)."),
        project: z.string().max(64).optional().describe("Proyecto asociado (en space='personal', categoría: identity, interests, relationships, history, projects, skills, thinking, communication, instructions, plans, lessons, ecosystem o personalizada)."),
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
        occurred_at: z.string().max(40).optional().describe("Fecha original del acontecimiento (YYYY-MM-DD / YYYY-MM / ISO-8601), distinta a la fecha de importación."),
        claim_kind: claimKindEnum.optional().describe("Naturaleza en space='personal': user_statement | observation | inference."),
        sensitivity: sensitivityEnum.optional().describe("Sensibilidad en space='personal': public | normal | sensitive | private."),
        evidence_quote: z.string().max(1000).optional().describe("Cita textual breve de respaldo si está disponible."),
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
        space: spaceWriteEnum.optional().default("agent").describe("Espacio a actualizar: 'agent', 'shared' o 'personal'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        user: z.string().max(32).optional().describe("ID de usuario para space='personal'."),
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
        space: spaceQueryEnum.optional().default("all").describe("Espacio: 'all', 'shared', 'agent' o 'personal'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        user: z.string().max(32).optional().describe("ID de usuario para space='personal'."),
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
        "Por defecto opera en space='agent'. Archivar en space='shared' o space='personal' está denegado salvo que el operador lo habilite explícitamente.",
      inputSchema: {
        slug: z.string().min(1).max(120).describe("Slug del recuerdo a archivar."),
        space: spaceWriteEnum.optional().default("agent").describe("Espacio: 'agent' (por defecto), 'shared' o 'personal'."),
        agent: z.string().max(32).optional().describe("Espacio personal de agente (por defecto 'chatgpt')."),
        user: z.string().max(32).optional().describe("ID de usuario para space='personal'."),
        reason: z.string().max(240).optional().describe("Motivo breve para dejar registrado en la auditoría."),
      },
    },
    runTraced("memory_forget", (i) => memoryForget(i, opts)),
  );

  server.registerTool(
    "memory_import",
    {
      description:
        "Importación masiva e incremental (formato isypc.v1) hacia el contexto personal del usuario (`personal:<user>`). " +
        "Soporta lotes, dry_run (previsualización sin escribir), deduplicación exacta y semántica, idempotencia, reanudación vía batch_id, preservación de contradicciones (nunca borra), procedencia multi-asistente y rechazo automático de secretos.",
      inputSchema: {
        user: z.string().max(32).optional().describe("ID de usuario destino en personal:<user> (por defecto el configurado por política)."),
        agent: z.string().max(32).optional().describe("Agente que realiza la importación."),
        batch_id: z.string().max(80).optional().describe("Identificador estable del lote para reanudación idempotente tras interrupciones."),
        migration_id: z.string().max(80).optional().describe("Identificador lógico de la migración (para lotes encadenados o Dual Mode)."),
        mode: z.enum(["simple", "complete"]).optional().default("complete").describe("Modo de migración: 'simple' (rápido, excluye sensibles por defecto y genera approval_digest) o 'complete' (exhaustivo por lotes)."),
        dry_run: z.boolean().optional().default(false).describe("true para previsualizar creaciones, duplicados, contradicciones, ítems sensibles y approval_digest sin escribir en disco."),
        source_assistant: z.string().max(32).optional().describe("Asistente de origen de los recuerdos (ej. 'chatgpt', 'gemini', 'claude')."),
        semantic_threshold: z.number().min(0.4).max(0.99).optional().default(0.72).describe("Umbral de similitud léxica para deduplicación semántica (por defecto 0.72)."),
        approved_payload_sha256: z.string().max(128).optional().describe("Digest de aprobación devuelto por dry_run/preview; valida que payload, destino y sensibilidad no hayan cambiado."),
        verbosity: z.enum(["quiet", "normal", "verbose", "audit"]).optional().describe("Nivel de detalle de salida: quiet | normal | verbose | audit."),
        items: z
          .array(
            z.object({
              id: z.string().max(120).optional(),
              slug: z.string().max(120).optional(),
              category: z.string().min(1).max(64),
              title: z.string().max(160).optional(),
              summary: z.string().max(260).optional(),
              content: z.string().max(20000),
              evidence_quote: z.string().max(1000).optional(),
              occurred_at: z.string().max(40).optional(),
              source_date: z.string().max(40).optional(),
              verification_hint: z.string().max(120).optional(),
              source_assistant: z.string().max(32).optional(),
              source: z.string().max(240).optional(),
              claim_kind: claimKindEnum.optional(),
              evidence: evidenceEnum.optional(),
              status: z.enum(["active", "superseded", "contradicted", "historical", "archived"]).optional(),
              sensitivity: sensitivityEnum.optional(),
              access_policy: z
                .object({
                  allow_agents: z.array(z.string().max(32)).optional(),
                  deny_agents: z.array(z.string().max(32)).optional(),
                })
                .optional(),
              links: z.array(z.string().max(120)).optional(),
              contradicts: z.array(z.string().max(120)).optional(),
              supersedes: z.string().max(120).optional(),
              relations: z
                .array(
                  z.object({
                    type: z.enum(["thematic", "supersedes", "corrects", "contradicts", "refines", "depends_on", "distinct_from"]),
                    target: z.string().max(120),
                  }),
                )
                .optional(),
            }),
          )
          .min(1)
          .max(100)
          .describe("Lote de unidades de conocimiento personal en formato isypc.v1."),
      },
    },
    runTraced("memory_import", (i) => memoryImport(i, opts)),
  );

  server.registerTool(
    "memory_export",
    {
      description:
        "Exporta el contexto personal del usuario (`personal:<user>`) en formato abierto y portable `isypc.v1` con manifest SHA-256, respetando categorías excluidas y nivel máximo de sensibilidad de la política.",
      inputSchema: {
        user: z.string().max(32).optional().describe("ID de usuario a exportar."),
        agent: z.string().max(32).optional().describe("Agente solicitante."),
        categories: z.array(z.string().max(64)).optional().describe("Filtrar solo a estas categorías."),
        max_sensitivity: sensitivityEnum.optional().describe("Tope de sensibilidad solicitado (nunca supera el de la política del operador)."),
      },
    },
    runTraced("memory_export", (i) => memoryExport(i, opts)),
  );
}
