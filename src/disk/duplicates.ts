// src/disk/duplicates.ts — Detección de archivos duplicados por contenido exacto
// (3 etapas en Zig: tamaño -> BLAKE3 parcial 8 KiB -> BLAKE3 completo, excluyendo hardlinks)
// con enriquecimiento Git (tracked vs untracked / sin commit) y sugerencia keep vs remove.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { planId, savePlan, type Plan, type PlanItem } from "./plan";
import { allowedRoots, classify, findGitRoot, isDeletableTarget, type Classification } from "./policy";
import { filesystemUsage, findBaobabScanner, humanBytes, type ScanEngine } from "./scan";
import { resolveDiskTarget } from "./service";

const MB = 1024 * 1024;

export type GitFileStatus = "tracked_clean" | "tracked_modified" | "untracked" | "not_in_git";

export interface DuplicateCopy {
  path: string;
  name: string;
  mtime: number;
  modified: string | null;
  kind: Classification["kind"];
  risk: Classification["risk"];
  git_status: GitFileStatus;
  git_repo: string | null;
  action: "keep" | "remove" | "review";
  safe_to_delete: boolean;
  note: string;
}

export interface DuplicateGroup {
  hash: string;
  hash_algo: "blake3" | "sha256";
  verified_full: boolean;
  bytes: number;
  human: string;
  count: number;
  wasted_bytes: number;
  wasted_human: string;
  quick_reclaimable_bytes: number;
  quick_reclaimable_human: string;
  suggested_keep: string;
  copies: DuplicateCopy[];
}

export interface DiskDuplicatesInput {
  path?: string;
  min_size_mb?: number;
  max_groups?: number;
  include_git?: boolean;
  only_untracked?: boolean;
  create_plan?: boolean;
  verify?: "full" | "quick";
  engine?: "auto" | ScanEngine;
  timeout_ms?: number;
}

interface RawDupFile {
  path: string;
  name: string;
  mtime: number;
}

interface RawDupGroup {
  blake3?: string;
  sha256?: string;
  bytes: number;
  count: number;
  wasted_bytes: number;
  verified_full?: boolean;
  files: RawDupFile[];
}

interface RawDupPayload {
  engine: ScanEngine;
  root: string;
  workers: number;
  scan_duration_ms: number;
  dup_duration_ms: number;
  hash_algo: "blake3" | "sha256";
  truncated: boolean;
  total_groups: number;
  total_duplicate_files: number;
  total_wasted_bytes: number;
  candidates_by_size: number;
  candidates_by_quick_hash: number;
  files_hashed_full: number;
  read_errors: number;
  groups: RawDupGroup[];
}

async function runZigDuplicates(
  target: string,
  minBytes: number,
  maxGroups: number,
  includeGit: boolean,
  verify: "full" | "quick",
  timeoutMs: number,
): Promise<RawDupPayload | null> {
  const bin = findBaobabScanner();
  if (!bin) return null;

  const hashBudgetMs = Math.max(5000, Math.min(45_000, Math.floor(timeoutMs * 0.4)));
  const args = [
    bin,
    target,
    "--depth",
    "0",
    "--duplicates",
    "--min-dup-bytes",
    String(Math.max(1, Math.floor(minBytes))),
    "--max-dup-groups",
    String(Math.max(1, maxGroups)),
    "--hash-timeout-ms",
    String(hashBudgetMs),
  ];
  if (includeGit) args.push("--include-git");
  if (verify === "quick") args.push("--quick-only");

  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, LC_ALL: "C" },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      /* ya terminó */
    }
  }, timeoutMs);
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  clearTimeout(timer);

  if (timedOut) throw new Error(`baobab_zig_scan --duplicates excedió timeout de ${timeoutMs} ms`);
  if (code !== 0 || !stdout.trim()) {
    throw new Error(`baobab_zig_scan --duplicates falló (code ${code}): ${stderr.trim() || "sin salida"}`);
  }
  const parsed = JSON.parse(stdout) as {
    root_path: string;
    workers: number;
    duration_ms: number;
    duplicates?: {
      hash_algo: "blake3";
      duration_ms: number;
      truncated?: boolean;
      total_groups: number;
      total_duplicate_files: number;
      total_wasted_bytes: number;
      candidates_by_size: number;
      candidates_by_quick_hash: number;
      files_hashed_full: number;
      read_errors: number;
      groups: RawDupGroup[];
    };
  };
  if (!parsed.duplicates) throw new Error("baobab_zig_scan no devolvió sección duplicates (recompila tools/baobab_zig)");
  return {
    engine: "baobab_zig",
    root: parsed.root_path,
    workers: parsed.workers,
    scan_duration_ms: parsed.duration_ms,
    dup_duration_ms: parsed.duplicates.duration_ms,
    hash_algo: "blake3",
    truncated: parsed.duplicates.truncated === true,
    total_groups: parsed.duplicates.total_groups,
    total_duplicate_files: parsed.duplicates.total_duplicate_files,
    total_wasted_bytes: parsed.duplicates.total_wasted_bytes,
    candidates_by_size: parsed.duplicates.candidates_by_size,
    candidates_by_quick_hash: parsed.duplicates.candidates_by_quick_hash,
    files_hashed_full: parsed.duplicates.files_hashed_full,
    read_errors: parsed.duplicates.read_errors,
    groups: parsed.duplicates.groups,
  };
}

