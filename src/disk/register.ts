// src/disk/register.ts — Tools MCP de `isymcp-disk`.
//
// Contrato:
//   disk_view    read-only: vista completa estilo GNOME Baobab (motor paralelo Zig
//                `baobab_zig_scan` + árbol jerárquico con %, elementos y mtime +
//                gráfico visual PNG de anillos/árbol devuelto como imagen MCP).
//   disk_report  read-only: qué ocupa cuánto (directorios y, opcional, archivos).
//   disk_plan    read-only: manifiesto de limpieza con riesgo + comando de
//                reconstrucción, persistido bajo un plan_id verificable.
//   disk_apply   efectos: borra SOLO items de un plan persistido, dry-run por
//                defecto, allowlist de raíces y recibo JSON.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { allowedRoots, classify, isProposable } from "./policy";
import { humanBytes } from "./scan";
import { runDiskDuplicates } from "./duplicates";
import { runDiskApply, runDiskPlan, runDiskReport, runDiskView } from "./service";

export { humanBytes };

function okJson(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function errJson(message: string, code = "DISK_ERROR") {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error_code: code, error: message }, null, 2) }],
    isError: true,
  };
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function registerDiskTools(server: McpServer): void {
  server.registerTool(
    "disk_view",
    {
      description:
        "Vista interactiva de espacio en disco estilo GNOME Baobab impulsada por el escáner paralelo Zig (`baobab_zig_scan`). " +
        "Devuelve en una sola pasada el árbol jerárquico ordenado por tamaño (con %, elementos, fecha de modificación y clasificación " +
        "cache/build/vcs/keep), los archivos individuales más grandes, un resumen ASCII Y un gráfico visual PNG estilo Baobab " +
        "(gráfico de anillos / sunburst o gráfico de árbol / treemap) como imagen MCP para inspección visual directa. Solo lectura.",
      inputSchema: {
        path: z.string().optional().describe("Ruta a inspeccionar (por defecto $HOME). Acepta ~/..."),
        depth: z.number().int().min(1).max(5).optional().describe("Profundidad del árbol y anillos (1-5, por defecto 3)"),
        chart: z
          .enum(["ring", "treemap", "none"])
          .optional()
          .describe("Tipo de gráfico visual PNG: 'ring' (gráfico de anillos/sunburst, por defecto), 'treemap' (gráfico de árbol), o 'none' (solo datos/ASCII)"),
        max_children: z.number().int().min(1).max(100).optional().describe("Máximo de hijos por nivel del árbol (por defecto 20)"),
        min_size_mb: z.number().nonnegative().optional().describe("Oculta nodos menores a este tamaño en MiB (por defecto 0)"),
        min_percent: z.number().min(0).max(100).optional().describe("Oculta nodos por debajo de este % de su padre (por defecto 0)"),
        top_files: z.number().int().min(0).max(100).optional().describe("Cantidad de archivos individuales más grandes a incluir en la misma pasada (por defecto 10)"),
        min_file_size_mb: z.number().nonnegative().optional().describe("Tamaño mínimo de archivo para top_files en MiB (por defecto 10)"),
        include_image: z.boolean().optional().describe("Incluir el bloque visual MCP image/png (por defecto true cuando chart != 'none')"),
        compact: z.boolean().optional().describe("Compacta el JSON del árbol a 2 niveles para respuestas ágiles en LLM (por defecto true; el PNG siempre usa depth completo)"),
        output: z.string().optional().describe("Ruta opcional donde guardar el PNG generado"),
        timeout_ms: z.number().int().min(1000).max(600_000).optional().describe("Presupuesto de tiempo en ms (por defecto 180000)"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const res = await runDiskView(args);
        const { _mcp_image, ...meta } = res as Record<string, unknown> & {
          _mcp_image?: { data: string; mimeType: string };
        };
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(meta, null, 2) },
            ...(_mcp_image ? [{ type: "image" as const, data: _mcp_image.data, mimeType: _mcp_image.mimeType }] : []),
          ],
        };
      } catch (error) {
        return errJson((error as Error).message);
      }
    },
  );

  server.registerTool(
    "disk_duplicates",
    {
      description:
        "Detecta archivos repetidos exactos ordenados por espacio desperdiciado ((copias - 1) * peso), usando embudo de 3 etapas en Zig " +
        "(tamaño -> BLAKE3 parcial 8 KiB -> BLAKE3 completo; ignora hardlinks y .git por defecto). Para cada copia reporta estado Git " +
        "(tracked_clean / tracked_modified / untracked 'sin commit' / not_in_git) y sugiere qué copia conservar (`keep`) y cuáles " +
        "puedes eliminar rápido (`remove` sin commit). Solo lectura por defecto; con `create_plan=true` guarda un `plan_id` verificable " +
        "(solo copias redundantes sin commit) listo para revisar en `disk_apply`.",
      inputSchema: {
        path: z.string().optional().describe("Ruta a analizar (por defecto $HOME). Acepta ~/..."),
        min_size_mb: z.number().nonnegative().optional().describe("Tamaño mínimo de archivo en MiB (por defecto 1 MiB; usa 0.01 para archivos pequeños)"),
        max_groups: z.number().int().min(1).max(200).optional().describe("Máximo de grupos de duplicados a devolver (por defecto 30)"),
        include_git: z.boolean().optional().describe("Incluir archivos internos de .git/.hg/.svn (por defecto false)"),
        only_untracked: z.boolean().optional().describe("Mostrar solo grupos que tengan copias eliminables sin commit / fuera de git (por defecto false)"),
        verify: z.enum(["full", "quick"]).optional().describe("'full' (por defecto): BLAKE3 completo Top-K; 'quick': huella rápida de 3 puntos (12 KiB) sin leer archivos enteros"),
        create_plan: z.boolean().optional().describe("Si es true, persiste un plan_id con SOLO las copias redundantes sin commit verificadas al 100% para revisar en disk_apply (por defecto false)"),
        timeout_ms: z.number().int().min(1000).max(600_000).optional().describe("Presupuesto de tiempo en ms (por defecto 180000)"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        return okJson(await runDiskDuplicates(args));
      } catch (error) {
        return errJson((error as Error).message);
      }
    },
  );

  server.registerTool(
    "disk_report",
    {
      description:
        "Informe de solo lectura de qué ocupa espacio en disco (acelerado con `baobab_zig_scan` y respaldo `du`). Devuelve uso del sistema " +
        "de archivos (total/libre/usado) y los directorios más grandes bajo `path` con %, elementos, categoría y riesgo (cache/build/vcs/...). " +
        "`largest_files` añade los archivos más grandes en la misma pasada. No borra nada; usa disk_view para vista visual estilo Baobab o disk_plan para preparar limpieza.",
      inputSchema: {
        path: z.string().optional().describe("Ruta a inspeccionar (por defecto $HOME). Acepta ~/..."),
        depth: z.number().int().min(1).max(4).optional().describe("Profundidad de agregación por directorio (1-4, por defecto 1)"),
        min_size_mb: z.number().nonnegative().optional().describe("Ignora entradas menores a este tamaño en MiB (por defecto 1)"),
        top: z.number().int().min(1).max(200).optional().describe("Máximo de entradas por directorio (por defecto 30)"),
        largest_files: z.number().int().min(0).max(100).optional().describe("Cantidad de archivos más grandes a listar (0 = no listar)"),
        min_file_size_mb: z.number().nonnegative().optional().describe("Tamaño mínimo de archivo para el listado (por defecto 100 MiB)"),
        timeout_ms: z.number().int().min(1000).max(600_000).optional().describe("Presupuesto de tiempo para el escáner (por defecto 180000)"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        return okJson(await runDiskReport(args));
      } catch (error) {
        return errJson((error as Error).message);
      }
    },
  );

  server.registerTool(
    "disk_plan",
    {
      description:
        "Prepara un manifiesto de limpieza de solo lectura, ordenado por tamaño, con riesgo y el comando que reconstruye cada cosa. " +
        "`profile=safe` propone solo cachés; `standard` añade artefactos de build regenerables; `aggressive` incluye rutas dudosas " +
        "que requieren revisión humana. Devuelve un plan_id persistido que disk_apply exige, y nunca propone .git, toolchains ni datos " +
        "de usuario.",
      inputSchema: {
        path: z.string().optional().describe("Raíz a planificar (por defecto $HOME). Acepta ~/..."),
        depth: z.number().int().min(1).max(6).optional().describe("Profundidad del escaneo (por defecto 2; 3-4 encuentra cachés anidadas)"),
        profile: z.enum(["safe", "standard", "aggressive"]).optional().describe("Perfil de riesgo (por defecto standard)"),
        min_size_mb: z.number().nonnegative().optional().describe("Ignora entradas menores a este tamaño en MiB (por defecto 10)"),
        max_items: z.number().int().min(1).max(100).optional().describe("Máximo de items en el plan (por defecto 25)"),
        timeout_ms: z.number().int().min(1000).max(600_000).optional().describe("Presupuesto de tiempo para el escáner (por defecto 180000)"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        return okJson(await runDiskPlan(args));
      } catch (error) {
        return errJson((error as Error).message);
      }
    },
  );

  server.registerTool(
    "disk_apply",
    {
      description:
        "Ejecuta un plan de limpieza persistido. DRY-RUN por defecto: sin `confirm=true` solo informa qué borraría. " +
        "Solo acepta paths que pertenezcan al plan, dentro de las raíces permitidas (" +
        allowedRoots().join(", ") +
        "), y rechaza .git, toolchains, HOME y raíces. Devuelve un recibo JSON con cada resultado.",
      inputSchema: {
        plan_id: z.string().regex(/^[a-f0-9]{64}$/).describe("plan_id devuelto por disk_plan"),
        paths: z.array(z.string()).optional().describe("Subconjunto exacto de rutas del plan (por defecto: todos los items)"),
        confirm: z.boolean().optional().describe("true para borrar de verdad; omitido o false = dry-run"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const res = runDiskApply(args);
        if (!res.ok && "error_code" in res) {
          return errJson(String(res.error), String(res.error_code));
        }
        return okJson(res);
      } catch (error) {
        return errJson((error as Error).message);
      }
    },
  );
}

/** Reexportado para tests: política mínima que debe cumplir cualquier plan. */
export const diskPolicy = { isProposable, classify };
