// src/disk/register.ts — Tools MCP de `isymcp-disk`.
//
// Contrato:
//   disk_report  read-only: qué ocupa cuánto (directorios y, opcional, archivos).
//   disk_plan    read-only: manifiesto de limpieza con riesgo + comando de
//                reconstrucción, persistido bajo un plan_id verificable.
//   disk_apply   efectos: borra SOLO items de un plan persistido, dry-run por
//                defecto, allowlist de raíces y recibo JSON.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { applyPlan } from "./apply";
import { buildPlan, loadPlan, savePlan, type Profile } from "./plan";
import { allowedRoots, classify, isProposable } from "./policy";
import { filesystemUsage, largestFiles, scanTree } from "./scan";

const MB = 1024 * 1024;

function okJson(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function errJson(message: string, code = "DISK_ERROR") {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error_code: code, error: message }, null, 2) }],
    isError: true,
  };
}

export function humanBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function resolveTarget(path?: string): string {
  const raw = (path ?? "").trim() || homedir();
  if (raw.startsWith("~")) return resolve(homedir(), raw.slice(1).replace(/^\/+/, ""));
  return resolve(raw);
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function registerDiskTools(server: McpServer): void {
  server.registerTool(
    "disk_report",
    {
      description:
        "Informe de solo lectura de qué ocupa espacio en disco. Devuelve uso del sistema de archivos (total/libre/usado) y los " +
        "directorios más grandes bajo `path` con categoría y riesgo (cache/build/vcs/...). `largest_files` añade los archivos más " +
        "grandes (más lento: usa `find`). No borra nada; usa disk_plan para preparar limpieza.",
      inputSchema: {
        path: z.string().optional().describe("Ruta a inspeccionar (por defecto $HOME). Acepta ~/..."),
        depth: z.number().int().min(1).max(4).optional().describe("Profundidad de agregación por directorio (1-4, por defecto 1)"),
        min_size_mb: z.number().nonnegative().optional().describe("Ignora entradas menores a este tamaño en MiB (por defecto 1)"),
        top: z.number().int().min(1).max(200).optional().describe("Máximo de entradas por directorio (por defecto 30)"),
        largest_files: z.number().int().min(0).max(100).optional().describe("Cantidad de archivos más grandes a listar (0 = no listar)"),
        min_file_size_mb: z.number().nonnegative().optional().describe("Tamaño mínimo de archivo para el listado (por defecto 100 MiB)"),
        timeout_ms: z.number().int().min(1000).max(600_000).optional().describe("Presupuesto de tiempo para du/find (por defecto 180000)"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const target = resolveTarget(args.path);
        const depth = args.depth ?? 1;
        const minSize = Math.floor((args.min_size_mb ?? 1) * MB);
        const top = args.top ?? 30;
        const timeout = args.timeout_ms ?? 180_000;
        const scan = await scanTree(target, depth, timeout);
        const entries = scan.entries
          .filter((entry) => entry.bytes >= minSize)
          .slice(0, top)
          .map((entry) => ({
            path: entry.path,
            bytes: entry.bytes,
            human: humanBytes(entry.bytes),
            kind: entry.kind,
            risk: entry.risk,
            reason: entry.reason,
            regenerate: entry.regenerate,
          }));
        const result: Record<string, unknown> = {
          ok: true,
          root: target,
          filesystem: filesystemUsage(target),
          scanned_bytes: scan.entries.reduce((sum, entry) => sum + entry.bytes, 0),
          scan_truncated: scan.truncated,
          scan_duration_ms: scan.duration_ms,
          entries,
        };
        if (scan.truncated) {
          result.note =
            "Resultado PARCIAL: du no terminó dentro de timeout_ms (I/O ocupada o árbol enorme). " +
            "Sube timeout_ms o repite con un subdirectorio más específico; los tamaños mostrados son un mínimo, no el total.";
        }
        if (args.largest_files && args.largest_files > 0) {
          const largest = await largestFiles(target, Math.floor((args.min_file_size_mb ?? 100) * MB), args.largest_files, timeout);
          result.largest_files = largest.files.map((file) => ({ ...file, human: humanBytes(file.bytes), ...classify(file.path) }));
          result.largest_files_truncated = largest.truncated;
        }
        return okJson(result);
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
        timeout_ms: z.number().int().min(1000).max(600_000).optional().describe("Presupuesto de tiempo para du (por defecto 180000)"),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const target = resolveTarget(args.path);
        const profile = (args.profile ?? "standard") as Profile;
        const depth = args.depth ?? 2;
        const scan = await scanTree(target, depth, args.timeout_ms ?? 180_000);
        const plan = buildPlan(scan, {
          profile,
          minSize: Math.floor((args.min_size_mb ?? 10) * MB),
          maxItems: args.max_items ?? 25,
        });
        const planFile = savePlan(plan);
        return okJson({
          ok: true,
          plan_id: plan.plan_id,
          plan_file: planFile,
          root: plan.root,
          profile: plan.profile,
          filesystem: filesystemUsage(target),
          total_reclaimable_bytes: plan.total_bytes,
          total_reclaimable: humanBytes(plan.total_bytes),
          by_risk: Object.fromEntries(
            Object.entries(plan.by_risk).map(([risk, value]) => [risk, { ...value, human: humanBytes(value.bytes) }]),
          ),
          items: plan.items.map((item) => ({ ...item, human: humanBytes(item.bytes) })),
          scan_truncated: plan.scan_truncated,
          notes: plan.notes,
          next: `Revisa los items y ejecuta disk_apply con plan_id="${plan.plan_id}" (dry_run por defecto; confirm=true para borrar).`,
        });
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
        const plan = loadPlan(args.plan_id);
        if (!plan) return errJson("plan_id desconocido o expirado; vuelve a ejecutar disk_plan", "PLAN_NOT_FOUND");
        if (args.paths?.length) {
          const known = new Set(plan.items.map((item) => resolve(item.path)));
          const unknown = args.paths.filter((path) => !known.has(resolve(path)));
          if (unknown.length) {
            return errJson(`rutas fuera del plan: ${unknown.join(", ")}`, "PATH_NOT_IN_PLAN");
          }
        }
        const receipt = applyPlan(plan, { confirm: args.confirm === true, paths: args.paths });
        return okJson({
          ok: receipt.counts.error === undefined && receipt.counts.denied === undefined,
          mode: receipt.mode,
          plan_id: receipt.plan_id,
          receipt_id: receipt.receipt_id,
          receipt_path: receipt.receipt_path,
          total_planned_bytes: receipt.total_planned_bytes,
          total_freed_bytes: receipt.total_freed_bytes,
          total_freed_human: humanBytes(receipt.total_freed_bytes),
          counts: receipt.counts,
          results: receipt.results.map((result) => ({
            ...result,
            human: humanBytes(result.planned_bytes),
          })),
          next:
            receipt.mode === "dry_run"
              ? "Esto fue un dry-run. Repite la llamada con confirm=true para borrar exactamente estos items."
              : "Borrado aplicado; el recibo queda en receipt_path.",
        });
      } catch (error) {
        return errJson((error as Error).message);
      }
    },
  );
}

/** Reexportado para tests: política mínima que debe cumplir cualquier plan. */
export const diskPolicy = { isProposable, classify };
