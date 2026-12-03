import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ConsoleRecord } from "../src/console-registry";
import {
  findIsytaskMetrics, parseSnapshot, processGet, ProcessSnapshotCache, processTop, selectRows, verifiedConsoleFor,
  type ProcessRow, type ProcessSnapshot,
} from "../src/process-metrics";

const host = { boot_id: "70959cda-499d-4627-a532-a87a4c22f751", btime: 1_796_153_461, ncpu: 12, clk_tck: 100, mem_total_bytes: 16e9 };

function row(pid: number, cpu: number | null, mem: number, io: number | null, extra: Partial<ProcessRow> = {}): ProcessRow {
  return {
    pid, ppid: 1, name: `p${pid}`, starttime_ticks: 1000 + pid, state: "S", threads: 1, uid: 1000, kernel: false,
    cpu_pct: cpu, cpu_unknown: cpu === null ? "cold" : null, mem_private_bytes: mem,
    io_bps: io, io_unknown: io === null ? "not_readable" : null, ...extra,
  };
}

function snapshot(processes: ProcessRow[]): ProcessSnapshot {
  return {
    schema: "isytask.process-metrics", version: 1, host, sampled_at_ms: 1_796_200_000_000, interval_ms: 1000.4,
    requested_interval_ms: 1000, units: { cpu_pct: "%" }, unknown: { cold: "x" },
    overhead: { first_sample_ms: 22, second_sample_ms: 21, self_cpu_ms: 45, procs_scanned: processes.length },
    matched: processes.length, returned: processes.length, processes,
  };
}

const ROWS = [row(10, 50, 100, 10), row(11, null, 9000, null), row(12, 2, 5000, 0), row(2, 80, 0, null, { kernel: true })];

function cacheWith(snap: ProcessSnapshot, opts: { ttlMs?: number; now?: () => number } = {}) {
  return new ProcessSnapshotCache({
    bin: () => "/fake/isytask-metrics",
    runner: async (argv) => {
      expect(argv).toEqual(["/fake/isytask-metrics", "--interval-ms", "1000", "--sort", "pid", "--limit", "0", "--include-kernel"]);
      await new Promise((r) => setTimeout(r, 5));
      return { code: 0, stdout: JSON.stringify(snap), stderr: "" };
    },
    ...opts,
  });
}

