// src/figma/jobs.ts — Cola de jobs asíncronos persistidos para `isymcp-figma`:
// exportación en lote de nodos (PNG/SVG/PDF/JPG) con descarga paralela y recibos SHA-256,
// y precarga de archivos grandes en caché sin bloquear la llamada MCP.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { figmaBaseDir, type FigmaClient } from "./client";

export type FigmaJobKind = "export_batch" | "prefetch_file";
export type FigmaJobState = "queued" | "running" | "done" | "failed";

export interface ExportedAsset {
  node_id: string;
  file_path: string;
  bytes: number;
  sha256: string;
  format: string;
  scale: number;
}

export interface FigmaJobRecord {
  job_id: string;
  kind: FigmaJobKind;
  state: FigmaJobState;
  file_key: string;
  created_at: string;
  updated_at: string;
  completed: number;
  total: number;
  output_dir?: string;
  manifest_path?: string;
  assets?: ExportedAsset[];
  result?: Record<string, unknown>;
  error?: string;
}

export interface ExportBatchParams {
  file_key: string;
  node_ids: string[];
  format: "png" | "jpg" | "svg" | "pdf";
  scale: number;
  output_dir?: string;
  concurrency?: number;
}

function sanitizeFileName(nodeId: string): string {
  return nodeId.replace(/[^A-Za-z0-9._-]+/g, "_");
}

