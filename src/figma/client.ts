// src/figma/client.ts — Cliente REST asíncrono de Figma con caché en disco,
// deduplicación de peticiones en vuelo y guardián de rate-limit (429/Retry-After).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const FIGMA_API_BASE = "https://api.figma.com/v1";

export interface FigmaCacheEntry<T = unknown> {
  key: string;
  fetched_at: number;
  version?: string;
  last_modified?: string;
  data: T;
}

export interface FigmaRateState {
  last_status?: number;
  retry_after_until?: number;
  requests_total: number;
  cache_hits: number;
  dedup_hits: number;
  rate_limit_hits: number;
}

export interface FetchOptions {
  ttl_ms?: number;
  force_refresh?: boolean;
  cache_key?: string;
}

export interface FetchResult<T = unknown> {
  data: T;
  from_cache: boolean;
  fetched_at: number;
}

export function figmaBaseDir(): string {
  const custom = process.env.ISYMCP_FIGMA_HOME?.trim();
  if (custom) return custom;
  const bridge = process.env.CODEX_WEB_HTTP_HOME?.trim() || join(homedir(), ".codex-web-http");
  return join(bridge, "figma");
}

export function figmaCacheDir(): string {
  const dir = join(figmaBaseDir(), "cache");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function figmaTokenFilePath(): string {
  return join(figmaBaseDir(), "token");
}

export function resolveFigmaToken(): { token: string | null; source: string } {
  const envKey = process.env.FIGMA_API_KEY?.trim();
  if (envKey) return { token: envKey, source: "env:FIGMA_API_KEY" };
  const envAccess = process.env.FIGMA_ACCESS_TOKEN?.trim();
  if (envAccess) return { token: envAccess, source: "env:FIGMA_ACCESS_TOKEN" };
  const tokenPath = figmaTokenFilePath();
  if (existsSync(tokenPath)) {
    const raw = readFileSync(tokenPath, "utf8").trim();
    if (raw) return { token: raw, source: `file:${tokenPath}` };
  }
  return { token: null, source: "none" };
}

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

export class FigmaClient {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly rate: FigmaRateState = {
    requests_total: 0,
    cache_hits: 0,
    dedup_hits: 0,
    rate_limit_hits: 0,
  };
  private readonly fetchImpl: typeof fetch;
  private readonly cacheDir: string;

  constructor(opts?: { fetchImpl?: typeof fetch; cacheDir?: string }) {
    this.fetchImpl = opts?.fetchImpl ?? fetch;
    this.cacheDir = opts?.cacheDir ?? figmaCacheDir();
    mkdirSync(this.cacheDir, { recursive: true });
  }

  getRateState(): FigmaRateState {
    return { ...this.rate };
  }

  getCacheStats(): { dir: string; entries: number; bytes: number } {
    if (!existsSync(this.cacheDir)) return { dir: this.cacheDir, entries: 0, bytes: 0 };
    let entries = 0;
    let bytes = 0;
    for (const name of readdirSync(this.cacheDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const st = statSync(join(this.cacheDir, name));
        if (st.isFile()) {
          entries += 1;
          bytes += st.size;
        }
      } catch {
        // ignore transient file races
      }
    }
    return { dir: this.cacheDir, entries, bytes };
  }

  private cacheFilePath(cacheKey: string): string {
    return join(this.cacheDir, `${hashKey(cacheKey)}.json`);
  }

  readCache<T>(cacheKey: string, ttlMs: number): FigmaCacheEntry<T> | null {
    const p = this.cacheFilePath(cacheKey);
    if (!existsSync(p)) return null;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as FigmaCacheEntry<T>;
      if (ttlMs > 0 && Date.now() - parsed.fetched_at > ttlMs) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private writeCache<T>(cacheKey: string, data: T): FigmaCacheEntry<T> {
    const obj = data as Record<string, unknown> | null;
    const entry: FigmaCacheEntry<T> = {
      key: cacheKey,
      fetched_at: Date.now(),
      version: typeof obj?.version === "string" ? obj.version : undefined,
      last_modified: typeof obj?.lastModified === "string" ? obj.lastModified : undefined,
      data,
    };
    mkdirSync(this.cacheDir, { recursive: true });
    writeFileSync(this.cacheFilePath(cacheKey), JSON.stringify(entry), "utf8");
    return entry;
  }

  private requireToken(): string {
    const { token } = resolveFigmaToken();
    if (!token) {
      throw new Error(
        `Falta token de Figma. Configura FIGMA_API_KEY en el entorno o guarda tu Personal Access Token en ${figmaTokenFilePath()} (chmod 600).`,
      );
    }
    return token;
  }

  async requestJson<T = unknown>(
    path: string,
    init?: { method?: string; body?: unknown },
    opts?: FetchOptions,
  ): Promise<FetchResult<T>> {
    const method = (init?.method ?? "GET").toUpperCase();
    const ttlMs = opts?.ttl_ms ?? 5 * 60_000;
    const cacheKey = opts?.cache_key ?? `${method}:${path}`;

    if (method === "GET" && !opts?.force_refresh && ttlMs > 0) {
      const cached = this.readCache<T>(cacheKey, ttlMs);
      if (cached) {
        this.rate.cache_hits += 1;
        return { data: cached.data, from_cache: true, fetched_at: cached.fetched_at };
      }
    }

    if (method === "GET" && this.inFlight.has(cacheKey)) {
      this.rate.dedup_hits += 1;
      const data = (await this.inFlight.get(cacheKey)) as T;
      return { data, from_cache: false, fetched_at: Date.now() };
    }

    const token = this.requireToken();
    const run = async (): Promise<T> => {
      const maxAttempts = 3;
      let lastErr: Error | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (this.rate.retry_after_until && Date.now() < this.rate.retry_after_until) {
          const waitMs = Math.min(this.rate.retry_after_until - Date.now(), 15_000);
          if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        }
        this.rate.requests_total += 1;
        const headers: Record<string, string> = {
          "X-Figma-Token": token,
          Accept: "application/json",
        };
        if (init?.body !== undefined) headers["Content-Type"] = "application/json";

        const res = await this.fetchImpl(`${FIGMA_API_BASE}${path}`, {
          method,
          headers,
          body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
        });
        this.rate.last_status = res.status;

        if (res.status === 429) {
          this.rate.rate_limit_hits += 1;
          const retryHeader = res.headers.get("retry-after");
          const retrySec = retryHeader ? Number(retryHeader) : NaN;
          const waitMs = Number.isFinite(retrySec)
            ? Math.min(Math.max(retrySec * 1000, 1000), 15_000)
            : Math.min(1000 * 2 ** attempt, 10_000);
          this.rate.retry_after_until = Date.now() + waitMs;
          lastErr = new Error(`Figma API rate limit (429). Reintento sugerido en ${Math.ceil(waitMs / 1000)}s.`);
          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          throw lastErr;
        }

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`Figma API HTTP ${res.status} en ${path}: ${text.slice(0, 300)}`);
        }

        const json = (await res.json()) as T;
        if (method === "GET" && ttlMs > 0) {
          this.writeCache(cacheKey, json);
        }
        return json;
      }
      throw lastErr ?? new Error(`Error consultando Figma API en ${path}`);
    };

    const promise = run();
    if (method === "GET") {
      this.inFlight.set(cacheKey, promise);
    }
    try {
      const data = await promise;
      return { data, from_cache: false, fetched_at: Date.now() };
    } finally {
      if (method === "GET") this.inFlight.delete(cacheKey);
    }
  }

  async getFile(fileKey: string, opts?: { depth?: number; ttl_ms?: number; force_refresh?: boolean }) {
    const qs = opts?.depth !== undefined ? `?depth=${encodeURIComponent(String(opts.depth))}` : "";
    return this.requestJson<FigmaFileResponse>(`/files/${encodeURIComponent(fileKey)}${qs}`, undefined, {
      ttl_ms: opts?.ttl_ms ?? 10 * 60_000,
      force_refresh: opts?.force_refresh,
      cache_key: `file:${fileKey}:depth=${opts?.depth ?? "full"}`,
    });
  }

  async getFileNodes(fileKey: string, nodeIds: string[], opts?: { depth?: number; ttl_ms?: number; force_refresh?: boolean }) {
    const ids = nodeIds.join(",");
    const params = new URLSearchParams({ ids });
    if (opts?.depth !== undefined) params.set("depth", String(opts.depth));
    return this.requestJson<FigmaNodesResponse>(
      `/files/${encodeURIComponent(fileKey)}/nodes?${params.toString()}`,
      undefined,
      {
        ttl_ms: opts?.ttl_ms ?? 10 * 60_000,
        force_refresh: opts?.force_refresh,
        cache_key: `nodes:${fileKey}:${ids}:depth=${opts?.depth ?? "full"}`,
      },
    );
  }

  async getImages(
    fileKey: string,
    nodeIds: string[],
    opts?: { format?: "png" | "jpg" | "svg" | "pdf"; scale?: number; svg_include_id?: boolean },
  ) {
    const params = new URLSearchParams({
      ids: nodeIds.join(","),
      format: opts?.format ?? "png",
      scale: String(opts?.scale ?? 2),
    });
    if (opts?.svg_include_id) params.set("svg_include_id", "true");
    return this.requestJson<FigmaImagesResponse>(
      `/images/${encodeURIComponent(fileKey)}?${params.toString()}`,
      undefined,
      { ttl_ms: 0, force_refresh: true },
    );
  }

  async getComments(fileKey: string, opts?: { force_refresh?: boolean }) {
    return this.requestJson<{ comments: FigmaComment[] }>(
      `/files/${encodeURIComponent(fileKey)}/comments`,
      undefined,
      { ttl_ms: 60_000, force_refresh: opts?.force_refresh, cache_key: `comments:${fileKey}` },
    );
  }

  async postComment(fileKey: string, message: string, nodeId?: string) {
    const body: Record<string, unknown> = { message };
    if (nodeId) {
      body.client_meta = { node_id: nodeId, node_offset: { x: 0, y: 0 } };
    }
    return this.requestJson<FigmaComment>(
      `/files/${encodeURIComponent(fileKey)}/comments`,
      { method: "POST", body },
      { ttl_ms: 0 },
    );
  }
}