/** Respaldo puro en JS (SHA-256) si `baobab_zig_scan` no está instalado. */
function runJsDuplicatesFallback(target: string, minBytes: number, maxGroups: number, includeGit: boolean): RawDupPayload {
  const started = Date.now();
  const seenIno = new Set<string>();
  const bySize = new Map<number, RawDupFile[]>();
  let readErrors = 0;

  let rootDev: bigint | undefined;
  try {
    rootDev = lstatSync(target, { bigint: true }).dev;
  } catch {
    rootDev = undefined;
  }

  const stack = [target];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      readErrors += 1;
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (!includeGit && ent.isDirectory() && (ent.name === ".git" || ent.name === ".hg" || ent.name === ".svn")) continue;
      const full = join(dir, ent.name);
      let st;
      try {
        st = lstatSync(full, { bigint: true });
      } catch {
        readErrors += 1;
        continue;
      }
      if (rootDev !== undefined && st.dev !== rootDev) continue;
      const size = Number(st.size);
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile() && size >= minBytes) {
        if (st.ino !== 0n) {
          const key = `${st.dev}:${st.ino}`;
          if (seenIno.has(key)) continue; // ignora hardlinks
          seenIno.add(key);
        }
        const list = bySize.get(size) ?? [];
        list.push({ path: full, name: ent.name, mtime: Math.floor(Number(st.mtimeMs) / 1000) });
        bySize.set(size, list);
      }
    }
  }

  const scanMs = Date.now() - started;
  const dupStart = Date.now();
  const byHash = new Map<string, { bytes: number; files: RawDupFile[] }>();
  let candidatesBySize = 0;
  let hashedFull = 0;

  for (const [size, files] of bySize.entries()) {
    if (files.length < 2) continue;
    candidatesBySize += files.length;
    for (const f of files) {
      try {
        const hash = createHash("sha256").update(readFileSync(f.path)).digest("hex");
        hashedFull += 1;
        const k = `${size}:${hash}`;
        const bucket = byHash.get(k) ?? { bytes: size, files: [] };
        bucket.files.push(f);
        byHash.set(k, bucket);
      } catch {
        readErrors += 1;
      }
    }
  }

  const allGroups: RawDupGroup[] = [];
  let totalDupFiles = 0;
  let totalWasted = 0;
  for (const [k, bucket] of byHash.entries()) {
    if (bucket.files.length < 2) continue;
    const sha256 = k.slice(k.indexOf(":") + 1);
    const wasted = bucket.bytes * (bucket.files.length - 1);
    totalDupFiles += bucket.files.length - 1;
    totalWasted += wasted;
    allGroups.push({
      sha256,
      bytes: bucket.bytes,
      count: bucket.files.length,
      wasted_bytes: wasted,
      files: bucket.files,
    });
  }
  allGroups.sort((a, b) => b.wasted_bytes - a.wasted_bytes || b.bytes - a.bytes);

  return {
    engine: "du",
    root: target,
    workers: 1,
    scan_duration_ms: scanMs,
    dup_duration_ms: Date.now() - dupStart,
    hash_algo: "sha256",
    truncated: false,
    total_groups: allGroups.length,
    total_duplicate_files: totalDupFiles,
    total_wasted_bytes: totalWasted,
    candidates_by_size: candidatesBySize,
    candidates_by_quick_hash: candidatesBySize,
    files_hashed_full: hashedFull,
    read_errors: readErrors,
    groups: allGroups.slice(0, maxGroups),
  };
}

