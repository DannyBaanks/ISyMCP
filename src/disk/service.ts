// src/disk/service.ts — Lógica compartida para `isymcp-disk` y acciones `disk.*` del Universal Gateway.
import { homedir } from "node:os";
import { resolve } from "node:path";
import { applyPlan } from "./apply";
import { buildPlan, loadPlan, savePlan, type Profile } from "./plan";
import { classify } from "./policy";
import { renderBaobabChart, type ChartMode } from "./render";
import { filesystemUsage, humanBytes, largestFiles, scanBaobabTree, scanTree, type BaobabNode, type ScanEngine } from "./scan";

const MB = 1024 * 1024;

export function resolveDiskTarget(path?: string): string {
  const raw = (path ?? "").trim() || homedir();
  if (raw.startsWith("~")) return resolve(homedir(), raw.slice(1).replace(/^\/+/, ""));
  return resolve(raw);
}

export interface DiskViewInput {
  path?: string;
  depth?: number;
  chart?: ChartMode;
  max_children?: number;
  min_size_mb?: number;
  min_percent?: number;
  top_files?: number;
  min_file_size_mb?: number;
  include_image?: boolean;
  compact?: boolean;
  output?: string;
  engine?: "auto" | ScanEngine;
  timeout_ms?: number;
}

function compactTree(node: BaobabNode, maxDepth: number, curDepth = 0): Record<string, unknown> {
  const kidLimit = curDepth === 0 ? 12 : 3;
  const kids = curDepth < maxDepth ? node.children.slice(0, kidLimit).map((c) => compactTree(c, maxDepth, curDepth + 1)) : [];
  const omitted = node.omitted_children + (curDepth < maxDepth ? Math.max(0, node.children.length - kidLimit) : node.children.length);
  const out: Record<string, unknown> = {
    name: node.name,
    path: node.path,
    type: node.type,
    bytes: node.bytes,
    human: node.human,
    percent: node.percent,
    elements: node.elements,
    ...(node.modified_iso ? { modified: node.modified_iso.slice(0, 10) } : {}),
    kind: node.kind,
    risk: node.risk,
    ...(node.regenerate ? { regenerate: node.regenerate } : {}),
    ...(omitted > 0 ? { omitted_children: omitted } : {}),
  };
  if (kids.length > 0) out.children = kids;
  return out;
}

export async function runDiskView(input: DiskViewInput = {}) {
  const target = resolveDiskTarget(input.path);
  const depth = Math.max(1, Math.min(5, Math.floor(input.depth ?? 3)));
  const chart: ChartMode = input.chart ?? "ring";
  const maxChildren = Math.max(1, Math.min(100, Math.floor(input.max_children ?? 20)));
  const minBytes = Math.max(0, Math.floor((input.min_size_mb ?? 0) * MB));
  const minPercent = Math.max(0, Math.min(100, input.min_percent ?? 0));
  const topFiles = Math.max(0, Math.min(100, Math.floor(input.top_files ?? 10)));
  const minFileBytes = Math.max(0, Math.floor((input.min_file_size_mb ?? 10) * MB));
  const timeoutMs = Math.max(1000, Math.min(600_000, Math.floor(input.timeout_ms ?? 180_000)));

  const scan = await scanBaobabTree(target, {
    depth,
    maxChildren,
    minBytes,
    minPercent,
    topFiles,
    minFileBytes,
    engine: input.engine ?? "auto",
    timeoutMs,
  });

  const fs = filesystemUsage(scan.root);
  const wantRender = chart !== "none";
  const attachMcpImage = wantRender && input.include_image !== false;

  let rendered: {
    chart: Exclude<ChartMode, "none">;
    image_path: string;
    bytes: number;
    mimeType: "image/png";
    base64: string;
    render_ms: number;
  } | null = null;
  let renderError: string | undefined;

  if (wantRender) {
    try {
      rendered = await renderBaobabChart(scan, fs, {
        chart,
        output: input.output,
      });
    } catch (error) {
      renderError = (error as Error).message;
    }
  }

  const payload: Record<string, unknown> = {
    ok: true,
    root: scan.root,
    engine: scan.engine,
    workers: scan.workers,
    scan_duration_ms: scan.duration_ms,
    total_nodes: scan.total_nodes,
    scan_truncated: scan.truncated,
    filesystem: {
      ...fs,
      total_human: humanBytes(fs.total_bytes),
      used_human: humanBytes(fs.used_bytes),
      free_human: humanBytes(fs.free_bytes),
    },
    chart,
    ...(rendered
      ? {
          image_path: rendered.image_path,
          image_bytes: rendered.bytes,
          render_ms: rendered.render_ms,
        }
      : {}),
    ...(renderError ? { render_error: renderError } : {}),
    ascii_tree: scan.ascii_tree,
    tree: input.compact === false ? scan.tree : compactTree(scan.tree, Math.min(depth, 2)),
    largest_files: scan.largest_files.map((file) => ({
      ...file,
      human: humanBytes(file.bytes),
      ...classify(file.path),
    })),
  };

  if (rendered && attachMcpImage) {
    payload._mcp_image = { data: rendered.base64, mimeType: rendered.mimeType };
  }

  return payload;
}