export interface FigmaColor {
  r: number;
  g: number;
  b: number;
  a?: number;
}

export interface FigmaPaint {
  type: string;
  visible?: boolean;
  opacity?: number;
  color?: FigmaColor;
}

export interface FigmaEffect {
  type: string;
  visible?: boolean;
  radius?: number;
  color?: FigmaColor;
  offset?: { x: number; y: number };
  spread?: number;
}

export interface FigmaTypeStyle {
  fontFamily?: string;
  fontPostScriptName?: string;
  fontWeight?: number;
  fontSize?: number;
  lineHeightPx?: number;
  letterSpacing?: number;
  textAlignHorizontal?: string;
}

export interface FigmaNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  characters?: string;
  componentId?: string;
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number };
  layoutMode?: string;
  primaryAxisAlignItems?: string;
  counterAxisAlignItems?: string;
  primaryAxisSizingMode?: string;
  counterAxisSizingMode?: string;
  itemSpacing?: number;
  paddingLeft?: number;
  paddingRight?: number;
  paddingTop?: number;
  paddingBottom?: number;
  cornerRadius?: number;
  rectangleCornerRadii?: number[];
  fills?: FigmaPaint[];
  strokes?: FigmaPaint[];
  strokeWeight?: number;
  effects?: FigmaEffect[];
  style?: FigmaTypeStyle;
  opacity?: number;
  children?: FigmaNode[];
}

export interface FigmaFileResponse {
  name: string;
  lastModified: string;
  version: string;
  thumbnailUrl?: string;
  document: FigmaNode;
  components?: Record<string, { key: string; name: string; description?: string }>;
  styles?: Record<string, { key: string; name: string; styleType: string; description?: string }>;
}

export interface FigmaNodesResponse {
  name: string;
  lastModified: string;
  version: string;
  nodes: Record<string, { document: FigmaNode; components?: Record<string, unknown>; styles?: Record<string, unknown> } | null>;
}

export interface FigmaImagesResponse {
  err: string | null;
  images: Record<string, string | null>;
}

export interface FigmaComment {
  id: string;
  message: string;
  created_at: string;
  resolved_at?: string | null;
  parent_id?: string;
  user?: { handle?: string; id?: string };
  client_meta?: { node_id?: string; node_offset?: { x: number; y: number } };
}