/** Inspección Git en lote por repositorio (1 llamada ls-files + 1 status por repo). */
function batchGitStatus(paths: string[]): Map<string, { status: GitFileStatus; repo: string | null }> {
  const result = new Map<string, { status: GitFileStatus; repo: string | null }>();
  const byRepo = new Map<string, Array<{ abs: string; rel: string }>>();

  for (const p of paths) {
    const abs = resolve(p);
    const repo = findGitRoot(abs);
    if (!repo) {
      result.set(abs, { status: "not_in_git", repo: null });
      continue;
    }
    const rel = relative(repo, abs).split(sep).join("/");
    if (!rel || rel.startsWith("..")) {
      result.set(abs, { status: "not_in_git", repo: null });
      continue;
    }
    const list = byRepo.get(repo) ?? [];
    list.push({ abs, rel });
    byRepo.set(repo, list);
  }

  for (const [repo, items] of byRepo.entries()) {
    const rels = items.map((i) => i.rel);
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };

    const trackedSet = new Set<string>();
    const ls = spawnSync("git", ["-C", repo, "ls-files", "-z", "--", ...rels], {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
      env,
    });
    if (!ls.error && ls.status === 0 && typeof ls.stdout === "string") {
      for (const entry of ls.stdout.split("\0")) {
        if (entry) trackedSet.add(entry);
      }
    }

    const dirtySet = new Set<string>();
    const st = spawnSync("git", ["-C", repo, "status", "--porcelain", "-z", "--", ...rels], {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
      env,
    });
    if (!st.error && st.status === 0 && typeof st.stdout === "string") {
      for (const rec of st.stdout.split("\0")) {
        if (rec.length > 3 && !rec.startsWith("??")) {
          dirtySet.add(rec.slice(3));
        }
      }
    }

    for (const item of items) {
      let status: GitFileStatus;
      if (trackedSet.has(item.rel)) {
        status = dirtySet.has(item.rel) ? "tracked_modified" : "tracked_clean";
      } else {
        status = "untracked";
      }
      result.set(item.abs, { status, repo });
    }
  }

  return result;
}

const SECONDARY_PATH_RE = /(?:^|\/)(?:respaldo|backup|bak|worktrees?|copia|copy|old|tmp|temp|downloads?|descargas|\.cache|caches?|node_modules|target|dist|build|\.zig-cache|zig-out)(?:\/|$|-|_)/i;

function keepScore(copy: { path: string; mtime: number; risk: Classification["risk"]; git_status: GitFileStatus }): number {
  let score = 0;
  if (copy.git_status === "tracked_clean") score += 1000;
  else if (copy.git_status === "tracked_modified") score += 900;
  else if (copy.git_status === "untracked") score += 50;

  if (copy.risk === "keep") score += 500;
  else if (copy.risk === "safe") score -= 400;
  else if (copy.risk === "regenerable") score -= 300;

  if (SECONDARY_PATH_RE.test(copy.path)) score -= 220;

  // Preferir rutas más cortas / menos anidadas como canónicas.
  const depth = copy.path.split(sep).filter(Boolean).length;
  score -= depth * 4;
  score -= Math.min(80, Math.floor(copy.path.length / 8));

  return score;
}