export class FigmaJobManager {
  private readonly jobs = new Map<string, FigmaJobRecord>();
  private readonly promises = new Map<string, Promise<FigmaJobRecord>>();
  private readonly jobsDir: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts?: { jobsDir?: string; fetchImpl?: typeof fetch }) {
    this.jobsDir = opts?.jobsDir ?? join(figmaBaseDir(), "jobs");
    this.fetchImpl = opts?.fetchImpl ?? fetch;
    mkdirSync(this.jobsDir, { recursive: true });
    this.loadExisting();
  }

  private jobPath(id: string): string {
    return join(this.jobsDir, `${id}.json`);
  }

  private persist(job: FigmaJobRecord): void {
    job.updated_at = new Date().toISOString();
    this.jobs.set(job.job_id, job);
    mkdirSync(this.jobsDir, { recursive: true });
    writeFileSync(this.jobPath(job.job_id), JSON.stringify(job, null, 2), "utf8");
  }

  private loadExisting(): void {
    if (!existsSync(this.jobsDir)) return;
    for (const name of readdirSync(this.jobsDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(this.jobsDir, name), "utf8")) as FigmaJobRecord;
        if (parsed.job_id) this.jobs.set(parsed.job_id, parsed);
      } catch {
        // ignore corrupt job file
      }
    }
  }

  getJob(jobId: string): FigmaJobRecord | null {
    return this.jobs.get(jobId) ?? null;
  }

  listJobs(limit = 20): FigmaJobRecord[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }

  async waitForJob(jobId: string, timeoutMs = 10_000): Promise<FigmaJobRecord | null> {
    const p = this.promises.get(jobId);
    if (!p) return this.getJob(jobId);
    if (timeoutMs <= 0) return this.getJob(jobId);
    await Promise.race([p, new Promise((r) => setTimeout(r, timeoutMs))]);
    return this.getJob(jobId);
  }

  startPrefetchFile(client: FigmaClient, fileKey: string, opts?: { depth?: number; force_refresh?: boolean }): FigmaJobRecord {
    const jobId = `fig-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    const now = new Date().toISOString();
    const job: FigmaJobRecord = {
      job_id: jobId,
      kind: "prefetch_file",
      state: "queued",
      file_key: fileKey,
      created_at: now,
      updated_at: now,
      completed: 0,
      total: 1,
    };
    this.persist(job);

    const p = (async () => {
      job.state = "running";
      this.persist(job);
      try {
        const res = await client.getFile(fileKey, { depth: opts?.depth, force_refresh: opts?.force_refresh });
        job.completed = 1;
        job.state = "done";
        job.result = {
          name: res.data.name,
          version: res.data.version,
          last_modified: res.data.lastModified,
          from_cache: res.from_cache,
          pages: res.data.document.children?.length ?? 0,
        };
        this.persist(job);
        return job;
      } catch (err) {
        job.state = "failed";
        job.error = err instanceof Error ? err.message : String(err);
        this.persist(job);
        return job;
      } finally {
        this.promises.delete(jobId);
      }
    })();

    this.promises.set(jobId, p);
    return job;
  }

  startExportBatch(client: FigmaClient, params: ExportBatchParams): FigmaJobRecord {
    const jobId = `fig-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    const now = new Date().toISOString();
    const outputDir = resolve(params.output_dir?.trim() || join(figmaBaseDir(), "exports", jobId));
    const uniqueIds = [...new Set(params.node_ids.filter(Boolean))];
    const concurrency = Math.max(1, Math.min(params.concurrency ?? 4, 8));

    const job: FigmaJobRecord = {
      job_id: jobId,
      kind: "export_batch",
      state: "queued",
      file_key: params.file_key,
      created_at: now,
      updated_at: now,
      completed: 0,
      total: uniqueIds.length,
      output_dir: outputDir,
      assets: [],
    };
    this.persist(job);

    const p = (async () => {
      job.state = "running";
      this.persist(job);
      try {
        mkdirSync(outputDir, { recursive: true });
        // Chunked GET /v1/images (max 40 ids por petición para no exceder URL length)
        const urlMap = new Map<string, string>();
        const chunkSize = 40;
        for (let i = 0; i < uniqueIds.length; i += chunkSize) {
          const chunk = uniqueIds.slice(i, i + chunkSize);
          const res = await client.getImages(params.file_key, chunk, {
            format: params.format,
            scale: params.scale,
          });
          if (res.data.err) throw new Error(`Figma images error: ${res.data.err}`);
          for (const [id, url] of Object.entries(res.data.images ?? {})) {
            if (url) urlMap.set(id, url);
          }
        }

        const assets: ExportedAsset[] = [];
        const errors: Array<{ node_id: string; error: string }> = [];
        const queue = [...uniqueIds];

        const worker = async () => {
          while (queue.length > 0) {
            const nodeId = queue.shift()!;
            const downloadUrl = urlMap.get(nodeId);
            if (!downloadUrl) {
              errors.push({ node_id: nodeId, error: "Figma no devolvió URL de imagen para este nodo." });
              job.completed += 1;
              this.persist(job);
              continue;
            }
            try {
              const r = await this.fetchImpl(downloadUrl);
              if (!r.ok) throw new Error(`HTTP ${r.status} al descargar asset`);
              const buf = Buffer.from(await r.arrayBuffer());
              const sha256 = createHash("sha256").update(buf).digest("hex");
              const filePath = join(outputDir, `${sanitizeFileName(nodeId)}.${params.format}`);
              writeFileSync(filePath, buf);
              assets.push({
                node_id: nodeId,
                file_path: filePath,
                bytes: buf.length,
                sha256,
                format: params.format,
                scale: params.scale,
              });
            } catch (e) {
              errors.push({ node_id: nodeId, error: e instanceof Error ? e.message : String(e) });
            } finally {
              job.completed += 1;
              job.assets = assets;
              this.persist(job);
            }
          }
        };

        await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, uniqueIds.length)) }, () => worker()));

        const manifestPath = join(outputDir, "manifest.json");
        writeFileSync(
          manifestPath,
          JSON.stringify(
            {
              job_id: jobId,
              file_key: params.file_key,
              format: params.format,
              scale: params.scale,
              generated_at: new Date().toISOString(),
              assets,
              errors,
            },
            null,
            2,
          ),
          "utf8",
        );

        job.manifest_path = manifestPath;
        job.assets = assets;
        job.result = { exported: assets.length, failed: errors.length, errors };
        job.state = errors.length > 0 && assets.length === 0 ? "failed" : "done";
        if (job.state === "failed") job.error = errors[0]?.error ?? "No se pudo exportar ningún nodo.";
        this.persist(job);
        return job;
      } catch (err) {
        job.state = "failed";
        job.error = err instanceof Error ? err.message : String(err);
        this.persist(job);
        return job;
      } finally {
        this.promises.delete(jobId);
      }
    })();

    this.promises.set(jobId, p);
    return job;
  }
}
