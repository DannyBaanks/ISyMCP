// src/disk/scan.ts — Motor de escaneo de disco: usa `baobab_zig_scan` (escáner
// paralelo en Zig con getdents64 + statx + deduplicación de hardlinks) cuando está
// disponible y cae a `du` nativo como respaldo. Nunca sigue symlinks ni cruza mounts.
import { existsSync, lstatSync, readdirSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { classify, inheritFromRoot, type Classification } from "./policy";

export type ScanEngine = "baobab_zig" | "du";

export interface Entry {
  path: string;
  name: string;
  bytes: number;
  kind: Classification["kind"];
  risk: Classification["risk"];
  reason: string;
  regenerate: string | null;
  elements?: number;
  mtime?: number;
  percent?: number;
  percent_of_root?: number;
  type?: "directory" | "file" | "symlink" | "special" | "unknown";
}

export interface LargestFile {
  path: string;
  name: string;
  bytes: number;
  mtime?: number;
}

export interface ScanResult {
  root: string;
  entries: Entry[];
  truncated: boolean;
  duration_ms: number;
  engine?: ScanEngine;
  workers?: number;
  root_bytes?: number;
  root_elements?: number;
  largest_files?: LargestFile[];
}

export interface BaobabNode {
  name: string;
  path: string;
  type: "directory" | "file" | "symlink" | "special" | "unknown";
  bytes: number;
  human: string;
  percent: number;
  percent_of_root: number;
  elements: number;
  mtime: number;
  modified_iso: string | null;
  max_depth: number;
  had_error: boolean;
  kind: Classification["kind"];
  risk: Classification["risk"];
  reason: string;
  regenerate: string | null;
  omitted_children: number;
  omitted_bytes: number;
  children: BaobabNode[];
}

export interface BaobabScanOptions {
  depth?: number;
  maxChildren?: number;
  minBytes?: number;
  minPercent?: number;
  topFiles?: number;
  minFileBytes?: number;
  dirsOnly?: boolean;
  crossMounts?: boolean;
  workers?: number;
  timeoutMs?: number;
  engine?: "auto" | ScanEngine;
}

export interface BaobabScanResult {
  engine: ScanEngine;
  root: string;
  workers: number;
  duration_ms: number;
  total_nodes: number;
  truncated: boolean;
  tree: BaobabNode;
  largest_files: LargestFile[];
  ascii_tree: string;
}

interface RawZigNode {
  name: string;
  path: string;
  type: "directory" | "file" | "symlink" | "special" | "unknown";
  bytes: number;
  percent: number;
  percent_of_root: number;
  elements: number;
  mtime: number;
  max_depth: number;
  had_error: boolean;
  omitted_children: number;
  omitted_bytes: number;
  children: RawZigNode[];
}

interface RawZigOutput {
  engine: "baobab_zig";
  root_path: string;
  workers: number;
  duration_ms: number;
  total_nodes: number;
  cancelled: boolean;
  tree: RawZigNode;
  largest_files: LargestFile[];
}

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut: boolean;
}