describe("process.top / process.get", () => {
  it("rejects unknown schema or version instead of guessing", () => {
    expect(() => parseSnapshot("{")).toThrow(/bad_json/);
    expect(() => parseSnapshot(JSON.stringify({ ...snapshot([]), schema: "other" }))).toThrow(/schema_mismatch/);
    expect(() => parseSnapshot(JSON.stringify({ ...snapshot([]), version: 2 }))).toThrow(/version_unsupported/);
  });

  it("sorts with unknown last, filters thresholds (unknown never passes) and hides kernel threads", () => {
    const q = { sort: "cpu" as const, limit: 10, include_kernel: false };
    expect(selectRows(ROWS, q).rows.map((r) => r.pid)).toEqual([10, 12, 11]);
    expect(selectRows(ROWS, { ...q, min_cpu_pct: 1 }).rows.map((r) => r.pid)).toEqual([10, 12]);
    expect(selectRows(ROWS, { ...q, sort: "mem", limit: 1 })).toMatchObject({ matched: 3, rows: [{ pid: 11 }] });
    expect(selectRows(ROWS, { ...q, sort: "io", min_io_bps: 0 }).rows.map((r) => r.pid)).toEqual([10, 12]);
    expect(selectRows(ROWS, { ...q, include_kernel: true }).rows[0].pid).toBe(2);
  });

  it("validates limits strictly", async () => {
    const cache = cacheWith(snapshot(ROWS));
    await expect(processTop({ limit: 0 }, { cache })).rejects.toThrow(/invalid_limit/);
    await expect(processTop({ limit: 101 }, { cache })).rejects.toThrow(/invalid_limit/);
    await expect(processTop({ sort: "name" }, { cache })).rejects.toThrow(/invalid_sort/);
    await expect(processTop({ min_cpu_pct: -1 }, { cache })).rejects.toThrow(/invalid_min_cpu_pct/);
    await expect(processGet({ pid: "abc" }, { cache })).rejects.toThrow(/invalid_pid/);
  });

  it("shares one snapshot between concurrent callers (no per-agent polling)", async () => {
    const cache = cacheWith(snapshot(ROWS));
    const results = await Promise.all(Array.from({ length: 10 }, () => processTop({}, { cache })));
    expect(cache.runs).toBe(1);
    expect(results.map((r) => r.overhead.cache).sort()).toEqual(["miss", ...Array(9).fill("shared")]);
    const later = await processTop({}, { cache });
    expect(later.overhead.cache).toBe("hit");
    expect(cache.runs).toBe(1);
  });

  it("re-samples after the TTL", async () => {
    let t = 0;
    const cache = cacheWith(snapshot(ROWS), { ttlMs: 2000, now: () => t });
    await processTop({}, { cache });
    t = 2500;
    await processTop({}, { cache });
    expect(cache.runs).toBe(2);
  });

  it("exposes explicit units, unknowns, identity and overhead; no argv/env/exe", async () => {
    const top = await processTop({ limit: 3 }, { cache: cacheWith(snapshot(ROWS)) });
    expect(top.schema).toBe("isytask.process-metrics/v1");
    expect(top.interval_ms).toBe(1000.4);
    expect(top.overhead).toMatchObject({ second_sample_ms: 21, cache: "miss" });
    const cold = top.processes.find((p) => p.pid === 11)!;
    expect(cold).toMatchObject({ cpu_pct: null, cpu_unknown: "cold", io_bps: null, io_unknown: "not_readable" });
    expect(cold.identity).toEqual({ boot_id: host.boot_id, pid: 11, starttime_ticks: 1011 });
    for (const k of ["cmdline", "exe", "env", "argv", "user"]) expect(k in cold).toBe(false);
  });

  it("process.get: not_found, identity_mismatch (recycled PID) and boot mismatch", async () => {
    const cache = cacheWith(snapshot(ROWS));
    expect(await processGet({ pid: 999 }, { cache })).toMatchObject({ found: false, reason: "not_found" });
    expect(await processGet({ pid: 10, starttime_ticks: 1 }, { cache })).toMatchObject({ found: false, reason: "identity_mismatch" });
    expect(await processGet({ pid: 10, boot_id: "other" }, { cache })).toMatchObject({ found: false, reason: "boot_id_mismatch" });
    expect(await processGet({ pid: 10, starttime_ticks: 1010 }, { cache })).toMatchObject({ found: true, process: { pid: 10 } });
  });

  it("console_id only when the registry verifies the link", () => {
    const r = row(4242, 1, 1, 1, { starttime_ticks: 50_000 }); // arrancó en btime + 500 s
    const startMs = (host.btime + 500) * 1000;
    const con = (over: Partial<ConsoleRecord>) => ({ console_id: "con-aaaaaaaa", agent_pid: 4242, alive: true, created_at: startMs - 1000, ...over }) as ConsoleRecord;
    expect(verifiedConsoleFor(r, host, [con({})])).toBe("con-aaaaaaaa");
    expect(verifiedConsoleFor(r, host, [con({ alive: false })])).toBeNull();
    expect(verifiedConsoleFor(r, host, [con({ agent_pid: 1 })])).toBeNull();
    // PID reciclado: el proceso arrancó una hora después de lanzar la consola
    expect(verifiedConsoleFor(r, host, [con({ created_at: startMs - 3_600_000 })])).toBeNull();
  });
});

// Prueba local real contra ISyTask (si el binario está disponible).
const REAL_BIN = process.env.ISYMCP_ISYTASK_METRICS_BIN
  ?? [join(import.meta.dir, "..", "..", "ISyTask-metrics", "zig-out", "bin", "isytask-metrics")].find((p) => existsSync(p))
  ?? findIsytaskMetrics();

describe.skipIf(!REAL_BIN)("process.top against the real isytask-metrics", () => {
  it("sees a bounded busy process at ~1 core and matches a direct ISyTask run within tolerance", async () => {
    const busy = Bun.spawn(["python3", "-c", "import time\ne=time.time()+15\nwhile time.time()<e: pass"], { stdout: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const cache = new ProcessSnapshotCache({ bin: () => REAL_BIN!, ttlMs: 0 });
      const t0 = performance.now();
      const viaMcp = await processGet({ pid: busy.pid }, { cache });
      const latency = performance.now() - t0;
      expect(viaMcp.found).toBe(true);
      const p = (viaMcp as any).process;
      const ncpu = viaMcp.host.ncpu;
      const TOL = 3; // puntos porcentuales: dos ejecuciones distintas NO comparten snapshot
      expect(Math.abs(p.cpu_pct - 100 / ncpu)).toBeLessThanOrEqual(TOL);
      // ISyTask directo, otra ventana de muestreo: misma magnitud dentro de la tolerancia.
      const direct = JSON.parse(Bun.spawnSync([REAL_BIN!, "--pid", String(busy.pid), "--interval-ms", "1000"]).stdout.toString());
      expect(Math.abs(direct.processes[0].cpu_pct - p.cpu_pct)).toBeLessThanOrEqual(TOL);
      expect(direct.processes[0].starttime_ticks).toBe(p.starttime_ticks);
      console.log(`[process-metrics real] cpu via MCP=${p.cpu_pct} direct=${direct.processes[0].cpu_pct} expected≈${(100 / ncpu).toFixed(2)} ` +
        `latency=${latency.toFixed(0)}ms interval=${viaMcp.interval_ms}ms sample=${viaMcp.overhead.second_sample_ms}ms self_cpu=${viaMcp.overhead.self_cpu_ms}ms`);
    } finally {
      busy.kill();
    }
  }, 20_000);
});