function formatDate(mtime: number): string | null {
  if (!mtime || mtime <= 0) return null;
  try {
    return new Date(mtime * 1000).toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

function formatDuplicatesAscii(root: string, groups: DuplicateGroup[], totalWasted: number, quickReclaimable: number): string {
  const lines: string[] = [];
  lines.push(
    `Duplicados exactos bajo ${root} — desperdicio total: ${humanBytes(totalWasted)} · eliminables rápidos (sin commit): ${humanBytes(quickReclaimable)}`,
  );
  if (groups.length === 0) {
    lines.push("  (ningún archivo repetido encontrado con los filtros actuales)");
    return lines.join("\n");
  }
  for (const [idx, g] of groups.slice(0, 15).entries()) {
    lines.push(
      `#${idx + 1}  ${g.wasted_human.padStart(9)} desperdiciados  (${g.count}x ${g.human})  hash=${g.hash.slice(0, 12)}`,
    );
    for (const c of g.copies) {
      const tag =
        c.action === "keep"
          ? "KEEP  "
          : c.safe_to_delete
            ? "DEL   "
            : "REVIEW";
      const gitTag =
        c.git_status === "tracked_clean"
          ? "git:tracked"
          : c.git_status === "tracked_modified"
            ? "git:modified"
            : c.git_status === "untracked"
              ? "SIN COMMIT"
              : "fuera-git";
      lines.push(`     [${tag}] (${gitTag}) ${c.path}`);
    }
  }
  return lines.join("\n");
}

export async function runDiskDuplicates(input: DiskDuplicatesInput = {}) {
  const target = resolveDiskTarget(input.path);
  const minSizeMb = input.min_size_mb ?? 1;
  const minBytes = Math.max(1, Math.floor(minSizeMb * MB));
  const maxGroups = Math.max(1, Math.min(200, Math.floor(input.max_groups ?? 30)));
  const includeGit = input.include_git === true;
  const onlyUntracked = input.only_untracked === true;
  const verify: "full" | "quick" = input.verify === "quick" ? "quick" : "full";
  const timeoutMs = Math.max(1000, Math.min(600_000, Math.floor(input.timeout_ms ?? 180_000)));
  const engineMode = input.engine ?? "auto";

  // Si se pide filtrar solo untracked, pedir más grupos crudos al motor para no perder candidatos útiles.
  const rawLimit = onlyUntracked ? Math.min(200, maxGroups * 2) : maxGroups;

  let raw: RawDupPayload | null = null;
  if (engineMode !== "du" && findBaobabScanner()) {
    raw = await runZigDuplicates(target, minBytes, rawLimit, includeGit, verify, timeoutMs);
  }
  if (!raw) {
    if (engineMode === "baobab_zig") {
      throw new Error("baobab_zig_scan no encontrado en el sistema");
    }
    raw = runJsDuplicatesFallback(target, minBytes, rawLimit, includeGit);
  }

  const allPaths = raw.groups.flatMap((g) => g.files.map((f) => f.path));
  const gitMap = batchGitStatus(allPaths);
  const roots = allowedRoots();

  const groups: DuplicateGroup[] = [];
  const planCandidates: PlanItem[] = [];
  let quickReclaimableTotal = 0;

  for (const g of raw.groups) {
    const enriched = g.files.map((f) => {
      const abs = resolve(f.path);
      const cls = classify(abs);
      const git = gitMap.get(abs) ?? { status: "not_in_git" as GitFileStatus, repo: null };
      return {
        path: abs,
        name: f.name || basename(abs),
        mtime: f.mtime,
        modified: formatDate(f.mtime),
        kind: cls.kind,
        risk: cls.risk,
        git_status: git.status,
        git_repo: git.repo,
      };
    });

    // Ordena copias de mayor a menor prioridad de conservación (primera = suggested_keep).
    enriched.sort((a, b) => {
      const diff = keepScore(b) - keepScore(a);
      if (diff !== 0) return diff;
      if (a.mtime !== b.mtime) return a.mtime - b.mtime; // más antiguo primero
      return a.path.localeCompare(b.path);
    });

    const keeper = enriched[0]!;
    const copies: DuplicateCopy[] = enriched.map((c, idx) => {
      if (idx === 0) {
        return {
          ...c,
          action: "keep",
          safe_to_delete: false,
          note:
            c.git_status === "tracked_clean" || c.git_status === "tracked_modified"
              ? "copia canónica versionada en git"
              : "copia canónica sugerida para conservar",
        };
      }
      const isTracked = c.git_status === "tracked_clean" || c.git_status === "tracked_modified";
      const deletableCheck = isDeletableTarget(c.path, roots);
      const safeToDelete = !isTracked && c.risk !== "keep" && deletableCheck.ok;
      const action: DuplicateCopy["action"] = safeToDelete ? "remove" : "review";
      const note = isTracked
        ? `duplicado versionado en git (mismo contenido que ${keeper.path})`
        : c.git_status === "untracked"
          ? `sin commit (untracked) — copia exacta de ${keeper.path}`
          : c.risk === "safe" || c.risk === "regenerable"
            ? `copia en ${c.kind} regenerable — idéntica a ${keeper.path}`
            : `copia fuera de git — idéntica a ${keeper.path}`;
      return { ...c, action, safe_to_delete: safeToDelete, note };
    });

    const quickCopies = copies.filter((c) => c.safe_to_delete);
    if (onlyUntracked && quickCopies.length === 0) continue;

    const verifiedFull = g.verified_full !== false;
    const quickBytes = quickCopies.length * g.bytes;
    quickReclaimableTotal += quickBytes;

    // Nunca incluir copias no verificadas al 100% en un plan de borrado ejecutable.
    if (verifiedFull) {
      for (const qc of quickCopies) {
        planCandidates.push({
          path: qc.path,
          bytes: g.bytes,
          kind: qc.kind,
          risk: qc.risk === "safe" ? "safe" : "review",
          reason: qc.note,
          regenerate: `cp -- "${keeper.path}" "${qc.path}"`,
        });
      }
    }

    groups.push({
      hash: g.blake3 ?? g.sha256 ?? "",
      hash_algo: raw.hash_algo,
      verified_full: verifiedFull,
      bytes: g.bytes,
      human: humanBytes(g.bytes),
      count: g.count,
      wasted_bytes: g.wasted_bytes,
      wasted_human: humanBytes(g.wasted_bytes),
      quick_reclaimable_bytes: quickBytes,
      quick_reclaimable_human: humanBytes(quickBytes),
      suggested_keep: keeper.path,
      copies,
    });

    if (groups.length >= maxGroups) break;
  }

  let planInfo: { plan_id: string; plan_file: string; items: number; total_bytes: number; total_human: string } | undefined;
  if (input.create_plan === true && planCandidates.length > 0) {
    const existing = planCandidates.filter((item) => existsSync(item.path));
    const total = existing.reduce((s, item) => s + item.bytes, 0);
    const plan: Plan = {
      plan_id: planId(existing),
      created_at: new Date().toISOString(),
      root: raw.root,
      depth: 0,
      profile: "aggressive",
      min_size: minBytes,
      items: existing,
      total_bytes: total,
      by_risk: {
        review: { items: existing.length, bytes: total },
      },
      scan_truncated: false,
      notes: [
        "Plan generado desde disk_duplicates: contiene SOLO copias duplicadas verificadas por hash exacto, sin archivos versionados por git.",
      ],
    };
    const planFile = savePlan(plan);
    planInfo = {
      plan_id: plan.plan_id,
      plan_file: planFile,
      items: existing.length,
      total_bytes: total,
      total_human: humanBytes(total),
    };
  }

  const fs = filesystemUsage(raw.root);
  return {
    ok: true,
    root: raw.root,
    engine: raw.engine,
    hash_algo: raw.hash_algo,
    workers: raw.workers,
    scan_duration_ms: Math.round(raw.scan_duration_ms * 100) / 100,
    hash_duration_ms: Math.round(raw.dup_duration_ms * 100) / 100,
    hash_truncated: raw.truncated,
    verify_mode: verify,
    min_size_bytes: minBytes,
    min_size_human: humanBytes(minBytes),
    include_git: includeGit,
    only_untracked: onlyUntracked,
    filesystem: {
      ...fs,
      total_human: humanBytes(fs.total_bytes),
      used_human: humanBytes(fs.used_bytes),
      free_human: humanBytes(fs.free_bytes),
    },
    stats: {
      total_groups_found: raw.total_groups,
      groups_returned: groups.length,
      total_duplicate_files: raw.total_duplicate_files,
      total_wasted_bytes: raw.total_wasted_bytes,
      total_wasted_human: humanBytes(raw.total_wasted_bytes),
      quick_reclaimable_bytes: quickReclaimableTotal,
      quick_reclaimable_human: humanBytes(quickReclaimableTotal),
      candidates_by_size: raw.candidates_by_size,
      candidates_by_quick_hash: raw.candidates_by_quick_hash,
      files_hashed_full: raw.files_hashed_full,
      read_errors: raw.read_errors,
    },
    ...(planInfo
      ? {
          plan: planInfo,
          next: `Revisa las copias y ejecuta disk_apply con plan_id="${planInfo.plan_id}" (dry-run por defecto; confirm=true para borrar solo las copias redundantes sin commit).`,
        }
      : {
          plan: undefined,
          next:
            quickReclaimableTotal > 0
              ? "Solo lectura: no se borró nada. Si quieres preparar un plan verificable con las copias marcadas [DEL] (sin commit), repite con create_plan=true y revísalo antes de disk_apply."
              : "Solo lectura: no se borró nada.",
        }),
    ascii_summary: formatDuplicatesAscii(raw.root, groups, raw.total_wasted_bytes, quickReclaimableTotal),
    groups,
  };
}