export function humanBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = Math.max(0, bytes);
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function humanBytesDecimal(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = Math.max(0, bytes);
  let index = 0;
  while (value >= 1000 && index < units.length - 1) {
    value /= 1000;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

/** Localiza el binario nativo `baobab_zig_scan` (env -> ~/.local/bin -> ISyCo/tools/baobab_zig). */
export function findBaobabScanner(env: Record<string, string | undefined> = process.env): string | null {
  const candidates: string[] = [];
  const configured = env.ISYMCP_BAOBAB_SCAN_BIN?.trim();
  if (configured) candidates.push(configured);

  const home = homedir();
  candidates.push(join(home, ".local", "bin", "baobab-zig-scan"));
  // En entornos con HOME virtualizado (p. ej. cuentas aisladas), derivar el home real desde $USER o la raíz /home/<user>.
  const user = env.USER?.trim() || env.LOGNAME?.trim();
  const realHome = user ? join("/home", user) : home;
  if (realHome !== home) {
    candidates.push(join(realHome, ".local", "bin", "baobab-zig-scan"));
  }
  const repoSibling = resolve(import.meta.dir, "..", "..", "..", "ISyCo", "tools", "baobab_zig", "zig-out", "bin", "baobab_zig_scan");
  candidates.push(repoSibling);
  candidates.push(join(realHome, "Development", "ISyCo", "tools", "baobab_zig", "zig-out", "bin", "baobab_zig_scan"));
  candidates.push(join(home, "Development", "ISyCo", "tools", "baobab_zig", "zig-out", "bin", "baobab_zig_scan"));

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function lowPriority(): string[] {
  const prefix: string[] = [];
  if (existsSync("/usr/bin/ionice") || existsSync("/bin/ionice")) prefix.push("ionice", "-c3");
  if (existsSync("/usr/bin/nice") || existsSync("/bin/nice")) prefix.push("nice", "-n19");
  return prefix;
}

async function run(command: string[], timeoutMs: number): Promise<RunResult> {
  const proc = Bun.spawn(command, {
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
  return { stdout, stderr, code, timedOut };
}

/** Uso del sistema de archivos que contiene `path`. */
export function filesystemUsage(path: string): { total_bytes: number; free_bytes: number; used_bytes: number; used_percent: number } {
  const stats = statfsSync(path);
  const total = Number(stats.blocks) * Number(stats.bsize);
  const free = Number(stats.bavail) * Number(stats.bsize);
  const used = total - free;
  return {
    total_bytes: total,
    free_bytes: free,
    used_bytes: used,
    used_percent: total > 0 ? Math.round(((used / total) * 100 + Number.EPSILON) * 10) / 10 : 0,
  };
}

function formatMtimeIso(mtime: number): string | null {
  if (!mtime || !Number.isFinite(mtime) || mtime <= 0) return null;
  try {
    return new Date(mtime * 1000).toISOString();
  } catch {
    return null;
  }
}

function enrichNode(raw: RawZigNode, rootPath: string): BaobabNode {
  const info = raw.path === rootPath ? classify(raw.path) : inheritFromRoot(rootPath, classify(raw.path));
  return {
    name: raw.name,
    path: raw.path,
    type: raw.type,
    bytes: raw.bytes,
    human: humanBytes(raw.bytes),
    percent: raw.percent,
    percent_of_root: raw.percent_of_root,
    elements: raw.elements,
    mtime: raw.mtime,
    modified_iso: formatMtimeIso(raw.mtime),
    max_depth: raw.max_depth,
    had_error: raw.had_error,
    ...info,
    omitted_children: raw.omitted_children,
    omitted_bytes: raw.omitted_bytes,
    children: (raw.children ?? []).map((child) => enrichNode(child, rootPath)),
  };
}

function bar(percent: number, width = 12): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

/** Representación textual compacta estilo Baobab (para lectura rápida en terminal o LLM sin visión). */
export function formatAsciiTree(root: BaobabNode, maxDepth = 2, maxChildren = 12): string {
  const lines: string[] = [];
  lines.push(`${root.path}  ${root.human}  (${root.elements.toLocaleString("en-US")} elementos)`);

  function walk(node: BaobabNode, prefix: string, depth: number) {
    if (depth > maxDepth) return;
    const kids = node.children.slice(0, maxChildren);
    kids.forEach((child, idx) => {
      const isLast = idx === kids.length - 1 && node.omitted_children === 0 && node.children.length <= maxChildren;
      const branch = isLast ? "└─ " : "├─ ";
      const pct = `${child.percent.toFixed(1).padStart(5)}%`;
      const size = child.human.padStart(9);
      const elems = child.type === "directory" ? `${child.elements} elem` : "file";
      const tag = child.risk === "keep" ? "[keep]" : child.risk === "safe" ? "[cache]" : child.risk === "regenerable" ? "[build]" : "";
      lines.push(`${prefix}${branch}${bar(child.percent, 10)} ${pct}  ${size}  ${child.name}${child.type === "directory" ? "/" : ""}  (${elems})${tag ? " " + tag : ""}`);
      if (depth < maxDepth && child.children.length > 0) {
        walk(child, `${prefix}${isLast ? "   " : "│  "}`, depth + 1);
      }
    });
    const extraCount = node.omitted_children + Math.max(0, node.children.length - maxChildren);
    if (extraCount > 0) {
      const extraBytes = node.omitted_bytes + node.children.slice(maxChildren).reduce((s, c) => s + c.bytes, 0);
      lines.push(`${prefix}└─ … +${extraCount} elementos menores (${humanBytes(extraBytes)})`);
    }
  }

  walk(root, "", 1);
  return lines.join("\n");
}

async function runZigScanner(target: string, options: BaobabScanOptions): Promise<RawZigOutput | null> {
  const bin = findBaobabScanner();
  if (!bin) return null;

  const args: string[] = [bin, target];
  if (options.depth !== undefined) args.push("--depth", String(options.depth));
  if (options.maxChildren !== undefined) args.push("--max-children", String(options.maxChildren));
  if (options.minBytes !== undefined && options.minBytes > 0) args.push("--min-bytes", String(Math.floor(options.minBytes)));
  if (options.minPercent !== undefined && options.minPercent > 0) args.push("--min-percent", String(options.minPercent));
  if (options.topFiles !== undefined && options.topFiles > 0) args.push("--top-files", String(options.topFiles));
  if (options.minFileBytes !== undefined && options.minFileBytes > 0) args.push("--min-file-bytes", String(Math.floor(options.minFileBytes)));
  if (options.dirsOnly) args.push("--dirs-only");
  if (options.crossMounts) args.push("--cross-mounts");
  if (options.workers !== undefined && options.workers > 0) args.push("--workers", String(options.workers));

  const res = await run(args, options.timeoutMs ?? 120_000);
  if (res.timedOut) {
    throw new Error(`baobab_zig_scan excedió timeout de ${options.timeoutMs ?? 120_000} ms`);
  }
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error(`baobab_zig_scan falló (code ${res.code}): ${res.stderr.trim() || "sin salida"}`);
  }
  return JSON.parse(res.stdout) as RawZigOutput;
}

/** Construye un BaobabNode mínimo desde la salida plana de `du` cuando `baobab_zig_scan` no está disponible. */
async function scanBaobabTreeFallbackDu(target: string, options: BaobabScanOptions): Promise<BaobabScanResult> {
  const depth = options.depth ?? 3;
  const maxChildren = options.maxChildren ?? 25;
  const minBytes = options.minBytes ?? 0;
  const minPercent = options.minPercent ?? 0;
  const timeoutMs = options.timeoutMs ?? 180_000;
  const started = Date.now();

  const args = [...lowPriority(), "du", "-x", "-d", String(depth), "-B1", "--", target];
  const result = await run(args, timeoutMs);
  if (result.code !== 0 && !result.stdout.trim()) {
    throw new Error(`du falló (code ${result.code}): ${result.stderr.trim() || "sin stderr"}`);
  }

  const sizeMap = new Map<string, number>();
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const bytes = Number(line.slice(0, tab));
    const rawPath = line.slice(tab + 1).trim();
    if (!Number.isFinite(bytes) || !rawPath) continue;
    sizeMap.set(resolve(rawPath), bytes);
  }

  const rootBytes = sizeMap.get(target) ?? 0;
  const childrenMap = new Map<string, string[]>();
  for (const p of sizeMap.keys()) {
    if (p === target) continue;
    const parent = dirname(p);
    const list = childrenMap.get(parent) ?? [];
    list.push(p);
    childrenMap.set(parent, list);
  }

  function buildNode(p: string, parentBytes: number, curDepth: number): BaobabNode {
    const bytes = sizeMap.get(p) ?? 0;
    const pct = parentBytes > 0 ? Math.round((bytes / parentBytes) * 10000) / 100 : 0;
    const pctRoot = rootBytes > 0 ? Math.round((bytes / rootBytes) * 10000) / 100 : 0;
    const info = p === target ? classify(p) : inheritFromRoot(target, classify(p));
    const rawKids = (childrenMap.get(p) ?? []).sort((a, b) => (sizeMap.get(b) ?? 0) - (sizeMap.get(a) ?? 0));

    const kept: BaobabNode[] = [];
    let omittedChildren = 0;
    let omittedBytes = 0;
    if (curDepth < depth) {
      for (const kidPath of rawKids) {
        const kb = sizeMap.get(kidPath) ?? 0;
        const kpct = bytes > 0 ? (kb / bytes) * 100 : 0;
        if (kept.length < maxChildren && kb >= minBytes && kpct >= minPercent) {
          kept.push(buildNode(kidPath, bytes, curDepth + 1));
        } else {
          omittedChildren += 1;
          omittedBytes += kb;
        }
      }
    } else {
      omittedChildren = rawKids.length;
    }

    return {
      name: p === "/" ? "/" : basename(p),
      path: p,
      type: "directory",
      bytes,
      human: humanBytes(bytes),
      percent: p === target ? 100 : pct,
      percent_of_root: p === target ? 100 : pctRoot,
      elements: 0,
      mtime: 0,
      modified_iso: null,
      max_depth: 0,
      had_error: false,
      ...info,
      omitted_children: omittedChildren,
      omitted_bytes: omittedBytes,
      children: kept,
    };
  }

  const tree = buildNode(target, rootBytes, 0);
  let files: LargestFile[] = [];
  if (options.topFiles && options.topFiles > 0) {
    const lf = await largestFiles(target, options.minFileBytes ?? 0, options.topFiles, timeoutMs);
    files = lf.files.map((f) => ({ path: f.path, name: basename(f.path), bytes: f.bytes }));
  }

  return {
    engine: "du",
    root: target,
    workers: 1,
    duration_ms: Date.now() - started,
    total_nodes: sizeMap.size,
    truncated: result.timedOut,
    tree,
    largest_files: files,
    ascii_tree: formatAsciiTree(tree, Math.min(depth, 2), 12),
  };
}

/**
 * Escaneo jerárquico estilo Baobab. Usa `baobab_zig_scan` en paralelo (por defecto)
 * devolviendo árbol completo con `%`, `elements`, `mtime`, clasificación y `largest_files`
 * en una sola pasada; si no está el binario, usa `du` como respaldo.
 */
export async function scanBaobabTree(root: string, options: BaobabScanOptions = {}): Promise<BaobabScanResult> {
  const target = resolve(root);
  const depth = options.depth ?? 3;
  const maxChildren = options.maxChildren ?? 25;
  const mode = options.engine ?? "auto";

  if (mode !== "du") {
    const bin = findBaobabScanner();
    if (bin) {
      const raw = await runZigScanner(target, { ...options, depth, maxChildren });
      if (raw) {
        const tree = enrichNode(raw.tree, raw.root_path);
        return {
          engine: "baobab_zig",
          root: raw.root_path,
          workers: raw.workers,
          duration_ms: Math.round(raw.duration_ms * 100) / 100,
          total_nodes: raw.total_nodes,
          truncated: raw.cancelled,
          tree,
          largest_files: raw.largest_files ?? [],
          ascii_tree: formatAsciiTree(tree, Math.min(depth, 2), 12),
        };
      }
    } else if (mode === "baobab_zig") {
      throw new Error("baobab_zig_scan no encontrado en el sistema (compila tools/baobab_zig con `zig build -Drelease`)");
    }
  }

  return scanBaobabTreeFallbackDu(target, options);
}

function flattenDirectories(node: BaobabNode, target: string, out: Entry[]): void {
  for (const child of node.children) {
    if (child.type === "directory" && child.path !== target) {
      out.push({
        path: child.path,
        name: child.name,
        bytes: child.bytes,
        kind: child.kind,
        risk: child.risk,
        reason: child.reason,
        regenerate: child.regenerate,
        elements: child.elements,
        mtime: child.mtime,
        percent: child.percent,
        percent_of_root: child.percent_of_root,
        type: child.type,
      });
    }
    if (child.children.length > 0) flattenDirectories(child, target, out);
  }
}

/**
 * Tamaños por directorio (usa `baobab_zig_scan` si existe; respaldo `du -x -d <depth> -B1`).
 * Devuelve entradas ordenadas de mayor a menor, sin la raíz, sin symlinks y sin cruzar mounts.
 */
export async function scanTree(
  root: string,
  depth: number,
  timeoutMs = 180_000,
  options: { topFiles?: number; minFileBytes?: number; engine?: "auto" | ScanEngine } = {},
): Promise<ScanResult> {
  const started = Date.now();
  const target = resolve(root);
  const mode = options.engine ?? "auto";

  if (mode !== "du" && findBaobabScanner()) {
    try {
      const zig = await scanBaobabTree(target, {
        depth,
        maxChildren: 2000,
        dirsOnly: true,
        topFiles: options.topFiles ?? 0,
        minFileBytes: options.minFileBytes ?? 0,
        timeoutMs,
        engine: "baobab_zig",
      });
      const entries: Entry[] = [];
      flattenDirectories(zig.tree, zig.root, entries);
      entries.sort((a, b) => b.bytes - a.bytes);
      return {
        root: zig.root,
        entries,
        truncated: zig.truncated,
        duration_ms: Math.round(zig.duration_ms),
        engine: "baobab_zig",
        workers: zig.workers,
        root_bytes: zig.tree.bytes,
        root_elements: zig.tree.elements,
        largest_files: zig.largest_files,
      };
    } catch (error) {
      if (mode === "baobab_zig") throw error;
      /* fallback transparente a du si baobab_zig_scan falla en un caso borde */
    }
  }

  const args = [...lowPriority(), "du", "-x", "-d", String(depth), "-B1", "--", target];
  let result: RunResult;
  try {
    result = await run(args, timeoutMs);
  } catch (error) {
    throw new Error(`no se pudo ejecutar du: ${(error as Error).message}`);
  }
  if (result.code !== 0 && !result.stdout.trim()) {
    throw new Error(`du falló (code ${result.code}): ${result.stderr.trim() || "sin stderr"}`);
  }
  const entries: Entry[] = [];
  let rootBytes: number | undefined;
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const bytes = Number(line.slice(0, tab));
    const rawPath = line.slice(tab + 1).trim();
    if (!Number.isFinite(bytes) || !rawPath) continue;
    const path = resolve(rawPath);
    if (path === target) {
      rootBytes = bytes;
      continue;
    }
    const info = inheritFromRoot(target, classify(path));
    entries.push({ path, name: basename(path), bytes, ...info, type: "directory" });
  }
  entries.sort((a, b) => b.bytes - a.bytes);
  return {
    root: target,
    entries,
    truncated: result.timedOut,
    duration_ms: Date.now() - started,
    engine: "du",
    workers: 1,
    root_bytes: rootBytes,
  };
}

function largestFilesJs(
  target: string,
  minBytes: number,
  limit: number,
  timeoutMs: number,
): { files: Array<{ path: string; bytes: number }>; truncated: boolean } {
  const deadline = Date.now() + timeoutMs;
  const files: Array<{ path: string; bytes: number }> = [];
  const seenIno = new Set<string>();
  let truncated = false;

  let rootDev: bigint | undefined;
  try {
    rootDev = lstatSync(target, { bigint: true }).dev;
  } catch {
    rootDev = undefined;
  }

  const stack = [target];
  while (stack.length > 0) {
    if (Date.now() > deadline) {
      truncated = true;
      break;
    }
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      let st;
      try {
        st = lstatSync(full, { bigint: true });
      } catch {
        continue;
      }
      if (rootDev !== undefined && st.dev !== rootDev) continue;
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile()) {
        const bytes = Number(st.size);
        if (bytes < minBytes) continue;
        if (st.ino !== 0n) {
          const key = `${st.dev}:${st.ino}`;
          if (seenIno.has(key)) continue;
          seenIno.add(key);
        }
        files.push({ path: full, bytes });
      }
    }
  }
  files.sort((a, b) => b.bytes - a.bytes);
  return { files: files.slice(0, limit), truncated };
}

