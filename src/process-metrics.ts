// src/process-metrics.ts — process.top / process.get sobre ISyTask (isytask-metrics, esquema v1).
//
// ISyTask muestrea /proc con el MISMO Sampler de su GUI y devuelve un documento JSON versionado
// (dos muestras separadas por interval_ms). Aquí NO se recalcula nada: se valida el esquema, se
// filtra/ordena/limita y se adjunta console_id solo cuando el registro de consolas lo verifica.
//
// Sin sondeo por agente: todas las llamadas de este proceso comparten UN snapshot (single-flight)
// mientras tenga menos de ISYMCP_PROCESS_CACHE_MS (defecto 2000 ms). Diez agentes preguntando a la
// vez = una sola ejecución de isytask-metrics.
//
// Solo lectura y sin autoridad: ver un proceso (ni su console_id) NO concede permiso para
// escribirle ni controlarlo; eso es tui.message, con su propio gate.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ConsoleRecord } from "./console-registry";

export const PROCESS_SCHEMA = "isytask.process-metrics";
export const PROCESS_SCHEMA_VERSION = 1;
export const PROCESS_TOP_MAX = 100;

export interface ProcessRow {
  pid: number;
  ppid: number;
  name: string;
  starttime_ticks: number;
  state: string;
  threads: number;
  uid: number;
  kernel: boolean;
  cpu_pct: number | null;
  cpu_unknown: "cold" | null;
  mem_private_bytes: number;
  io_bps: number | null;
  io_unknown: "cold" | "not_readable" | null;
}

export interface ProcessSnapshot {
  schema: string;
  version: number;
  host: { boot_id: string; btime: number; ncpu: number; clk_tck: number; mem_total_bytes: number };
  sampled_at_ms: number;
  interval_ms: number;
  requested_interval_ms: number;
  units: Record<string, string>;
  unknown: Record<string, string>;
  overhead: { first_sample_ms: number; second_sample_ms: number; self_cpu_ms: number; procs_scanned: number };
  matched: number;
  returned: number;
  processes: ProcessRow[];
}

export function processMetricsDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ISYMCP_DISABLE_PROCESS_METRICS === "1";
}

/** Binario de ISyTask: ISYMCP_ISYTASK_METRICS_BIN > PATH > ~/.local/bin. null si no está. */
export function findIsytaskMetrics(env: Record<string, string | undefined> = process.env): string | null {
  const explicit = env.ISYMCP_ISYTASK_METRICS_BIN?.trim();
  if (explicit) return existsSync(explicit) ? explicit : null;
  const onPath = Bun.which("isytask-metrics");
  if (onPath) return onPath;
  const local = join(homedir(), ".local", "bin", "isytask-metrics");
  return existsSync(local) ? local : null;
}

/** Valida la forma del documento; un esquema desconocido es un error, no un "mejor esfuerzo". */
export function parseSnapshot(text: string): ProcessSnapshot {
  let doc: any;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error("isytask_bad_json");
  }
  if (doc?.schema !== PROCESS_SCHEMA) throw new Error(`isytask_schema_mismatch:${String(doc?.schema)}`);
  if (doc.version !== PROCESS_SCHEMA_VERSION) throw new Error(`isytask_version_unsupported:${String(doc.version)}`);
  if (!Array.isArray(doc.processes) || typeof doc.host?.boot_id !== "string") throw new Error("isytask_shape_invalid");
  return doc as ProcessSnapshot;
}

