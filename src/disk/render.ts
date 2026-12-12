// src/disk/render.ts — Renderizado headless de vista Baobab (anillos / árbol) a PNG.
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { bridgeHome } from "../codex-sessions";
import type { BaobabScanResult } from "./scan";

export type ChartMode = "ring" | "treemap" | "none";

export interface RenderedChart {
  chart: Exclude<ChartMode, "none">;
  image_path: string;
  bytes: number;
  mimeType: "image/png";
  base64: string;
  render_ms: number;
}

const RENDER_SCRIPT = join(import.meta.dir, "render_baobab.py");

function safeSlug(input: string): string {
  return (basename(input) || "root").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 40) || "root";
}

export function defaultViewPath(root: string, chart: Exclude<ChartMode, "none">, env: Record<string, string | undefined> = process.env): string {
  const dir = join(bridgeHome(env), "disk", "views");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(dir, `${stamp}-${safeSlug(root)}-${chart}.png`);
}

export async function renderBaobabChart(
  scan: BaobabScanResult,
  filesystem: { total_bytes: number; free_bytes: number; used_bytes: number; used_percent: number },
  options: {
    chart: Exclude<ChartMode, "none">;
    output?: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  },
): Promise<RenderedChart> {
  const started = Date.now();
  const outputPath = options.output ? resolve(options.output) : defaultViewPath(scan.root, options.chart, options.env);
  mkdirSync(dirname(outputPath), { recursive: true });

  const payload = JSON.stringify({
    tree: scan.tree,
    filesystem,
    engine: scan.engine,
    workers: scan.workers,
    duration_ms: scan.duration_ms,
    chart: options.chart,
    output: outputPath,
    now_ts: Math.floor(Date.now() / 1000),
  });

  const pyBin = process.platform === "win32" ? "python" : "python3";
  const proc = Bun.spawn([pyBin, RENDER_SCRIPT], {
    stdin: new Response(payload),
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      /* ya terminó */
    }
  }, options.timeoutMs ?? 20_000);

  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);

  if (timedOut) throw new Error("render_baobab.py excedió el tiempo límite");
  if (code !== 0 || !existsSync(outputPath)) {
    throw new Error(`render_baobab.py falló (code ${code}): ${stderr.trim() || "sin stderr"}`);
  }

  const buf = readFileSync(outputPath);
  const size = statSync(outputPath).size;
  return {
    chart: options.chart,
    image_path: outputPath,
    bytes: size,
    mimeType: "image/png",
    base64: buf.toString("base64"),
    render_ms: Date.now() - started,
  };
}