/** Archivos más grandes bajo `root` (opt-in: `find` en POSIX con respaldo JS portable). */
export async function largestFiles(
  root: string,
  minBytes: number,
  limit: number,
  timeoutMs = 120_000,
): Promise<{ files: Array<{ path: string; bytes: number }>; truncated: boolean }> {
  const target = resolve(root);
  if (process.platform === "win32") {
    return largestFilesJs(target, minBytes, limit, timeoutMs);
  }
  const args = [...lowPriority(), "find", target, "-xdev", "-type", "f", "-size", `+${Math.max(0, Math.floor(minBytes / 1024))}k`, "-printf", "%s\\t%p\\n"];
  const result = await run(args, timeoutMs);
  const files: Array<{ path: string; bytes: number }> = [];
  for (const line of result.stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const bytes = Number(line.slice(0, tab));
    const rawPath = line.slice(tab + 1).trim();
    if (Number.isFinite(bytes) && rawPath) files.push({ path: resolve(rawPath), bytes });
  }
  if (result.code !== 0 && files.length === 0 && !result.timedOut) {
    return largestFilesJs(target, minBytes, limit, timeoutMs);
  }
  files.sort((a, b) => b.bytes - a.bytes);
  return { files: files.slice(0, limit), truncated: result.timedOut };
}
