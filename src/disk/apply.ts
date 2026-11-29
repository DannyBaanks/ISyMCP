// src/disk/apply.ts — Única tool con efectos. Dry-run por defecto, allowlist de
// raíces, verificación de symlinks reales y recibo persistido por cada corrida.
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bridgeHome } from "../codex-sessions";
import { allowedRoots, isAllowedPath, isDeletableTarget, trackedCount } from "./policy";
import type { Plan, PlanItem } from "./plan";

export interface ItemResult {
  path: string;
  planned_bytes: number;
  status: "would_remove" | "removed" | "skipped" | "denied" | "error";
  reason?: string;
  duration_ms: number;
}

export interface Receipt {
  receipt_id: string;
  plan_id: string;
  created_at: string;
  mode: "dry_run" | "applied";
  root: string;
  results: ItemResult[];
  total_planned_bytes: number;
  total_freed_bytes: number;
  counts: Record<string, number>;
  receipt_path?: string;
}

function realRoots(roots: string[]): string[] {
  return roots.map((root) => {
    try {
      return realpathSync(root);
    } catch {
      return root;
    }
  });
}

function realInside(path: string, roots: string[]): boolean {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return false;
  }
  return isAllowedPath(real, roots);
}

/** Borra una entrada sin seguir symlinks: un enlace se desenlaza, nunca se recorre. */
function removeEntry(path: string): void {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink()) unlinkSync(path);
  else if (stats.isDirectory()) rmSync(path, { recursive: true, force: true });
  else unlinkSync(path);
}

export function applyPlan(
  plan: Plan,
  options: { confirm: boolean; paths?: string[]; env?: Record<string, string | undefined> },
): Receipt {
  const env = options.env ?? process.env;
  const roots = allowedRoots(env);
  const rootsReal = realRoots(roots);
  const requested = new Set((options.paths ?? []).map((path) => resolve(path)));
  const items: PlanItem[] = requested.size
    ? plan.items.filter((item) => requested.has(resolve(item.path)))
    : plan.items;

  const results: ItemResult[] = [];
  for (const item of items) {
    const started = Date.now();
    const target = resolve(item.path);
    if (requested.size && !requested.has(target)) continue;
    const deletable = isDeletableTarget(target, roots);
    if (!deletable.ok) {
      results.push({ path: target, planned_bytes: item.bytes, status: "denied", reason: deletable.reason, duration_ms: Date.now() - started });
      continue;
    }
    if (!existsSync(target)) {
      results.push({ path: target, planned_bytes: item.bytes, status: "skipped", reason: "ya no existe", duration_ms: Date.now() - started });
      continue;
    }
    const tracked = trackedCount(target);
    if (tracked && tracked > 0) {
      results.push({
        path: target,
        planned_bytes: item.bytes,
        status: "denied",
        reason: `contiene ${tracked} archivo(s) versionado(s) por git`,
        duration_ms: Date.now() - started,
      });
      continue;
    }
    if (!realInside(target, rootsReal)) {
      results.push({
        path: target,
        planned_bytes: item.bytes,
        status: "denied",
        reason: "symlink o ruta real fuera de las raíces permitidas",
        duration_ms: Date.now() - started,
      });
      continue;
    }
    if (!options.confirm) {
      results.push({ path: target, planned_bytes: item.bytes, status: "would_remove", duration_ms: Date.now() - started });
      continue;
    }
    try {
      removeEntry(target);
      if (existsSync(target)) throw new Error("la ruta sigue existiendo tras el borrado");
      results.push({ path: target, planned_bytes: item.bytes, status: "removed", duration_ms: Date.now() - started });
    } catch (error) {
      results.push({
        path: target,
        planned_bytes: item.bytes,
        status: "error",
        reason: (error as Error).message,
        duration_ms: Date.now() - started,
      });
    }
  }

  const counts: Record<string, number> = {};
  for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1;
  const freed = results.filter((result) => result.status === "removed").reduce((sum, result) => sum + result.planned_bytes, 0);
  const receipt: Receipt = {
    receipt_id: `${Date.now().toString(36)}-${plan.plan_id.slice(0, 12)}`,
    plan_id: plan.plan_id,
    created_at: new Date().toISOString(),
    mode: options.confirm ? "applied" : "dry_run",
    root: plan.root,
    results,
    total_planned_bytes: results.reduce((sum, result) => sum + result.planned_bytes, 0),
    total_freed_bytes: freed,
    counts,
  };
  try {
    const dir = join(bridgeHome(env), "disk", "receipts");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${receipt.receipt_id}.json`);
    writeFileSync(file, JSON.stringify({ ...receipt, receipt_path: undefined }, null, 2), { mode: 0o600 });
    receipt.receipt_path = file;
  } catch {
    /* el recibo es auditoría: si no se puede escribir, el resultado se devuelve igual */
  }
  return receipt;
}
