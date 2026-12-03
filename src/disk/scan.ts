// src/disk/scan.ts — Motor de escaneo: `du` (nativo, rápido) con prefijo de baja
// prioridad de I/O. Nunca sigue symlinks ni cruza sistemas de archivos (`-x`).
import { statfsSync } from "node:fs";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { classify, inheritFromRoot, type Classification } from "./policy";

export interface Entry {
  path: string;
  name: string;
  bytes: number;
  kind: Classification["kind"];
  risk: Classification["risk"];
  reason: string;
  regenerate: string | null;
}

export interface ScanResult {
  root: string;
  entries: Entry[];
  truncated: boolean;
  duration_ms: number;
}

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut: boolean;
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

/**
 * Tamaños por directorio con `du -x -d <depth> -B1`. Devuelve entradas ordenadas
 * de mayor a menor, sin la raíz, sin symlinks y sin cruzar mounts.
 */
export async function scanTree(root: string, depth: number, timeoutMs = 180_000): Promise<ScanResult> {
  const started = Date.now();
  const target = resolve(root);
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
  for (const line of result.stdout.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const bytes = Number(line.slice(0, tab));
    const rawPath = line.slice(tab + 1).trim();
    if (!Number.isFinite(bytes) || !rawPath) continue;
    const path = resolve(rawPath);
    if (path === target) continue;
    const info = inheritFromRoot(target, classify(path));
    entries.push({ path, name: basename(path), bytes, ...info });
  }
  entries.sort((a, b) => b.bytes - a.bytes);
  return { root: target, entries, truncated: result.timedOut, duration_ms: Date.now() - started };
}

/** Archivos más grandes bajo `root` (opt-in: `find` es más caro que `du`). */
export async function largestFiles(
  root: string,
  minBytes: number,
  limit: number,
  timeoutMs = 120_000,
): Promise<{ files: Array<{ path: string; bytes: number }>; truncated: boolean }> {
  const target = resolve(root);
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
  files.sort((a, b) => b.bytes - a.bytes);
  return { files: files.slice(0, limit), truncated: result.timedOut };
}
