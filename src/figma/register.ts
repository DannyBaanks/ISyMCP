// src/figma/register.ts — Tools MCP de `isymcp-figma`.
// Servidor propio asíncrono optimizado para ISyMCP Hub sobre la Figma REST API oficial.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FigmaClient, figmaTokenFilePath, resolveFigmaToken } from "./client";
import { buildFileOutline, compactTree, extractTokens, formatTokens, searchNodes } from "./extract";
import { FigmaJobManager } from "./jobs";
import { normalizeNodeId, parseFigmaTarget } from "./url";

function okJson(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function errJson(message: string, code = "FIGMA_ERROR") {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error_code: code, error: message }, null, 2) }],
    isError: true,
  };
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const localReadOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function registerFigmaTools(
  server: McpServer,
  deps?: { client?: FigmaClient; jobs?: FigmaJobManager },
): void {
  const client = deps?.client ?? new FigmaClient();
  const jobs = deps?.jobs ?? new FigmaJobManager();

  server.registerTool(
    "figma_status",
    {
      description:
        "Estado de `isymcp-figma`: verifica si hay token configurado (nunca lo imprime), estadísticas de caché en disco, " +
        "estado de rate-limit y jobs asíncronos activos/recientes.",
      inputSchema: {},
      annotations: localReadOnly,
    },
    async () => {
      const auth = resolveFigmaToken();
      const recent = jobs.listJobs(10);
      return okJson({
        ok: true,
        authenticated: Boolean(auth.token),
        token_source: auth.source,
        token_file_hint: figmaTokenFilePath(),
        rate_limit: client.getRateState(),
        cache: client.getCacheStats(),
        active_jobs: recent.filter((j) => j.state === "queued" || j.state === "running").length,
        recent_jobs: recent.map((j) => ({
          job_id: j.job_id,
          kind: j.kind,
          state: j.state,
          file_key: j.file_key,
          progress: `${j.completed}/${j.total}`,
          updated_at: j.updated_at,
        })),
      });
    },
  );

  server.registerTool(
    "figma_parse_url",
    {
      description:
        "Extrae `file_key`, `node_id` normalizado (`12-34` -> `12:34`), tipo y título de cualquier URL de Figma (offline, sin API).",
      inputSchema: {
        target: z.string().describe("URL completa de Figma o file_key directo"),
        node_id: z.string().optional().describe("Opcional: node_id explícito para sobrescribir el de la URL"),
      },
      annotations: localReadOnly,
    },
    async (args) => {
      try {
        return okJson({ ok: true, ...parseFigmaTarget(args.target, args.node_id) });
      } catch (err) {
        return errJson(err instanceof Error ? err.message : String(err), "INVALID_TARGET");
      }
    },
  );

  server.registerTool(
    "figma_file_outline",
    {
      description:
        "Resumen ultracompacto de un archivo de Figma (páginas, frames principales, conteo de componentes/estilos y versión) " +
        "usando caché en disco. Con `async_prefetch=true` descarga el árbol completo en segundo plano y devuelve `job_id` al instante.",
      inputSchema: {
        target: z.string().describe("URL de Figma o file_key"),
        depth: z.number().int().min(1).max(4).optional().describe("Profundidad de la petición REST (por defecto 2, ultra rápido)"),
        force_refresh: z.boolean().optional().describe("Ignora caché y vuelve a consultar Figma"),
        async_prefetch: z.boolean().optional().describe("Si true, lanza la descarga completa en segundo plano y devuelve job_id"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const ref = parseFigmaTarget(args.target);
        if (args.async_prefetch) {
          const job = jobs.startPrefetchFile(client, ref.file_key, { force_refresh: args.force_refresh });
          return okJson({ ok: true, async: true, job });
        }
        const res = await client.getFile(ref.file_key, {
          depth: args.depth ?? 2,
          force_refresh: args.force_refresh,
        });
        return okJson({
          ok: true,
          file_key: ref.file_key,
          from_cache: res.from_cache,
          outline: buildFileOutline(res.data),
        });
      } catch (err) {
        return errJson(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "figma_inspect_node",
    {
      description:
        "Inspecciona un nodo/frame concreto (acepta URL con `?node-id=...` o `file_key` + `node_id`) y devuelve un árbol semántico " +
        "podado (Auto Layout, padding, gap, colores hex, tipografía, radios, sombras, texto) con presupuesto acotado de nodos.",
      inputSchema: {
        target: z.string().describe("URL de Figma (con node-id) o file_key"),
        node_id: z.string().optional().describe("node_id explícito si no viene en la URL (acepta 12-34 o 12:34)"),
        max_depth: z.number().int().min(1).max(12).optional().describe("Profundidad máxima del árbol podado (por defecto 6)"),
        max_nodes: z.number().int().min(10).max(1000).optional().describe("Presupuesto máximo de nodos emitidos (por defecto 250)"),
        include_hidden: z.boolean().optional().describe("Incluir capas ocultas (por defecto false)"),
        force_refresh: z.boolean().optional().describe("Ignorar caché local"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const ref = parseFigmaTarget(args.target, args.node_id);
        if (!ref.node_id) {
          return errJson("Falta `node_id` (en la URL `?node-id=...` o como argumento).", "MISSING_NODE_ID");
        }
        const res = await client.getFileNodes(ref.file_key, [ref.node_id], { force_refresh: args.force_refresh });
        const entry = res.data.nodes?.[ref.node_id];
        if (!entry?.document) {
          return errJson(`Nodo ${ref.node_id} no encontrado en ${ref.file_key}.`, "NODE_NOT_FOUND");
        }
        const pruned = compactTree(entry.document, {
          max_depth: args.max_depth,
          max_nodes: args.max_nodes,
          include_hidden: args.include_hidden,
        });
        return okJson({
          ok: true,
          file_key: ref.file_key,
          file_name: res.data.name,
          version: res.data.version,
          node_id: ref.node_id,
          from_cache: res.from_cache,
          nodes_emitted: pruned.nodes_emitted,
          truncated: pruned.truncated,
          tree: pruned.tree,
        });
      } catch (err) {
        return errJson(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "figma_search_nodes",
    {
      description:
        "Búsqueda local instantánea sobre un archivo de Figma (en caché) por nombre, tipo (`FRAME`, `COMPONENT`, `INSTANCE`, `TEXT`, etc.) " +
        "o texto contenido. Ideal para localizar node_ids sin bajar el JSON entero al contexto.",
      inputSchema: {
        target: z.string().describe("URL de Figma o file_key"),
        query: z.string().optional().describe("Subcadena a buscar en nombre o texto (case-insensitive)"),
        types: z.array(z.string()).optional().describe("Filtro de tipos Figma (ej. ['FRAME', 'COMPONENT', 'TEXT'])"),
        text_only: z.boolean().optional().describe("Solo nodos con texto (`characters`)"),
        limit: z.number().int().min(1).max(200).optional().describe("Máximo de coincidencias (por defecto 50)"),
        force_refresh: z.boolean().optional().describe("Ignorar caché local"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const ref = parseFigmaTarget(args.target);
        const res = await client.getFile(ref.file_key, { force_refresh: args.force_refresh });
        const matches = searchNodes(res.data.document, {
          query: args.query,
          types: args.types,
          text_only: args.text_only,
          limit: args.limit,
        });
        return okJson({
          ok: true,
          file_key: ref.file_key,
          from_cache: res.from_cache,
          count: matches.length,
          matches,
        });
      } catch (err) {
        return errJson(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "figma_extract_tokens",
    {
      description:
        "Extrae localmente design tokens (paleta de colores hex con frecuencia, tipografía, radios, espaciados y sombras) " +
        "de un archivo completo o de un nodo/frame concreto, y los exporta en `json`, `css` (:root), `tailwind` o `swiftui`.",
      inputSchema: {
        target: z.string().describe("URL de Figma (archivo o nodo) o file_key"),
        node_id: z.string().optional().describe("Opcional: limitar extracción a un nodo/frame específico"),
        format: z.enum(["json", "css", "tailwind", "swiftui"]).optional().describe("Formato de salida (por defecto json)"),
        force_refresh: z.boolean().optional().describe("Ignorar caché local"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const ref = parseFigmaTarget(args.target, args.node_id);
        let rootNode;
        let fromCache = false;
        if (ref.node_id) {
          const res = await client.getFileNodes(ref.file_key, [ref.node_id], { force_refresh: args.force_refresh });
          rootNode = res.data.nodes?.[ref.node_id]?.document;
          fromCache = res.from_cache;
          if (!rootNode) return errJson(`Nodo ${ref.node_id} no encontrado.`, "NODE_NOT_FOUND");
        } else {
          const res = await client.getFile(ref.file_key, { force_refresh: args.force_refresh });
          rootNode = res.data.document;
          fromCache = res.from_cache;
        }
        const tokens = extractTokens(rootNode);
        const fmt = args.format ?? "json";
        if (fmt === "json") {
          return okJson({ ok: true, file_key: ref.file_key, node_id: ref.node_id, from_cache: fromCache, tokens });
        }
        return okJson({
          ok: true,
          file_key: ref.file_key,
          node_id: ref.node_id,
          from_cache: fromCache,
          format: fmt,
          summary: {
            colors: tokens.colors.length,
            typography: tokens.typography.length,
            radii: tokens.radii.length,
            spacings: tokens.spacings.length,
            shadows: tokens.shadows.length,
          },
          code: formatTokens(tokens, fmt),
        });
      } catch (err) {
        return errJson(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "figma_export_batch",
    {
      description:
        "Exporta 1..N nodos de Figma en lote (PNG/SVG/PDF/JPG, escala 1-4) de forma ASÍNCRONA: pide renders en chunks, " +
        "descarga en paralelo y genera `manifest.json` con SHA-256. Devuelve `job_id` inmediato o espera hasta `wait_ms`.",
      inputSchema: {
        target: z.string().describe("URL de Figma o file_key"),
        node_ids: z.array(z.string()).min(1).max(200).describe("Lista de node_ids a exportar (acepta 12-34 o 12:34)"),
        format: z.enum(["png", "jpg", "svg", "pdf"]).optional().describe("Formato de imagen (por defecto png)"),
        scale: z.number().min(0.01).max(4).optional().describe("Escala de renderizado (por defecto 2)"),
        output_dir: z.string().optional().describe("Directorio destino (por defecto ~/.codex-web-http/figma/exports/<job_id>)"),
        concurrency: z.number().int().min(1).max(8).optional().describe("Descargas paralelas (por defecto 4)"),
        wait_ms: z.number().int().min(0).max(30_000).optional().describe("Espera acotada opcional en ms antes de devolver estado (0 = 100% inmediato)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const ref = parseFigmaTarget(args.target);
        const normalized = args.node_ids.map((id) => normalizeNodeId(id) ?? id);
        const started = jobs.startExportBatch(client, {
          file_key: ref.file_key,
          node_ids: normalized,
          format: args.format ?? "png",
          scale: args.scale ?? 2,
          output_dir: args.output_dir,
          concurrency: args.concurrency,
        });
        const finalJob =
          args.wait_ms && args.wait_ms > 0
            ? (await jobs.waitForJob(started.job_id, args.wait_ms)) ?? started
            : started;
        return okJson({ ok: true, job: finalJob });
      } catch (err) {
        return errJson(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "figma_job_status",
    {
      description:
        "Consulta el progreso, artefactos descargados y manifest SHA-256 de un job asíncrono (`job_id`), o lista los jobs recientes.",
      inputSchema: {
        job_id: z.string().optional().describe("ID del job a consultar (si se omite, lista los recientes)"),
        wait_ms: z.number().int().min(0).max(30_000).optional().describe("Opcional: esperar hasta N ms si el job sigue corriendo"),
        limit: z.number().int().min(1).max(100).optional().describe("Máximo de jobs al listar (por defecto 20)"),
      },
      annotations: localReadOnly,
    },
    async (args) => {
      if (args.job_id) {
        const job =
          args.wait_ms && args.wait_ms > 0
            ? await jobs.waitForJob(args.job_id, args.wait_ms)
            : jobs.getJob(args.job_id);
        if (!job) return errJson(`Job no encontrado: ${args.job_id}`, "JOB_NOT_FOUND");
        return okJson({ ok: true, job });
      }
      return okJson({ ok: true, jobs: jobs.listJobs(args.limit ?? 20) });
    },
  );

  server.registerTool(
    "figma_comments",
    {
      description:
        "Lee comentarios de un archivo de Figma (filtrables por no resueltos o `node_id`) o publica un comentario nuevo si `action='post'`.",
      inputSchema: {
        target: z.string().describe("URL de Figma o file_key"),
        action: z.enum(["list", "post"]).optional().describe("'list' (por defecto) o 'post'"),
        unresolved_only: z.boolean().optional().describe("En 'list': devolver solo comentarios abiertos"),
        node_id: z.string().optional().describe("Filtrar por node_id en 'list' o anclar el comentario en 'post'"),
        message: z.string().optional().describe("Texto del comentario (obligatorio cuando action='post')"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const ref = parseFigmaTarget(args.target, args.node_id);
        if (args.action === "post") {
          const msg = args.message?.trim();
          if (!msg) return errJson("Se requiere `message` para publicar un comentario.", "MISSING_MESSAGE");
          const res = await client.postComment(ref.file_key, msg, ref.node_id);
          return okJson({ ok: true, posted: res.data });
        }
        const res = await client.getComments(ref.file_key);
        let list = res.data.comments ?? [];
        if (args.unresolved_only) list = list.filter((c) => !c.resolved_at);
        if (ref.node_id) list = list.filter((c) => c.client_meta?.node_id === ref.node_id);
        return okJson({
          ok: true,
          file_key: ref.file_key,
          from_cache: res.from_cache,
          count: list.length,
          comments: list.map((c) => ({
            id: c.id,
            author: c.user?.handle ?? c.user?.id,
            message: c.message,
            created_at: c.created_at,
            resolved: Boolean(c.resolved_at),
            node_id: c.client_meta?.node_id,
          })),
        });
      } catch (err) {
        return errJson(err instanceof Error ? err.message : String(err));
      }
    },
  );
}