export interface DiskReportInput {
  path?: string;
  depth?: number;
  min_size_mb?: number;
  top?: number;
  largest_files?: number;
  min_file_size_mb?: number;
  timeout_ms?: number;
  engine?: "auto" | ScanEngine;
}

export async function runDiskReport(input: DiskReportInput = {}) {
  const target = resolveDiskTarget(input.path);
  const depth = Math.max(1, Math.min(4, Math.floor(input.depth ?? 1)));
  const minSize = Math.floor((input.min_size_mb ?? 1) * MB);
  const top = Math.max(1, Math.min(200, Math.floor(input.top ?? 30)));
  const timeout = Math.max(1000, Math.min(600_000, Math.floor(input.timeout_ms ?? 180_000)));
  const wantTopFiles = Math.max(0, Math.min(100, Math.floor(input.largest_files ?? 0)));
  const minFileBytes = Math.floor((input.min_file_size_mb ?? 100) * MB);

  const scan = await scanTree(target, depth, timeout, {
    topFiles: wantTopFiles,
    minFileBytes,
    engine: input.engine ?? "auto",
  });

  const entries = scan.entries
    .filter((entry) => entry.bytes >= minSize)
    .slice(0, top)
    .map((entry) => ({
      path: entry.path,
      bytes: entry.bytes,
      human: humanBytes(entry.bytes),
      ...(entry.percent !== undefined ? { percent: entry.percent } : {}),
      ...(entry.percent_of_root !== undefined ? { percent_of_root: entry.percent_of_root } : {}),
      ...(entry.elements !== undefined ? { elements: entry.elements } : {}),
      ...(entry.mtime !== undefined ? { mtime: entry.mtime } : {}),
      kind: entry.kind,
      risk: entry.risk,
      reason: entry.reason,
      regenerate: entry.regenerate,
    }));

  const fs = filesystemUsage(scan.root);
  const result: Record<string, unknown> = {
    ok: true,
    root: scan.root,
    engine: scan.engine ?? "du",
    workers: scan.workers ?? 1,
    filesystem: fs,
    root_bytes: scan.root_bytes ?? scan.entries.reduce((sum, entry) => sum + entry.bytes, 0),
    root_human: humanBytes(scan.root_bytes ?? scan.entries.reduce((sum, entry) => sum + entry.bytes, 0)),
    ...(scan.root_elements !== undefined ? { root_elements: scan.root_elements } : {}),
    scanned_bytes: scan.entries.reduce((sum, entry) => sum + entry.bytes, 0),
    scan_truncated: scan.truncated,
    scan_duration_ms: scan.duration_ms,
    entries,
  };

  if (scan.truncated) {
    result.note =
      "Resultado PARCIAL: el escáner no terminó dentro de timeout_ms (I/O ocupada o árbol enorme). " +
      "Sube timeout_ms o repite con un subdirectorio más específico; los tamaños mostrados son un mínimo, no el total.";
  }

  if (wantTopFiles > 0) {
    if (scan.engine === "baobab_zig" && scan.largest_files) {
      result.largest_files = scan.largest_files.map((file) => ({
        ...file,
        human: humanBytes(file.bytes),
        ...classify(file.path),
      }));
      result.largest_files_truncated = scan.truncated;
    } else {
      const largest = await largestFiles(target, minFileBytes, wantTopFiles, timeout);
      result.largest_files = largest.files.map((file) => ({ ...file, human: humanBytes(file.bytes), ...classify(file.path) }));
      result.largest_files_truncated = largest.truncated;
    }
  }

  return result;
}

export interface DiskPlanInput {
  path?: string;
  depth?: number;
  profile?: Profile;
  min_size_mb?: number;
  max_items?: number;
  timeout_ms?: number;
}

export async function runDiskPlan(input: DiskPlanInput = {}) {
  const target = resolveDiskTarget(input.path);
  const profile = (input.profile ?? "standard") as Profile;
  const depth = Math.max(1, Math.min(6, Math.floor(input.depth ?? 2)));
  const scan = await scanTree(target, depth, input.timeout_ms ?? 180_000);
  const plan = buildPlan(scan, {
    profile,
    minSize: Math.floor((input.min_size_mb ?? 10) * MB),
    maxItems: input.max_items ?? 25,
  });
  const planFile = savePlan(plan);
  return {
    ok: true,
    plan_id: plan.plan_id,
    plan_file: planFile,
    root: plan.root,
    engine: scan.engine ?? "du",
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
  };
}

export interface DiskApplyInput {
  plan_id: string;
  paths?: string[];
  confirm?: boolean;
}

export function runDiskApply(input: DiskApplyInput) {
  const plan = loadPlan(input.plan_id);
  if (!plan) {
    return { ok: false, error_code: "PLAN_NOT_FOUND", error: "plan_id desconocido o expirado; vuelve a ejecutar disk_plan" };
  }
  if (input.paths?.length) {
    const known = new Set(plan.items.map((item) => resolve(item.path)));
    const unknown = input.paths.filter((path) => !known.has(resolve(path)));
    if (unknown.length) {
      return { ok: false, error_code: "PATH_NOT_IN_PLAN", error: `rutas fuera del plan: ${unknown.join(", ")}` };
    }
  }
  const receipt = applyPlan(plan, { confirm: input.confirm === true, paths: input.paths });
  return {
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
  };
}
