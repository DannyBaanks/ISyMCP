// src/disk/plan.ts — Convierte un escaneo en un manifiesto de limpieza con
// riesgo, comando de reconstrucción e ID estable; lo persiste para que
// `disk_apply` no acepte un plan inventado o de otra sesión.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { bridgeHome } from "../codex-sessions";
import { trackedCount } from "./policy";
import type { Entry, ScanResult } from "./scan";

export type Profile = "safe" | "standard" | "aggressive";

export interface PlanItem {
  path: string;
  bytes: number;
  kind: Entry["kind"];
  risk: Entry["risk"];
  reason: string;
  regenerate: string | null;
}

export interface Plan {
  plan_id: string;
  created_at: string;
  root: string;
  depth: number;
  profile: Profile;
  min_size: number;
  items: PlanItem[];
  total_bytes: number;
  by_risk: Record<string, { items: number; bytes: number }>;
  scan_truncated: boolean;
  notes: string[];
}

const RISK_ORDER: Array<PlanItem["risk"]> = ["safe", "regenerable", "review"];

function accepts(risk: PlanItem["risk"], profile: Profile): boolean {
  if (profile === "safe") return risk === "safe";
  if (profile === "standard") return risk === "safe" || risk === "regenerable";
  return risk === "safe" || risk === "regenerable" || risk === "review";
}

/** IDs estables: mismas rutas, mismos bytes y mismo riesgo ⇒ mismo plan_id. */
export function planId(items: PlanItem[]): string {
  const canonical = JSON.stringify(
    items
      .map((item) => [item.path, item.bytes, item.risk])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
  return createHash("sha256").update(canonical).digest("hex");
}

export function buildPlan(
  scan: ScanResult,
  options: { profile: Profile; minSize: number; maxItems: number },
): Plan {
  const selected: PlanItem[] = [];
  const notes: string[] = [];
  // `du -d N` devuelve padre e hijo; borrar ambos contaría doble. Se queda el
  // ancestro más grande y se poda el subárbol, que es lo que el usuario ve.
  for (const entry of scan.entries) {
    if (entry.risk === "keep") continue;
    if (entry.bytes < options.minSize) continue;
    if (!accepts(entry.risk, options.profile)) continue;
    const covered = selected.some((item) => entry.path === item.path || entry.path.startsWith(item.path + sep));
    if (covered) continue;
    // Un build dir con archivos versionados no es caché: borrarlo perdería
    // código. Se degrada a revisión y se dice por qué (caso dist/ con .git).
    let risk = entry.risk;
    let reason = entry.reason;
    if (risk !== "review") {
      const tracked = trackedCount(entry.path);
      if (tracked && tracked > 0) {
        risk = "review";
        reason = `${entry.reason}; contiene ${tracked} archivo(s) versionado(s) por git: borrarlo perdería código`;
      }
    }
    if (!accepts(risk, options.profile)) continue;
    selected.push({
      path: entry.path,
      bytes: entry.bytes,
      kind: entry.kind,
      risk,
      reason,
      regenerate: entry.regenerate,
    });
    if (selected.length >= options.maxItems) break;
  }
  if (scan.truncated) notes.push("el escaneo se cortó por tiempo: el plan es un mínimo y puede omitir rutas lentas; sube timeout_ms o baja depth");
  const by_risk: Plan["by_risk"] = {};
  for (const risk of RISK_ORDER) {
    const group = selected.filter((item) => item.risk === risk);
    if (group.length) by_risk[risk] = { items: group.length, bytes: group.reduce((sum, item) => sum + item.bytes, 0) };
  }
  return {
    plan_id: planId(selected),
    created_at: new Date().toISOString(),
    root: scan.root,
    depth: 0,
    profile: options.profile,
    min_size: options.minSize,
    items: selected,
    total_bytes: selected.reduce((sum, item) => sum + item.bytes, 0),
    by_risk,
    scan_truncated: scan.truncated,
    notes,
  };
}

export function planDir(env: Record<string, string | undefined> = process.env): string {
  return join(bridgeHome(env), "disk", "plans");
}

export function savePlan(plan: Plan, env: Record<string, string | undefined> = process.env): string {
  const dir = planDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${plan.plan_id}.json`);
  writeFileSync(file, JSON.stringify(plan, null, 2), { mode: 0o600 });
  return file;
}

export function loadPlan(id: string, env: Record<string, string | undefined> = process.env): Plan | null {
  if (!/^[a-f0-9]{64}$/.test(id)) return null;
  const file = join(planDir(env), `${id}.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Plan;
  } catch {
    return null;
  }
}