type Runner = (argv: string[], timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>;

const defaultRunner: Runner = async (argv, timeoutMs) => {
  const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr: stderr.slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
};

export interface SnapshotMeta {
  cache: "miss" | "hit" | "shared";
  snapshot_age_ms: number;
  fetch_ms: number | null;
}

/** Caché single-flight de snapshots completos. Una instancia por proceso (o por test). */
export class ProcessSnapshotCache {
  private last: { at: number; snap: ProcessSnapshot; fetchMs: number } | null = null;
  private inflight: Promise<{ snap: ProcessSnapshot; fetchMs: number }> | null = null;
  runs = 0;

  constructor(
    private opts: {
      bin?: () => string | null;
      runner?: Runner;
      ttlMs?: number;
      intervalMs?: number;
      now?: () => number;
    } = {},
  ) {}

  private ttl(): number {
    return this.opts.ttlMs ?? (Number(process.env.ISYMCP_PROCESS_CACHE_MS) || 2000);
  }

  async get(): Promise<{ snap: ProcessSnapshot; meta: SnapshotMeta }> {
    const now = this.opts.now ?? Date.now;
    if (this.last && now() - this.last.at < this.ttl()) {
      return { snap: this.last.snap, meta: { cache: "hit", snapshot_age_ms: now() - this.last.at, fetch_ms: null } };
    }
    if (this.inflight) {
      const r = await this.inflight;
      return { snap: r.snap, meta: { cache: "shared", snapshot_age_ms: Math.max(0, now() - (this.last?.at ?? now())), fetch_ms: r.fetchMs } };
    }
    this.inflight = this.fetch();
    try {
      const r = await this.inflight;
      this.last = { at: now(), snap: r.snap, fetchMs: r.fetchMs };
      return { snap: r.snap, meta: { cache: "miss", snapshot_age_ms: 0, fetch_ms: r.fetchMs } };
    } finally {
      this.inflight = null;
    }
  }

  private async fetch(): Promise<{ snap: ProcessSnapshot; fetchMs: number }> {
    const bin = (this.opts.bin ?? (() => findIsytaskMetrics()))();
    if (!bin) throw new Error("isytask_metrics_missing: instala ISyTask (zig build) o define ISYMCP_ISYTASK_METRICS_BIN");
    const interval = this.opts.intervalMs ?? 1000;
    // Snapshot COMPLETO (todos los procesos, kernel incluido): los filtros se aplican aquí para que
    // todas las consultas compartan la misma muestra.
    const argv = [bin, "--interval-ms", String(interval), "--sort", "pid", "--limit", "0", "--include-kernel"];
    const t0 = performance.now();
    this.runs++;
    const r = await (this.opts.runner ?? defaultRunner)(argv, interval + 5000);
    const fetchMs = Math.round(performance.now() - t0);
    if (r.code !== 0) throw new Error(`isytask_failed: exit ${r.code} ${r.stderr.trim()}`);
    return { snap: parseSnapshot(r.stdout), fetchMs };
  }
}

export type SortKey = "cpu" | "mem" | "io" | "pid";

export interface TopQuery {
  sort: SortKey;
  limit: number;
  min_cpu_pct?: number;
  min_mem_bytes?: number;
  min_io_bps?: number;
  include_kernel: boolean;
}

/** Valida argumentos de process.top: límites estrictos, nada implícito. */
export function parseTopQuery(args: Record<string, unknown>): TopQuery {
  const sort = String(args.sort ?? "cpu");
  if (!["cpu", "mem", "io", "pid"].includes(sort)) throw new Error(`invalid_sort:${sort} (cpu|mem|io|pid)`);
  const limit = args.limit === undefined ? 10 : Number(args.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > PROCESS_TOP_MAX) throw new Error(`invalid_limit: entero 1..${PROCESS_TOP_MAX}`);
  const num = (k: string): number | undefined => {
    if (args[k] === undefined || args[k] === null) return undefined;
    const v = Number(args[k]);
    if (!Number.isFinite(v) || v < 0) throw new Error(`invalid_${k}: número >= 0`);
    return v;
  };
  return {
    sort: sort as SortKey,
    limit,
    min_cpu_pct: num("min_cpu_pct"),
    min_mem_bytes: num("min_mem_bytes"),
    min_io_bps: num("min_io_bps"),
    include_kernel: args.include_kernel === true,
  };
}

/** Mismas reglas que metrics_core.zig (select): desconocido nunca supera un umbral y va al final. */
export function selectRows(rows: ProcessRow[], q: TopQuery): { rows: ProcessRow[]; matched: number } {
  const kept = rows.filter((r) => {
    if (r.kernel && !q.include_kernel) return false;
    if (q.min_cpu_pct !== undefined && (r.cpu_pct === null || r.cpu_pct < q.min_cpu_pct)) return false;
    if (q.min_mem_bytes !== undefined && r.mem_private_bytes < q.min_mem_bytes) return false;
    if (q.min_io_bps !== undefined && (r.io_bps === null || r.io_bps < q.min_io_bps)) return false;
    return true;
  });
  const desc = (a: number | null, b: number | null) => (a === null && b === null ? 0 : a === null ? 1 : b === null ? -1 : b - a);
  kept.sort((a, b) => {
    const o =
      q.sort === "cpu" ? desc(a.cpu_pct, b.cpu_pct)
        : q.sort === "io" ? desc(a.io_bps, b.io_bps)
          : q.sort === "mem" ? b.mem_private_bytes - a.mem_private_bytes
            : 0;
    return o !== 0 ? o : a.pid - b.pid;
  });
  return { rows: kept.slice(0, q.limit), matched: kept.length };
}

/** Inicio del proceso en epoch ms a partir de btime y starttime (ticks). */
export function processStartMs(host: ProcessSnapshot["host"], starttimeTicks: number): number {
  return Math.round((host.btime + starttimeTicks / (host.clk_tck || 100)) * 1000);
}

/**
 * console_id solo si el vínculo está verificado: la consola registró ESTE pid, el proceso arrancó
 * dentro de la ventana de lanzamiento de esa consola (created_at − 5 s … created_at + 10 min) y
 * sigue vivo. Un PID reciclado arranca después: no se vincula.
 */
export function verifiedConsoleFor(row: ProcessRow, host: ProcessSnapshot["host"], consoles: ConsoleRecord[]): string | null {
  const start = processStartMs(host, row.starttime_ticks);
  for (const c of consoles) {
    if (c.agent_pid !== row.pid || c.alive !== true) continue;
    if (start >= c.created_at - 5_000 && start <= c.created_at + 600_000) return c.console_id;
  }
  return null;
}

export function publicRow(row: ProcessRow, host: ProcessSnapshot["host"], consoles: ConsoleRecord[]) {
  const console_id = verifiedConsoleFor(row, host, consoles);
  return {
    ...row,
    identity: { boot_id: host.boot_id, pid: row.pid, starttime_ticks: row.starttime_ticks },
    ...(console_id ? { console_id } : {}),
  };
}

function envelope(snap: ProcessSnapshot, meta: SnapshotMeta, latencyMs: number) {
  return {
    schema: `${PROCESS_SCHEMA}/v${PROCESS_SCHEMA_VERSION}`,
    source: "isytask-metrics",
    sampled_at: new Date(snap.sampled_at_ms).toISOString(),
    interval_ms: snap.interval_ms,
    host: { boot_id: snap.host.boot_id, ncpu: snap.host.ncpu, mem_total_bytes: snap.host.mem_total_bytes },
    units: snap.units,
    unknown: snap.unknown,
    overhead: { ...snap.overhead, ...meta, latency_ms: latencyMs },
    note: "Solo lectura. Ver un proceso o su console_id no concede permiso para controlarlo.",
  };
}

let sharedCache: ProcessSnapshotCache | null = null;
export function defaultProcessCache(): ProcessSnapshotCache {
  return (sharedCache ??= new ProcessSnapshotCache());
}

export async function processTop(
  args: Record<string, unknown>,
  deps: { cache?: ProcessSnapshotCache; consoles?: () => ConsoleRecord[] } = {},
) {
  const t0 = performance.now();
  const q = parseTopQuery(args);
  const { snap, meta } = await (deps.cache ?? defaultProcessCache()).get();
  const sel = selectRows(snap.processes, q);
  const consoles = deps.consoles?.() ?? [];
  return {
    ...envelope(snap, meta, Math.round(performance.now() - t0)),
    query: q,
    matched: sel.matched,
    returned: sel.rows.length,
    processes: sel.rows.map((r) => publicRow(r, snap.host, consoles)),
  };
}

export async function processGet(
  args: Record<string, unknown>,
  deps: { cache?: ProcessSnapshotCache; consoles?: () => ConsoleRecord[] } = {},
) {
  const t0 = performance.now();
  const pid = Number(args.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid > 4_194_304) throw new Error("invalid_pid: entero positivo");
  const wantStart = args.starttime_ticks === undefined ? undefined : Number(args.starttime_ticks);
  if (wantStart !== undefined && (!Number.isInteger(wantStart) || wantStart < 0)) throw new Error("invalid_starttime_ticks");
  const wantBoot = args.boot_id === undefined ? undefined : String(args.boot_id);
  const { snap, meta } = await (deps.cache ?? defaultProcessCache()).get();
  const base = envelope(snap, meta, Math.round(performance.now() - t0));
  if (wantBoot !== undefined && wantBoot !== snap.host.boot_id) return { ...base, found: false, reason: "boot_id_mismatch" };
  const row = snap.processes.find((p) => p.pid === pid);
  if (!row) return { ...base, found: false, reason: "not_found" };
  if (wantStart !== undefined && row.starttime_ticks !== wantStart) {
    return { ...base, found: false, reason: "identity_mismatch", detail: "el PID existe pero es otro proceso (starttime distinto: PID reciclado)" };
  }
  return { ...base, found: true, process: publicRow(row, snap.host, deps.consoles?.() ?? []) };
}
