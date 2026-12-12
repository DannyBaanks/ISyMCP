// src/memory/service.ts — Puente ISyMem × ISyMCP con doble espacio (shared + agent:<id>).
//
// Envuelve el CLI real de ISyMem (`agent_memory.py`) usando argv tipado (cero shell),
// entorno limpio (`scrubbedEnv`), política revocable por llamada (`memory-policy.json`)
// y auditoría append-only (`audit/memory.jsonl`).
//
// Espacios:
//  - shared: banco compartido por proyecto (docs/agent/memory vía ISYMEM_PROJECT_ROOT / config.json).
//  - agent:  banco personal aislado por agente (~/.local/share/isymem/agents/<agent>/bank) con su
//            propio STATE_DIR; al pasar ISYMEM_DIR, agent_memory.py NO toca configs globales de TUIs.
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { scrubbedEnv } from "../permissions";
import { markTainted } from "../taint";
import {
  appendMemoryAudit,
  checkMemoryAccess,
  evaluateNoteAccess,
  EVIDENCE_LEVELS,
  MEMORY_TRUST_NOTICE,
  normalizeAgentId,
  normalizeAnchorId,
  normalizeProject,
  normalizeSlug,
  normalizeUserId,
  parseNoteAccessPolicy,
  readMemoryAudit,
  readMemoryPolicy,
  realUserHome,
  sensitivityRank,
  type EvidenceLevel,
  type MemoryPolicy,
  type MemorySpace,
  type MemorySpaceQuery,
  type PersonalAccessContext,
  type SensitivityLevel,
} from "./policy";
import {
  classifyDestination,
  destinationMismatch,
  destinationWarnings,
  parseIndexed,
  type DestinationReceipt,
} from "./destination";

export interface IsymemRunResult {
  ok: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
  bank_dir?: string;
}

export interface MemoryServiceOptions {
  env?: Record<string, string | undefined>;
  /** Identidad fijada por el transporte/servidor (evita suplantación vía argumento del modelo). */
  pinnedAgent?: string;
  /** Usuario fijado por el transporte/servidor para aislamiento de personal:<user_id>. */
  pinnedUser?: string;
  /** Origen del transporte: 'remote' exige identidad autenticada (fail-closed). */
  transport?: "local" | "remote";
}

const memoryOptsStorage = new AsyncLocalStorage<MemoryServiceOptions>();

/** Ejecuta un bloque (p. ej. el Universal Gateway) bajo la misma autoridad de memoria que las tools directas. */
export function runWithMemoryServiceOptions<T>(opts: MemoryServiceOptions, fn: () => T): T {
  return memoryOptsStorage.run(opts, fn);
}

export function currentMemoryServiceOptions(): MemoryServiceOptions | undefined {
  return memoryOptsStorage.getStore();
}

function mergeOpts(opts?: MemoryServiceOptions): MemoryServiceOptions | undefined {
  const ambient = memoryOptsStorage.getStore();
  if (!ambient) return opts;
  if (!opts) return ambient;
  return {
    env: opts.env ?? ambient.env,
    pinnedAgent: opts.pinnedAgent ?? ambient.pinnedAgent,
    pinnedUser: opts.pinnedUser ?? ambient.pinnedUser,
    transport: opts.transport ?? ambient.transport,
  };
}

const VALID_MEMORY_TYPES = new Set(["project", "feedback", "user", "reference"]);
const VALID_ANCHOR_KINDS = new Set(["fail", "todo", "rule", "state", "idea"]);
const VALID_CONTEXT_KINDS = new Set(["open", "all", "done", "fail", "fails", "todo", "todos", "rules", "rule", "state", "ideas", "idea"]);

function envOf(opts?: MemoryServiceOptions): Record<string, string | undefined> {
  return opts?.env ?? process.env;
}

/** Resuelve la ruta al script/binario ejecutable de `isymem` (`agent_memory.py`). */
export function resolveIsymemBin(env: Record<string, string | undefined> = process.env): string {
  if (env.ISYMEM_BIN?.trim()) {
    const explicit = env.ISYMEM_BIN.trim();
    if (existsSync(explicit)) return explicit;
    throw new Error(`ISYMEM_BIN apunta a un archivo inexistente: ${explicit}`);
  }
  const candidates: string[] = [];
  if (env.HOME) candidates.push(join(env.HOME, ".local", "bin", "isymem"));
  const osHome = realUserHome(env);
  candidates.push(join(osHome, ".local", "bin", "isymem"));
  candidates.push(join(osHome, "Development", "ISyCo Git", "ISyMem", "agent_memory.py"));
  candidates.push(join(osHome, "Development", "ISyCo", "tools", "agent_memory.py"));
  const fromPath = Bun.which("isymem", { PATH: env.PATH ?? "" });
  if (fromPath) candidates.push(fromPath);

  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  throw new Error(
    "No se encontró el binario de ISyMem (`isymem` / `agent_memory.py`). " +
      "Configura ISYMEM_BIN o instala ISyMem en ~/.local/bin/isymem.",
  );
}

function readIsymemConfigProjectRoot(configDir: string): string | null {
  const cfgPath = join(configDir, "config.json");
  if (!existsSync(cfgPath)) return null;
  try {
    const data = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    if (typeof data.project_root === "string" && data.project_root.trim()) {
      return data.project_root.trim();
    }
  } catch {
    /* ignorar config corrupta */
  }
  return null;
}

/** Resuelve las variables de entorno del banco compartido sin tocar nada en disco. */
export function resolveSharedBankEnv(
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): { env: Record<string, string>; label: string; configDir?: string } {
  const out: Record<string, string> = {};
  if (env.ISYMEM_DIR?.trim()) {
    out.ISYMEM_DIR = resolve(env.ISYMEM_DIR.trim());
    if (env.ISYMEM_STATE_DIR?.trim()) out.ISYMEM_STATE_DIR = resolve(env.ISYMEM_STATE_DIR.trim());
    return { env: out, label: out.ISYMEM_DIR };
  }

  const osHome = realUserHome(env);
  const envCfgDir = env.ISYMEM_CONFIG_DIR?.trim() || (env.HOME ? join(env.HOME, ".config", "isyco-memory") : "");
  const osCfgDir = join(osHome, ".config", "isyco-memory");

  let projectRoot =
    env.ISYMEM_PROJECT_ROOT?.trim() ||
    policy.shared_project_root?.trim() ||
    (envCfgDir ? readIsymemConfigProjectRoot(envCfgDir) : null) ||
    readIsymemConfigProjectRoot(osCfgDir);

  if (!projectRoot) {
    const fallback = join(osHome, "Development", "ISyCo");
    if (existsSync(join(fallback, "docs", "agent", "memory"))) {
      projectRoot = fallback;
    }
  }

  if (projectRoot) {
    out.ISYMEM_PROJECT_ROOT = resolve(projectRoot);
  }
  if (env.ISYMEM_STATE_DIR?.trim()) {
    out.ISYMEM_STATE_DIR = resolve(env.ISYMEM_STATE_DIR.trim());
  }
  const chosenCfg = existsSync(join(envCfgDir, "config.json"))
    ? envCfgDir
    : existsSync(join(osCfgDir, "config.json"))
      ? osCfgDir
      : undefined;
  if (chosenCfg) out.ISYMEM_CONFIG_DIR = chosenCfg;

  return { env: out, label: projectRoot ? join(projectRoot, "docs/agent/memory") : "(isymem default)", configDir: chosenCfg };
}

/** Directorio base donde viven los bancos personales por agente. */
export function resolveAgentsBaseDir(
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): string {
  if (env.ISYMEM_AGENTS_DIR?.trim()) return resolve(env.ISYMEM_AGENTS_DIR.trim());
  if (policy.agents_dir?.trim()) return resolve(policy.agents_dir.trim());
  const xdgData = env.XDG_DATA_HOME?.trim() || join(realUserHome(env), ".local", "share");
  return join(xdgData, "isymem", "agents");
}

export function resolveAgentBankPaths(
  agent: string,
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): { rootDir: string; bankDir: string; stateDir: string } {
  const safeAgent = normalizeAgentId(agent, policy.default_agent);
  const base = resolveAgentsBaseDir(env, policy);
  const rootDir = join(base, safeAgent);
  return {
    rootDir,
    bankDir: join(rootDir, "bank"),
    stateDir: join(rootDir, "state"),
  };
}

export function listKnownAgentSpaces(
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): Array<{ agent: string; notes: number; initialized: boolean }> {
  const base = resolveAgentsBaseDir(env, policy);
  if (!existsSync(base)) return [];
  const out: Array<{ agent: string; notes: number; initialized: boolean }> = [];
  for (const name of readdirSync(base).sort()) {
    try {
      const safe = normalizeAgentId(name);
      const bankDir = join(base, safe, "bank");
      if (!existsSync(bankDir)) continue;
      const notes = readdirSync(bankDir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md").length;
      out.push({ agent: safe, notes, initialized: true });
    } catch {
      /* ignorar entradas con nombres no válidos */
    }
  }
  return out;
}

/** Directorio base donde viven los bancos de contexto personal por usuario (`personal:<user_id>`). */
export function resolvePersonalBaseDir(
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): string {
  if (env.ISYMEM_PERSONAL_DIR?.trim()) return resolve(env.ISYMEM_PERSONAL_DIR.trim());
  if (policy.personal_dir?.trim()) return resolve(policy.personal_dir.trim());
  const xdgData = env.XDG_DATA_HOME?.trim() || join(realUserHome(env), ".local", "share");
  return join(xdgData, "isymem", "personal");
}

export function resolvePersonalBankPaths(
  user: string,
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): { rootDir: string; bankDir: string; stateDir: string; importsDir: string; exportsDir: string } {
  const safeUser = normalizeUserId(user, policy.default_user);
  const base = resolvePersonalBaseDir(env, policy);
  const rootDir = join(base, safeUser);
  return {
    rootDir,
    bankDir: join(rootDir, "bank"),
    stateDir: join(rootDir, "state"),
    importsDir: join(rootDir, "imports"),
    exportsDir: join(rootDir, "exports"),
  };
}

export function listKnownPersonalSpaces(
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): Array<{ user: string; notes: number; initialized: boolean }> {
  const base = resolvePersonalBaseDir(env, policy);
  if (!existsSync(base)) return [];
  const out: Array<{ user: string; notes: number; initialized: boolean }> = [];
  for (const name of readdirSync(base).sort()) {
    try {
      const safe = normalizeUserId(name);
      const bankDir = join(base, safe, "bank");
      if (!existsSync(bankDir)) continue;
      const notes = readdirSync(bankDir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md" && !f.startsWith("hub-")).length;
      out.push({ user: safe, notes, initialized: true });
    } catch {
      /* ignorar entradas con nombres no válidos */
    }
  }
  return out;
}

function runIsymem(
  argv: string[],
  target: { space: MemorySpace; agent: string; user?: string; author?: string; createIfMissing?: boolean; stdin?: string },
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): IsymemRunResult {
  let bin: string;
  try {
    bin = resolveIsymemBin(env);
  } catch (err) {
    return {
      ok: false,
      exit_code: -1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
  const baseEnv = scrubbedEnv(env, [
    "ISYMEM_BIN",
    "ISYMEM_DIR",
    "ISYMEM_PROJECT_ROOT",
    "ISYMEM_STATE_DIR",
    "ISYMEM_CONFIG_DIR",
    "ISYMEM_AGENTS_DIR",
    "ISYMEM_PERSONAL_DIR",
    "ISYMEM_USER",
    "PYTHONUTF8",
  ]);
  // Limpiar overrides heredados para que cada espacio resuelva determinísticamente.
  delete baseEnv.ISYMEM_DIR;
  delete baseEnv.ISYMEM_PROJECT_ROOT;
  delete baseEnv.ISYMEM_STATE_DIR;
  delete baseEnv.ISYMEM_SYNC_TARGETS;

  let bankLabel: string | undefined;
  if (target.space === "agent") {
    const paths = resolveAgentBankPaths(target.agent, env, policy);
    if (!existsSync(paths.bankDir)) {
      if (!target.createIfMissing) {
        return { ok: true, exit_code: 0, stdout: "", stderr: "", bank_dir: paths.bankDir };
      }
      mkdirSync(paths.bankDir, { recursive: true, mode: 0o700 });
      mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    }
    baseEnv.ISYMEM_DIR = paths.bankDir;
    baseEnv.ISYMEM_STATE_DIR = paths.stateDir;
    bankLabel = paths.bankDir;
  } else if (target.space === "personal") {
    const personalBase = resolvePersonalBaseDir(env, policy);
    const paths = resolvePersonalBankPaths(target.user ?? policy.default_user, env, policy);
    if (!existsSync(paths.bankDir) && argv[0] !== "personal") {
      if (!target.createIfMissing) {
        return { ok: true, exit_code: 0, stdout: "", stderr: "", bank_dir: paths.bankDir };
      }
      mkdirSync(paths.bankDir, { recursive: true, mode: 0o700 });
      mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
      mkdirSync(paths.importsDir, { recursive: true, mode: 0o700 });
      mkdirSync(paths.exportsDir, { recursive: true, mode: 0o700 });
    }
    baseEnv.ISYMEM_PERSONAL_DIR = personalBase;
    baseEnv.ISYMEM_DIR = paths.bankDir;
    baseEnv.ISYMEM_STATE_DIR = paths.stateDir;
    baseEnv.ISYMEM_USER = normalizeUserId(target.user, policy.default_user);
    bankLabel = paths.bankDir;
  } else {
    const shared = resolveSharedBankEnv(env, policy);
    Object.assign(baseEnv, shared.env);
    bankLabel = shared.label;
  }

  baseEnv.ISYMEM_AUTHOR = target.author ? normalizeAgentId(target.author, target.agent) : target.agent;
  baseEnv.PYTHONUTF8 = "1";

  const python = env.ISYMEM_PYTHON?.trim() || (process.platform === "win32" ? "python" : "python3");
  const proc = spawnSync(python, [bin, ...argv], {
    env: baseEnv,
    input: target.stdin,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });

  if (proc.error) {
    return {
      ok: false,
      exit_code: -1,
      stdout: "",
      stderr: proc.error.message,
      bank_dir: bankLabel,
    };
  }
  const code = proc.status ?? 1;
  return {
    ok: code === 0,
    exit_code: code,
    stdout: (proc.stdout ?? "").trimEnd(),
    stderr: (proc.stderr ?? "").trimEnd(),
    bank_dir: bankLabel,
  };
}

function parseProjectsOutput(stdout: string): Array<{ project: string; memories: number; todo: number; fail: number; summary: string }> {
  const rows: Array<{ project: string; memories: number; todo: number; fail: number; summary: string }> = [];
  for (const line of stdout.split("\n")) {
    const m = line.match(/^\s{2}([a-z0-9_.-]+)\s+(\d+)\s+mem\s+todo\s+(\d+)\s+fail\s+(\d+)\s*(.*)$/i);
    if (!m) continue;
    rows.push({
      project: m[1]!.toLowerCase(),
      memories: Number(m[2]),
      todo: Number(m[3]),
      fail: Number(m[4]),
      summary: (m[5] ?? "").trim(),
    });
  }
  return rows;
}

function parseShowMetadata(stdout: string): Record<string, string> {
  const meta: Record<string, string> = {};
  const header = stdout.match(/^#\s*type=(\S+)\s+age=(\S+)\s+author=(\S+)/m);
  if (header) {
    meta.type = header[1]!;
    meta.age = header[2]!;
    meta.author = header[3]!;
  }
  const fmMatch = stdout.match(/^---\n([\s\S]*?)\n---/m);
  if (fmMatch) {
    for (const line of fmMatch[1]!.split("\n")) {
      const kv = line.match(/^\s*(name|description|type|project|category|author|source_assistant|claim_kind|evidence|status|sensitivity|occurred_at|imported_at|modified|isypc_id|provenance_count):\s*(.+?)\s*$/);
      if (kv) {
        meta[kv[1]!] = kv[2]!.replace(/^["']|["']$/g, "");
      }
    }
  }
  // Extraer última línea de procedencia/evidencia (si existe)
  const evMatches = [...stdout.matchAll(/\*\*Evidence:\*\*\s*([a-z]+)/gi)];
  if (evMatches.length > 0) meta.evidence = evMatches[evMatches.length - 1]![1]!.toLowerCase();
  const srcMatches = [...stdout.matchAll(/\*\*Source:\*\*\s*([^·\n]+)/gi)];
  if (srcMatches.length > 0) meta.source = srcMatches[srcMatches.length - 1]![1]!.trim();
  const revMatches = [...stdout.matchAll(/\*\*Revision:\*\*\s*([^·\n]+)/gi)];
  if (revMatches.length > 0) meta.revision = revMatches[revMatches.length - 1]![1]!.trim();
  const verMatches = [...stdout.matchAll(/\*\*Verified by:\*\*\s*([^·\n]+)/gi)];
  if (verMatches.length > 0) meta.verified_by = verMatches[verMatches.length - 1]![1]!.trim();
  return meta;
}

/** true solo si la salida de `isymem show` corresponde al archivo `<slug>.md` exacto (no a un prefijo). */
export function showsExactSlug(showStdout: string, slug: string): boolean {
  const m = showStdout.match(/^# File:\s*(.+?)\s*$/m);
  if (!m) return false;
  return basename(m[1]!) === `${slug}.md`;
}

function slugifyTitle(title: string): string {
  const slug = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!slug) throw new Error("No se pudo derivar un slug válido desde el título; proporciona `slug` explícito.");
  return normalizeSlug(slug);
}

function normalizeEvidence(raw: string | undefined): EvidenceLevel | undefined {
  if (!raw?.trim()) return undefined;
  const v = raw.trim().toLowerCase() as EvidenceLevel;
  if (!(EVIDENCE_LEVELS as readonly string[]).includes(v)) {
    throw new Error(`evidence inválido '${raw}': usa ${EVIDENCE_LEVELS.join(" | ")}`);
  }
  return v;
}

function buildProvenanceLine(fields: {
  evidence?: EvidenceLevel;
  author?: string;
  source?: string;
  revision?: string;
  verifiedBy?: string;
}): string {
  const parts: string[] = [];
  if (fields.evidence) parts.push(`**Evidence:** ${fields.evidence}`);
  if (fields.author) parts.push(`**Author:** ${fields.author}`);
  if (fields.source) parts.push(`**Source:** ${fields.source.replace(/\s+/g, " ").trim()}`);
  if (fields.revision) parts.push(`**Revision:** ${fields.revision.replace(/\s+/g, " ").trim()}`);
  if (fields.verifiedBy) parts.push(`**Verified by:** ${fields.verifiedBy.replace(/\s+/g, " ").trim()}`);
  return parts.join(" · ");
}

function resolvePinnedAgent(
  opts: MemoryServiceOptions | undefined,
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): string | undefined {
  if (opts?.pinnedAgent?.trim()) {
    const raw = opts.pinnedAgent.trim().toLowerCase();
    return raw === "none" ? undefined : normalizeAgentId(raw, policy.default_agent);
  }
  const envPin = env.ISYMCP_MEMORY_PINNED_AGENT?.trim();
  if (envPin) {
    return envPin.toLowerCase() === "none" ? undefined : normalizeAgentId(envPin, policy.default_agent);
  }
  return policy.pinned_agent;
}

function validateEvidenceBacking(
  evidence: EvidenceLevel | undefined,
  source: string | undefined,
  revision: string | undefined,
): string | null {
  if ((evidence === "verified" || evidence === "demonstrated") && !source?.trim() && !revision?.trim()) {
    return (
      `evidence='${evidence}' requiere al menos 'source' o 'revision' con referencia verificable ` +
      "(commit, log, test o artefacto). Usa 'hypothesis' u 'observed' si aún no tiene evidencia primaria."
    );
  }
  return null;
}

function resolvePinnedUser(
  opts: MemoryServiceOptions | undefined,
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): string | undefined {
  if (opts?.pinnedUser?.trim()) {
    const raw = opts.pinnedUser.trim().toLowerCase();
    return raw === "none" ? undefined : normalizeUserId(raw, policy.default_user);
  }
  const envPin = env.ISYMCP_MEMORY_PINNED_USER?.trim();
  if (envPin) {
    return envPin.toLowerCase() === "none" ? undefined : normalizeUserId(envPin, policy.default_user);
  }
  return policy.pinned_user;
}

function resolveSpacesForQuery(space: MemorySpaceQuery | undefined): MemorySpace[] {
  if (space === "shared") return ["shared"];
  if (space === "agent") return ["agent"];
  if (space === "personal") return ["personal"];
  return ["shared", "agent", "personal"];
}

function spaceKey(space: MemorySpace, agent: string, user: string): string {
  if (space === "shared") return "shared";
  if (space === "agent") return `agent:${agent}`;
  return `personal:${user}`;
}

function isPersonalNoteAllowed(
  metadata: Record<string, string>,
  policy: MemoryPolicy,
  actor = "",
  rawMarkdown = "",
): boolean {
  const noteAcl = rawMarkdown ? parseNoteAccessPolicy(rawMarkdown) : { allow_agents: [], deny_agents: [] };
  return evaluateNoteAccess(metadata, noteAcl, actor || policy.default_agent, policy).ok;
}

function parseJsonSafe(stdout: string): Record<string, unknown> | null {
  if (!stdout?.trim()) return null;
  try {
    const data = JSON.parse(stdout);
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function assertReadAccess(
  spaces: MemorySpace[],
  agent: string,
  tool: string,
  auditExtra: Record<string, unknown>,
  env: Record<string, string | undefined>,
  pinnedAgent?: string,
  personalCtx?: PersonalAccessContext,
): { allowed: MemorySpace[]; deniedError?: string } {
  const allowed: MemorySpace[] = [];
  const deniedMessages: string[] = [];
  for (const s of spaces) {
    const decision = checkMemoryAccess(
      "read",
      s,
      agent,
      env,
      pinnedAgent,
      s === "personal" ? personalCtx : { transport: personalCtx?.transport, authenticatedActor: personalCtx?.authenticatedActor },
    );
    if (decision.ok) {
      allowed.push(s);
    } else {
      deniedMessages.push(decision.message ?? "DENIED");
      appendMemoryAudit({ tool, op: "read", decision: "deny", agent, space: s, reason: decision.reason, ...auditExtra }, env);
    }
  }
  if (allowed.length === 0) {
    return { allowed: [], deniedError: deniedMessages[0] ?? "DENIED" };
  }
  return { allowed };
}

// ─── 1. memory_projects ──────────────────────────────────────────────────────

export function memoryProjects(
  input: { space?: MemorySpaceQuery; agent?: string; user?: string } = {},
  rawOpts?: MemoryServiceOptions,
): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const actor = pinned ?? agent;
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);
  const requested = resolveSpacesForQuery(input.space ?? "all");
  const access = assertReadAccess(requested, agent, "memory_projects", { user }, env, pinned, {
    user,
    pinnedUser,
    transport: opts?.transport,
    authenticatedActor: Boolean(pinned),
  });
  if (access.deniedError) {
    return { ok: false, error: access.deniedError };
  }

  const spacesOut: Record<string, unknown> = {};
  let totalProjects = 0;
  let visiblePersonalCount = 0;

  for (const space of access.allowed) {
    const key = spaceKey(space, agent, user);
    if (space === "agent") {
      const paths = resolveAgentBankPaths(agent, env, policy);
      if (!existsSync(paths.bankDir)) {
        spacesOut[key] = { space: "agent", agent, initialized: false, projects: [], raw: "" };
        continue;
      }
      const r = runIsymem(["projects"], { space, agent, user }, env, policy);
      if (!r.ok) {
        spacesOut[key] = { space, agent, ok: false, error: r.stderr || r.stdout };
        continue;
      }
      const projects = parseProjectsOutput(r.stdout);
      totalProjects += projects.length;
      spacesOut[key] = { space, agent, projects, raw: r.stdout };
      continue;
    }

    if (space === "personal") {
      const paths = resolvePersonalBankPaths(user, env, policy);
      if (!existsSync(paths.bankDir)) {
        spacesOut[key] = { space: "personal", user, initialized: false, projects: [], raw: "" };
        continue;
      }
      // Block A03/A04: proyección segura filtrada por actor, sensibilidad y categorías excluidas
      const argv = [
        "personal",
        "projects-view",
        "--user",
        user,
        "--agent",
        actor,
        "--max-sensitivity",
        policy.personal_max_sensitivity,
        "--json",
      ];
      if (policy.personal_excluded_categories?.length) {
        argv.push("--exclude-categories", policy.personal_excluded_categories.join(","));
      }
      const r = runIsymem(argv, { space: "personal", agent: actor, user }, env, policy);
      const parsed = r.ok ? parseJsonSafe(r.stdout) : null;
      if (!r.ok || !parsed) {
        spacesOut[key] = { space: "personal", user, ok: false, error: r.stderr || r.stdout };
        continue;
      }
      const projects = Array.isArray(parsed.projects) ? parsed.projects : [];
      visiblePersonalCount = typeof parsed.total_visible === "number" ? parsed.total_visible : 0;
      totalProjects += projects.length;
      spacesOut[key] = {
        space: "personal",
        user,
        projects,
        total_visible: visiblePersonalCount,
        raw: typeof parsed.raw === "string" ? parsed.raw : "",
      };
      continue;
    }

    const r = runIsymem(["projects"], { space, agent, user }, env, policy);
    if (!r.ok) {
      spacesOut[key] = { space, ok: false, error: r.stderr || r.stdout };
      continue;
    }
    const projects = parseProjectsOutput(r.stdout);
    totalProjects += projects.length;
    spacesOut[key] = { space, projects, raw: r.stdout };
  }

  // Block A03: evitar enumeración de usuarios/agentes ajenos cuando existen pins y cross-read está deshabilitado
  let agentSpaces = listKnownAgentSpaces(env, policy);
  if (pinned && !policy.allow_cross_agent_read) {
    agentSpaces = agentSpaces.filter((s) => s.agent === pinned);
  }
  let personalSpaces = listKnownPersonalSpaces(env, policy);
  if (pinnedUser && !policy.allow_cross_user_read) {
    personalSpaces = personalSpaces
      .filter((s) => s.user === pinnedUser)
      .map((s) => ({ ...s, notes: access.allowed.includes("personal") ? visiblePersonalCount : s.notes }));
  } else if (access.allowed.includes("personal")) {
    personalSpaces = personalSpaces.map((s) => (s.user === user ? { ...s, notes: visiblePersonalCount } : s));
  }

  appendMemoryAudit(
    { tool: "memory_projects", op: "read", decision: "allow", agent: actor, user, space: input.space ?? "all", hits: totalProjects, ok: true },
    env,
  );

  return {
    ok: true,
    level: "L0/L1",
    agent: actor,
    user,
    spaces: spacesOut,
    agent_spaces: agentSpaces,
    personal_spaces: personalSpaces,
    trust_notice: MEMORY_TRUST_NOTICE,
  };
}

// ─── 2. memory_context ───────────────────────────────────────────────────────

export function memoryContext(
  input: {
    project: string;
    kinds?: string[];
    space?: MemorySpaceQuery;
    agent?: string;
    user?: string;
    include_anchors?: boolean;
  },
  rawOpts?: MemoryServiceOptions,
): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const actor = pinned ?? agent;
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);
  const project = normalizeProject(input.project);
  const requested = resolveSpacesForQuery(input.space ?? "all");
  const access = assertReadAccess(requested, agent, "memory_context", { project, user }, env, pinned, {
    user,
    pinnedUser,
    category: project,
    transport: opts?.transport,
    authenticatedActor: Boolean(pinned),
  });
  if (access.deniedError) {
    return { ok: false, error: access.deniedError };
  }

  const kinds = (input.kinds ?? (input.include_anchors === false ? [] : ["open", "rules"]))
    .map((k) => String(k).trim().toLowerCase())
    .filter((k) => VALID_CONTEXT_KINDS.has(k));

  const kindFlags = kinds.map((k) => `--${k === "rule" ? "rules" : k === "idea" ? "ideas" : k}`);
  const results: Record<string, unknown> = {};
  let foundAny = false;

  for (const space of access.allowed) {
    const key = spaceKey(space, agent, user);
    if (space === "agent") {
      const paths = resolveAgentBankPaths(agent, env, policy);
      if (!existsSync(paths.bankDir)) {
        results[key] = { found: false, initialized: false };
        continue;
      }
    } else if (space === "personal") {
      const paths = resolvePersonalBankPaths(user, env, policy);
      if (!existsSync(paths.bankDir)) {
        results[key] = { found: false, initialized: false };
        continue;
      }
      // Block A04 + Block C: L1 filtrado + L2 dinámico sin exponer notas restringidas del hub
      const argv = [
        "personal",
        "context-view",
        "--user",
        user,
        "--category",
        project,
        "--agent",
        actor,
        "--max-sensitivity",
        policy.personal_max_sensitivity,
        "--json",
      ];
      if (kinds.length > 0) argv.push("--kinds", kinds.join(","));
      if (kinds.includes("all") || kinds.includes("done")) argv.push("--include-historical");
      if (policy.personal_excluded_categories?.length) {
        argv.push("--exclude-categories", policy.personal_excluded_categories.join(","));
      }
      const r = runIsymem(argv, { space: "personal", agent: actor, user }, env, policy);
      const parsed = parseJsonSafe(r.stdout);
      if (!r.ok || !parsed || parsed.ok === false || !parsed.found) {
        results[key] = { found: false, detail: (parsed?.error as string) || r.stderr || r.stdout };
        continue;
      }
      foundAny = true;
      results[key] = {
        found: true,
        space: "personal",
        user,
        visible_count: parsed.visible_count,
        active_count: parsed.active_count,
        historical_count: parsed.historical_count,
        card: parsed.card,
        ...(kinds.length > 0 ? { anchors: parsed.anchors, l2_items: parsed.l2_items, anchor_kinds: kinds } : {}),
      };
      continue;
    }
    const card = runIsymem(["project", project], { space, agent, user }, env, policy);
    if (!card.ok) {
      results[key] = { found: false, detail: card.stderr || card.stdout };
      continue;
    }
    foundAny = true;
    let anchorsText: string | undefined;
    if (kindFlags.length > 0) {
      const anchors = runIsymem(["project", project, ...kindFlags], { space, agent, user }, env, policy);
      anchorsText = anchors.stdout || undefined;
    }
    results[key] = {
      found: true,
      space,
      ...(space === "agent" ? { agent } : {}),
      card: card.stdout,
      ...(anchorsText ? { anchors: anchorsText, anchor_kinds: kinds } : {}),
    };
  }

  if (foundAny) {
    markTainted("memory_context", `${input.space ?? "all"}:${project}`, env);
  }
  appendMemoryAudit(
    { tool: "memory_context", op: "read", decision: "allow", agent: actor, user, space: input.space ?? "all", project, ok: foundAny },
    env,
  );

  return {
    ok: foundAny,
    level: kindFlags.length > 0 ? "L1+L2" : "L1",
    project,
    agent: actor,
    user,
    spaces: results,
    ...(!foundAny ? { error: `Proyecto '${project}' no encontrado en los espacios consultados (${access.allowed.join(", ")}).` } : {}),
    trust_notice: MEMORY_TRUST_NOTICE,
  };
}

// ─── 3. memory_recall ────────────────────────────────────────────────────────

interface RecallHitItem {
  score: number;
  slug: string;
  type: string;
  project: string;
  age: string;
  summary: string;
}

function parseRecallOutput(stdout: string): { items: RecallHitItem[]; anchorLines: string[] } {
  const items: RecallHitItem[] = [];
  const anchorLines: string[] = [];
  for (const line of stdout.split("\n")) {
    const m = line.match(/^\s+(\d+(?:\.\d+)?)\s+(\S+)\s+\[([^,\]]+),\s*([^,\]]+),\s*([^\]]+)\]\s*(.*)$/);
    if (m) {
      items.push({
        score: Number(m[1]),
        slug: m[2]!,
        type: m[3]!.trim(),
        project: m[4]!.trim(),
        age: m[5]!.trim(),
        summary: (m[6] ?? "").trim(),
      });
      continue;
    }
    if (/^\s+-\s+@[a-z]+#[0-9a-f]+/i.test(line)) {
      anchorLines.push(line.trim());
    }
  }
  return { items, anchorLines };
}

export function memoryRecall(
  input: {
    query: string;
    limit?: number;
    show?: boolean;
    space?: MemorySpaceQuery;
    agent?: string;
    user?: string;
    literal_fallback?: boolean;
  },
  rawOpts?: MemoryServiceOptions,
): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const actor = pinned ?? agent;
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);
  const query = String(input.query ?? "").trim();
  if (!query) return { ok: false, error: "query requerida para memory_recall" };

  const limit = Math.max(1, Math.min(20, Math.trunc(input.limit ?? 6)));
  const requested = resolveSpacesForQuery(input.space ?? "all");
  const access = assertReadAccess(requested, agent, "memory_recall", { query, user }, env, pinned, {
    user,
    pinnedUser,
    transport: opts?.transport,
    authenticatedActor: Boolean(pinned),
  });
  if (access.deniedError) {
    return { ok: false, error: access.deniedError };
  }

  const spacesOut: Record<string, unknown> = {};
  let totalHits = 0;

  for (const space of access.allowed) {
    const key = spaceKey(space, agent, user);
    if (space === "agent") {
      const paths = resolveAgentBankPaths(agent, env, policy);
      if (!existsSync(paths.bankDir)) {
        spacesOut[key] = { space, agent, initialized: false, status: "NO_RELEVANT_MEMORY", hits: 0, items: [], output: "" };
        continue;
      }
    } else if (space === "personal") {
      const paths = resolvePersonalBankPaths(user, env, policy);
      if (!existsSync(paths.bankDir)) {
        spacesOut[key] = { space, user, initialized: false, status: "NO_RELEVANT_MEMORY", hits: 0, items: [], output: "" };
        continue;
      }
      // Block A03/A07 + Block B: pre-filtrar ANTES del ranking, abstención NO_RELEVANT_MEMORY y separación de hubs
      const argv = [
        "personal",
        "recall",
        "--user",
        user,
        "--query",
        query,
        "--limit",
        String(limit),
        "--agent",
        actor,
        "--max-sensitivity",
        policy.personal_max_sensitivity,
        "--json",
      ];
      if (input.show) argv.push("--show");
      if (input.literal_fallback === false) argv.push("--no-literal-fallback");
      if (policy.personal_excluded_categories?.length) {
        argv.push("--exclude-categories", policy.personal_excluded_categories.join(","));
      }
      const r = runIsymem(argv, { space: "personal", agent: actor, user }, env, policy);
      const parsed = parseJsonSafe(r.stdout);
      const items = Array.isArray(parsed?.items) ? parsed!.items : [];
      const hits = typeof parsed?.hits === "number" ? parsed!.hits : items.length;
      const status = typeof parsed?.status === "string" ? parsed!.status : hits > 0 ? "OK" : "NO_RELEVANT_MEMORY";
      totalHits += hits;
      spacesOut[key] = {
        space: "personal",
        user,
        status,
        mode: (parsed?.mode as string) || "recall",
        hits,
        items,
        nav_hubs: Array.isArray(parsed?.nav_hubs) ? parsed!.nav_hubs : [],
        output: typeof parsed?.output === "string" ? parsed!.output : "",
      };
      continue;
    }

    const argv = ["recall", query, "--limit", String(limit)];
    if (input.show) argv.push("--show");
    const r = runIsymem(argv, { space, agent, user }, env, policy);
    const parsed = r.ok ? parseRecallOutput(r.stdout) : { items: [], anchorLines: [] };
    let items = parsed.items;
    let output = r.stdout;
    let mode: "recall" | "search_fallback" = "recall";
    let hits = items.length + parsed.anchorLines.length;

    if (hits === 0 && input.literal_fallback !== false) {
      const sr = runIsymem(["search", query], { space, agent, user }, env, policy);
      if (sr.ok && sr.stdout.trim()) {
        output = sr.stdout;
        hits = sr.stdout.split("\n").filter((l) => l.includes(":")).length;
        if (hits > 0) mode = "search_fallback";
      }
    }

    totalHits += hits;
    spacesOut[key] = {
      space,
      ...(space === "agent" ? { agent } : {}),
      status: hits > 0 ? "OK" : "NO_RELEVANT_MEMORY",
      mode,
      hits,
      items,
      ...(parsed.anchorLines.length > 0 ? { anchor_lines: parsed.anchorLines } : {}),
      output,
    };
  }

  if (totalHits > 0) {
    markTainted("memory_recall", `${input.space ?? "all"}:${query.slice(0, 80)}`, env);
  }
  appendMemoryAudit(
    { tool: "memory_recall", op: "read", decision: "allow", agent: actor, user, space: input.space ?? "all", query, hits: totalHits, ok: true },
    env,
  );

  return {
    ok: true,
    status: totalHits > 0 ? "OK" : "NO_RELEVANT_MEMORY",
    level: input.show ? "L3" : "L1/L2",
    query,
    agent: actor,
    user,
    total_hits: totalHits,
    spaces: spacesOut,
    trust_notice: MEMORY_TRUST_NOTICE,
  };
}

// ─── 4. memory_show ──────────────────────────────────────────────────────────

export function memoryShow(
  input: { slug: string; space?: MemorySpaceQuery; agent?: string; user?: string; include_links?: boolean },
  rawOpts?: MemoryServiceOptions,
): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const actor = pinned ?? agent;
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);
  const rawSlug = String(input.slug ?? "").trim();
  const slug = /^(memory|memory\.md|index)$/i.test(rawSlug) ? "MEMORY" : normalizeSlug(rawSlug);

  const requested = resolveSpacesForQuery(input.space ?? "all");
  const access = assertReadAccess(requested, agent, "memory_show", { slug, user }, env, pinned, {
    user,
    pinnedUser,
    transport: opts?.transport,
    authenticatedActor: Boolean(pinned),
  });
  if (access.deniedError) {
    return { ok: false, error: access.deniedError };
  }

  const order: MemorySpace[] =
    input.space === "shared"
      ? ["shared"]
      : input.space === "agent"
        ? ["agent"]
        : input.space === "personal"
          ? ["personal"]
          : access.allowed;

  const matches: Array<{ space: MemorySpace; agent?: string; user?: string; metadata: Record<string, string>; content: string }> = [];
  let blockedByPrivacy = false;

  for (const space of order) {
    if (space === "agent") {
      const paths = resolveAgentBankPaths(agent, env, policy);
      if (!existsSync(paths.bankDir)) continue;
    } else if (space === "personal") {
      const paths = resolvePersonalBankPaths(user, env, policy);
      if (!existsSync(paths.bankDir)) continue;
      // Block A03/A04: aplica ACL por nota, sensibilidad, categoría y filtra links/backlinks + MEMORY/hubs
      const argv = [
        "personal",
        "show",
        "--user",
        user,
        "--slug",
        slug,
        "--agent",
        actor,
        "--max-sensitivity",
        policy.personal_max_sensitivity,
        "--json",
      ];
      if (input.include_links === false) argv.push("--no-links");
      if (policy.personal_excluded_categories?.length) {
        argv.push("--exclude-categories", policy.personal_excluded_categories.join(","));
      }
      const r = runIsymem(argv, { space: "personal", agent: actor, user }, env, policy);
      const parsed = parseJsonSafe(r.stdout);
      if (parsed && parsed.ok === true && typeof parsed.content === "string") {
        matches.push({
          space: "personal",
          user,
          metadata: (parsed.metadata as Record<string, string>) ?? {},
          content: parsed.content,
        });
      } else if (parsed?.denied) {
        blockedByPrivacy = true;
        appendMemoryAudit(
          { tool: "memory_show", op: "read", decision: "deny", agent: actor, user, space: "personal", slug, reason: String(parsed.reason ?? "personal_privacy_filtered") },
          env,
        );
      }
      continue;
    }
    const argv = ["show", slug];
    if (input.include_links === false) argv.push("--no-links");
    const r = runIsymem(argv, { space, agent, user }, env, policy);
    if (r.ok && r.stdout) {
      const metadata = parseShowMetadata(r.stdout);
      matches.push({
        space,
        ...(space === "agent" ? { agent } : {}),
        metadata,
        content: r.stdout,
      });
    }
  }

  if (matches.length > 0) {
    markTainted("memory_show", `${input.space ?? "all"}:${slug}`, env);
  }
  appendMemoryAudit(
    {
      tool: "memory_show",
      op: "read",
      decision: blockedByPrivacy && matches.length === 0 ? "deny" : "allow",
      agent: actor,
      user,
      space: input.space ?? "all",
      slug,
      hits: matches.length,
      ok: matches.length > 0,
    },
    env,
  );

  if (matches.length === 0) {
    return {
      ok: false,
      slug,
      agent: actor,
      user,
      error: blockedByPrivacy
        ? `DENIED: el recuerdo '${slug}' está restringido por política, categoría excluida o sensibilidad en personal:${user}.`
        : `Recuerdo '${slug}' no encontrado en ${order.join(", ")}.`,
      trust_notice: MEMORY_TRUST_NOTICE,
    };
  }

  return {
    ok: true,
    level: "L3",
    slug,
    agent: actor,
    user,
    matches,
    trust_notice: MEMORY_TRUST_NOTICE,
  };
}

// ─── 5. memory_add ───────────────────────────────────────────────────────────

export interface MemoryAddInput {
  space?: MemorySpace;
  agent?: string;
  user?: string;
  author?: string;
  project?: string;
  /** Modo ancla (1 línea en ledger): fail | todo | rule | state | idea */
  kind?: "fail" | "todo" | "rule" | "state" | "idea";
  /** Texto para modo ancla (o fallback para body). */
  text?: string;
  link?: string;
  /** Modo nota completa */
  slug?: string;
  name?: string;
  desc?: string;
  type?: "project" | "feedback" | "user" | "reference";
  body?: string;
  why?: string;
  how?: string;
  /** Metadatos de procedencia y evidencia */
  evidence?: EvidenceLevel;
  source?: string;
  revision?: string;
  verified_by?: string;
  /** Metadatos específicos de contexto personal (space='personal') */
  occurred_at?: string;
  claim_kind?: "user_statement" | "observation" | "inference";
  sensitivity?: SensitivityLevel;
  evidence_quote?: string;
  /**
   * Contrato de destino: 'shared' exige que la nota acabe en el banco compartido (si no, se rechaza sin escribir);
   * 'private' exige que NO sea compartida. Omitido = comportamiento anterior, con aviso estructurado.
   */
  destination?: "shared" | "private";
}

/** Recibo del destino efectivo (sin rutas absolutas) para una escritura en `space`. */
function destinationFor(
  space: MemorySpace,
  agent: string,
  user: string,
  env: Record<string, string | undefined>,
  policy: MemoryPolicy,
): DestinationReceipt {
  const sharedLabel = resolveSharedBankEnv(env, policy).label;
  const sharedDir = sharedLabel.startsWith("(") ? null : sharedLabel;
  const logicalBank =
    space === "shared" ? "shared" : space === "personal" ? `personal:${normalizeUserId(user, policy.default_user)}` : `agent:${normalizeAgentId(agent, policy.default_agent)}`;
  const bankDir =
    space === "shared"
      ? (sharedDir ?? "")
      : space === "personal"
        ? resolvePersonalBankPaths(user, env, policy).bankDir
        : resolveAgentBankPaths(agent, env, policy).bankDir;
  return classifyDestination({ space, logicalBank, bankDir, sharedDir, env });
}

/**
 * memory_add con contrato de destino: decide visibilidad/persistencia ANTES de escribir, rechaza mismatch
 * sin escribir, y adjunta recibo (destination) y avisos (warnings) al resultado. La escritura no cambia.
 */
export function memoryAdd(input: MemoryAddInput, rawOpts?: MemoryServiceOptions): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const space: MemorySpace = input.space === "shared" ? "shared" : input.space === "personal" ? "personal" : "agent";
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);

  const receipt = destinationFor(space, agent, user, env, policy);
  const mismatch = destinationMismatch(input.destination, space);
  if (mismatch) {
    appendMemoryAudit({ tool: "memory_add", op: "write", decision: "deny", agent, space, reason: "destination_mismatch" }, env);
    return { ok: false, error: mismatch, destination: receipt };
  }
  const projectNote = Boolean(input.project?.trim()) || input.kind !== undefined || (input.type ?? "project") === "project";
  const warnings = destinationWarnings({ receipt, implicitSpace: input.space === undefined, projectNote });
  const res = memoryAddCore(input, rawOpts);
  const indexed = res.ok ? parseIndexed(String(res.output ?? "")) : null;
  return { ...res, destination: { ...receipt, indexed }, warnings };
}

function memoryAddCore(input: MemoryAddInput, rawOpts?: MemoryServiceOptions): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const space: MemorySpace = input.space === "shared" ? "shared" : input.space === "personal" ? "personal" : "agent";
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);
  const author = pinned ? pinned : normalizeAgentId(input.author, agent);

  const decision = checkMemoryAccess(
    "write",
    space,
    agent,
    env,
    pinned,
    space === "personal"
      ? { user, pinnedUser, category: input.project, sensitivity: input.sensitivity, transport: opts?.transport, authenticatedActor: Boolean(pinned) }
      : { transport: opts?.transport, authenticatedActor: Boolean(pinned) },
  );
  if (!decision.ok) {
    appendMemoryAudit(
      { tool: "memory_add", op: "write", decision: "deny", agent, ...(space === "personal" ? { user } : {}), space, project: input.project, slug: input.slug, reason: decision.reason },
      env,
    );
    return { ok: false, error: decision.message };
  }

  // En space='personal' en modo nota, delegar a isypc (import de 1 unidad) para preservar taxonomía, procedencia y deduplicación
  if (space === "personal" && !input.kind) {
    const category = input.project?.trim() ? normalizeProject(input.project) : "identity";
    const catCheck = checkMemoryAccess("write", "personal", agent, env, pinned, {
      user,
      pinnedUser,
      category,
      sensitivity: input.sensitivity,
    });
    if (!catCheck.ok) {
      appendMemoryAudit(
        { tool: "memory_add", op: "write", decision: "deny", agent, user, space, project: category, slug: input.slug, reason: catCheck.reason },
        env,
      );
      return { ok: false, error: catCheck.message };
    }
    const item = {
      ...(input.slug?.trim() ? { slug: normalizeSlug(input.slug) } : {}),
      category,
      title: String(input.name ?? input.slug ?? "").trim(),
      summary: String(input.desc ?? "").trim(),
      content: String(input.body ?? input.text ?? input.desc ?? "").trim(),
      evidence_quote: input.evidence_quote ?? "",
      occurred_at: input.occurred_at ?? "",
      source_assistant: author,
      source: input.source ?? `mcp:memory_add:${author}`,
      claim_kind: input.claim_kind ?? "user_statement",
      evidence: normalizeEvidence(input.evidence) ?? "observed",
      sensitivity: input.sensitivity ?? "normal",
    };
    const res = memoryImport({ user, agent, items: [item], source_assistant: author }, opts);
    return { ...res, mode: "personal_note", space: "personal", user, author };
  }

  const evidence = normalizeEvidence(input.evidence) ?? (space === "agent" ? "hypothesis" : "observed");
  const evErr = validateEvidenceBacking(evidence, input.source, input.revision);
  if (evErr) {
    appendMemoryAudit(
      { tool: "memory_add", op: "write", decision: "deny", agent, space, project: input.project, slug: input.slug, evidence, reason: "evidence_unbacked" },
      env,
    );
    return { ok: false, error: evErr };
  }

  // Modo A: ancla de 1 línea en el ledger de un proyecto (`isymem add`)
  if (input.kind) {
    if (!VALID_ANCHOR_KINDS.has(input.kind)) {
      return { ok: false, error: `kind inválido '${input.kind}': usa fail | todo | rule | state | idea` };
    }
    if (!input.project) {
      return { ok: false, error: "project es obligatorio al guardar un ancla (kind=fail|todo|rule|state|idea)." };
    }
    const project = normalizeProject(input.project);
    const rawText = String(input.text ?? input.body ?? input.desc ?? "").trim();
    if (!rawText) return { ok: false, error: "text (o body/desc) es obligatorio para guardar un ancla." };

    const metaTags = [`evidence=${evidence}`, `by=${author}`];
    if (input.revision?.trim()) metaTags.push(`rev=${input.revision.trim()}`);
    if (input.source?.trim()) metaTags.push(`src=${input.source.trim().slice(0, 60)}`);
    const fullText = `${rawText.replace(/\s+/g, " ")} [${metaTags.join(", ")}]`;

    const argv = ["add", project, `--${input.kind}`, fullText, "--author", author];
    if (input.link?.trim()) argv.push("--link", normalizeSlug(input.link));
    if (input.destination) argv.push("--destination", input.destination);

    const r = runIsymem(argv, { space, agent, user, author, createIfMissing: true }, env, policy);
    appendMemoryAudit(
      {
        tool: "memory_add",
        op: "write",
        decision: "allow",
        agent,
        space,
        project,
        evidence,
        ok: r.ok,
        ...(r.ok ? {} : { error: r.stderr || r.stdout }),
      },
      env,
    );
    if (!r.ok) {
      return { ok: false, space, agent, project, error: r.stderr || r.stdout || `isymem add exit ${r.exit_code}` };
    }
    return {
      ok: true,
      mode: "anchor",
      space,
      ...(space === "agent" ? { agent } : {}),
      author,
      project,
      kind: input.kind,
      evidence,
      output: r.stdout,
    };
  }

  // Modo B: nota estructurada (`isymem save`)
  const name = String(input.name ?? "").trim();
  const slug = input.slug?.trim() ? normalizeSlug(input.slug) : name ? slugifyTitle(name) : "";
  if (!slug) {
    return { ok: false, error: "Proporciona `slug` o `name` para guardar una nota, o `kind` + `project` para un ancla." };
  }
  const bodyCore = String(input.body ?? input.text ?? "").trim();
  const desc = String(input.desc ?? "").trim() || (bodyCore ? bodyCore.replace(/\s+/g, " ").slice(0, 140) : name);
  const title = name || slug;
  if (!desc) return { ok: false, error: "Proporciona `desc` o `body` para describir el recuerdo." };

  const type = input.type ?? "project";
  if (!VALID_MEMORY_TYPES.has(type)) {
    return { ok: false, error: `type inválido '${type}': usa project | feedback | user | reference` };
  }
  const project = input.project?.trim() ? normalizeProject(input.project) : undefined;
  const provLine = buildProvenanceLine({
    evidence,
    author,
    source: input.source,
    revision: input.revision,
    verifiedBy: input.verified_by,
  });
  const finalBody = [bodyCore, provLine].filter(Boolean).join("\n\n");

  const argv = ["save", slug, "--name", title, "--desc", desc, "--type", type, "--author", author, "--body", finalBody];
  if (project) argv.push("--project", project);
  if (input.why?.trim()) argv.push("--why", input.why.trim());
  if (input.how?.trim()) argv.push("--how", input.how.trim());
  if (input.destination) argv.push("--destination", input.destination);

  // Idempotencia (solo con el contrato de destino, `destination` definido): si el slug ya existe en este
  // banco, el mismo contenido no se reescribe y un contenido distinto devuelve conflicto explícito.
  // Sin `destination` se conserva el comportamiento anterior (p. ej. compose versiona reescribiendo el slug).
  // `isymem show` resuelve prefijos únicos (show 'hub-intent' devuelve hub-intent-gus.md), así que la
  // existencia se decide por el archivo exacto de la cabecera `# File:`, nunca por rc=0.
  const existing = input.destination
    ? runIsymem(["show", slug], { space, agent, user, author }, env, policy)
    : { ok: false, exit_code: 1, stdout: "", stderr: "" };
  if (existing.ok && showsExactSlug(existing.stdout, slug)) {
    if (existing.stdout.includes(finalBody)) {
      return {
        ok: true,
        mode: "note",
        idempotent: true,
        space,
        ...(space === "agent" ? { agent } : {}),
        author,
        slug,
        ...(project ? { project } : {}),
        type,
        evidence,
        output: "ya existe con el mismo contenido; no se reescribió",
      };
    }
    appendMemoryAudit(
      { tool: "memory_add", op: "write", decision: "deny", agent, space, project, slug, reason: "slug_conflict" },
      env,
    );
    return {
      ok: false,
      space,
      ...(space === "agent" ? { agent } : {}),
      slug,
      error: `CONFLICTO: el slug '${slug}' ya existe en ${space} con contenido distinto. No se sobrescribe; usa otro slug o memory_update.`,
    };
  }

  const r = runIsymem(argv, { space, agent, author, createIfMissing: true }, env, policy);
  appendMemoryAudit(
    {
      tool: "memory_add",
      op: "write",
      decision: "allow",
      agent,
      space,
      project,
      slug,
      evidence,
      ok: r.ok,
      ...(r.ok ? {} : { error: r.stderr || r.stdout }),
    },
    env,
  );
  if (!r.ok) {
    return { ok: false, space, agent, slug, error: r.stderr || r.stdout || `isymem save exit ${r.exit_code}` };
  }
  return {
    ok: true,
    mode: "note",
    space,
    ...(space === "agent" ? { agent } : {}),
    author,
    slug,
    ...(project ? { project } : {}),
    type,
    evidence,
    output: r.stdout,
  };
}

// ─── 6. memory_update ────────────────────────────────────────────────────────

export interface MemoryUpdateInput {
  space?: MemorySpace;
  agent?: string;
  user?: string;
  author?: string;
  mode?: "append" | "replace" | "close" | "promote";
  slug?: string;
  anchor_id?: string;
  note?: string;
  name?: string;
  desc?: string;
  type?: "project" | "feedback" | "user" | "reference";
  project?: string;
  body?: string;
  why?: string;
  how?: string;
  evidence?: EvidenceLevel;
  source?: string;
  revision?: string;
  verified_by?: string;
  supersedes?: string;
}

export function memoryUpdate(input: MemoryUpdateInput, rawOpts?: MemoryServiceOptions): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const actor = pinned ?? agent;
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);
  const author = pinned ? pinned : normalizeAgentId(input.author, agent);
  const mode = input.mode ?? (input.anchor_id ? "close" : "append");

  // Invariante de privacidad: personal:<user_id> NUNCA se promueve automáticamente al banco shared
  if (mode === "promote" && input.space === "personal") {
    appendMemoryAudit(
      { tool: "memory_update", op: "write", decision: "deny", agent, user, space: "personal", slug: input.slug, reason: "personal_promote_forbidden" },
      env,
    );
    return {
      ok: false,
      error: "DENIED: la información del contexto personal (`personal:<user_id>`) nunca se promueve automáticamente al banco compartido (`shared`).",
    };
  }

  // Caso 1: promover una nota del espacio personal del agente al banco compartido
  if (mode === "promote") {
    if (!input.slug?.trim()) return { ok: false, error: "slug requerido para mode='promote'." };
    const slug = normalizeSlug(input.slug);
    const readDec = checkMemoryAccess("read", "agent", agent, env, pinned);
    if (!readDec.ok) {
      appendMemoryAudit({ tool: "memory_update", op: "read", decision: "deny", agent, space: "agent", slug, reason: readDec.reason }, env);
      return { ok: false, error: readDec.message };
    }
    const writeDec = checkMemoryAccess("write", "shared", agent, env, pinned);
    if (!writeDec.ok) {
      appendMemoryAudit({ tool: "memory_update", op: "write", decision: "deny", agent, space: "shared", slug, reason: writeDec.reason }, env);
      return { ok: false, error: writeDec.message };
    }

    const src = runIsymem(["show", slug, "--no-links"], { space: "agent", agent }, env, policy);
    if (!src.ok || !src.stdout) {
      return { ok: false, error: `No existe '${slug}' en el espacio personal de '${agent}' para promoverlo.` };
    }
    const parsed = parseShowMetadata(src.stdout);
    const bodyWithoutHeader = src.stdout
      .replace(/^# File:.*\n/m, "")
      .replace(/^# type=.*\n/m, "")
      .replace(/^---\n[\s\S]*?\n---\n?/m, "")
      .trim();

    const evidence = normalizeEvidence(input.evidence) ?? "verified";
    const effSource = input.source ?? `promoted from agent:${agent}/${slug}`;
    const effRev = input.revision ?? parsed.revision;
    const evErr = validateEvidenceBacking(evidence, effSource, effRev);
    if (evErr) {
      appendMemoryAudit({ tool: "memory_update", op: "write", decision: "deny", agent, space: "shared", slug, evidence, reason: "evidence_unbacked" }, env);
      return { ok: false, error: evErr };
    }
    const prov = buildProvenanceLine({
      evidence,
      author,
      source: effSource,
      revision: effRev,
      verifiedBy: pinned ? pinned : (input.verified_by ?? author),
    });
    const combinedBody = [bodyWithoutHeader, input.body?.trim(), prov].filter(Boolean).join("\n\n");
    const desc = input.desc?.trim() || parsed.description || `Promoted from agent:${agent}`;
    const name = input.name?.trim() || parsed.name || slug;
    const project = input.project?.trim()
      ? normalizeProject(input.project)
      : parsed.project && parsed.project !== "general"
        ? normalizeProject(parsed.project)
        : undefined;
    const type = input.type ?? (VALID_MEMORY_TYPES.has(parsed.type ?? "") ? (parsed.type as any) : "project");

    const argv = ["save", slug, "--name", name, "--desc", desc, "--type", type, "--author", author, "--body", combinedBody];
    if (project) argv.push("--project", project);
    const r = runIsymem(argv, { space: "shared", agent, author, createIfMissing: true }, env, policy);
    appendMemoryAudit(
      { tool: "memory_update", op: "write", decision: "allow", agent, space: "shared", slug, project, evidence, ok: r.ok },
      env,
    );
    if (!r.ok) return { ok: false, error: r.stderr || r.stdout };
    return { ok: true, mode: "promote", from: `agent:${agent}`, to: "shared", slug, project, evidence, output: r.stdout };
  }

  const space: MemorySpace = input.space === "shared" ? "shared" : input.space === "personal" ? "personal" : "agent";
  const decision = checkMemoryAccess(
    "write",
    space,
    agent,
    env,
    pinned,
    space === "personal"
      ? { user, pinnedUser, category: input.project, transport: opts?.transport, authenticatedActor: Boolean(pinned) }
      : { transport: opts?.transport, authenticatedActor: Boolean(pinned) },
  );
  if (!decision.ok) {
    appendMemoryAudit(
      { tool: "memory_update", op: "write", decision: "deny", agent: actor, ...(space === "personal" ? { user } : {}), space, slug: input.slug, anchor_id: input.anchor_id, reason: decision.reason },
      env,
    );
    return { ok: false, error: decision.message };
  }

  // Block A05: en space='personal' (notas), enrutar por `isypc personal update` que valida la nota
  // existente (categoría, sensibilidad, ACL por nota), preserva isypc_id/procedencia y recalcula content_hash.
  if (space === "personal" && mode !== "close" && !input.anchor_id) {
    if (!input.slug?.trim()) {
      return { ok: false, error: "slug requerido para actualizar una nota personal." };
    }
    const slug = normalizeSlug(input.slug);
    const evidence = normalizeEvidence(input.evidence);
    const evErr = validateEvidenceBacking(evidence, input.source, input.revision);
    if (evErr) {
      appendMemoryAudit(
        { tool: "memory_update", op: "write", decision: "deny", agent: actor, user, space: "personal", slug, evidence, reason: "evidence_unbacked" },
        env,
      );
      return { ok: false, error: evErr };
    }
    const argv = [
      "personal",
      "update",
      "--user",
      user,
      "--slug",
      slug,
      "--actor",
      actor,
      "--max-sensitivity",
      policy.personal_max_sensitivity,
      "--stdin",
      "--json",
    ];
    if (policy.personal_excluded_categories?.length) {
      argv.push("--exclude-categories", policy.personal_excluded_categories.join(","));
    }
    const patchPayload = JSON.stringify({
      mode: mode === "replace" ? "replace" : "append",
      title: input.name,
      summary: input.desc,
      body: input.body,
      evidence,
      source: input.source,
      revision: input.revision,
      verified_by: pinned ? (input.verified_by ? pinned : undefined) : input.verified_by,
      supersedes: input.supersedes,
    });
    const r = runIsymem(argv, { space: "personal", agent: actor, user, author, stdin: patchPayload }, env, policy);
    const parsed = parseJsonSafe(r.stdout);
    const denied = Boolean(parsed?.denied);
    appendMemoryAudit(
      {
        tool: "memory_update",
        op: "write",
        decision: denied ? "deny" : "allow",
        agent: actor,
        user,
        space: "personal",
        slug,
        evidence,
        ok: r.ok && parsed?.ok === true,
        ...(denied ? { reason: String(parsed?.reason ?? "personal_update_denied") } : {}),
        ...(!r.ok || parsed?.ok === false ? { error: String(parsed?.error ?? (r.stderr || r.stdout)) } : {}),
      },
      env,
    );
    if (!r.ok || !parsed || parsed.ok !== true) {
      return { ok: false, space: "personal", user, slug, error: String(parsed?.error ?? (r.stderr || r.stdout || `isymem personal update exit ${r.exit_code}`)) };
    }
    return { ...parsed, space: "personal", agent: actor, author };
  }

  // Caso 2: cerrar un ancla (`todo -> done`, `fail -> fixed`)
  if (mode === "close" || input.anchor_id) {
    const anchorId = normalizeAnchorId(input.anchor_id);
    const argv = ["close", anchorId];
    const note = String(input.note ?? input.body ?? "").trim();
    if (note) argv.push("--note", `${note} (by ${author})`);
    const r = runIsymem(argv, { space, agent, user, author }, env, policy);
    appendMemoryAudit(
      { tool: "memory_update", op: "write", decision: "allow", agent, ...(space === "personal" ? { user } : {}), space, anchor_id: anchorId, ok: r.ok },
      env,
    );
    if (!r.ok) return { ok: false, space, anchor_id: anchorId, error: r.stderr || r.stdout };
    return { ok: true, mode: "close", space, ...(space === "agent" ? { agent } : {}), ...(space === "personal" ? { user } : {}), anchor_id: anchorId, output: r.stdout };
  }

  // Caso 3: actualizar / anexar / reemplazar una nota existente (`isymem save <slug> [--replace]`)
  if (!input.slug?.trim()) {
    return { ok: false, error: "slug (o anchor_id) requerido para memory_update." };
  }
  const slug = normalizeSlug(input.slug);
  const evidence = normalizeEvidence(input.evidence);
  const evErr = validateEvidenceBacking(evidence, input.source, input.revision);
  if (evErr) {
    appendMemoryAudit(
      { tool: "memory_update", op: "write", decision: "deny", agent, space, slug, evidence, reason: "evidence_unbacked" },
      env,
    );
    return { ok: false, error: evErr };
  }
  const provLine = buildProvenanceLine({
    evidence,
    author,
    source: input.source,
    revision: input.revision,
    verifiedBy: pinned ? (input.verified_by ? pinned : undefined) : input.verified_by,
  });
  const supersedesLine = input.supersedes?.trim() ? `Supersedes [[${normalizeSlug(input.supersedes)}]]` : "";
  const bodyParts = [input.body?.trim(), supersedesLine, provLine].filter(Boolean);
  const bodyText = bodyParts.join("\n\n");

  const argv = ["save", slug, "--author", author];
  if (input.name?.trim()) argv.push("--name", input.name.trim());
  if (input.desc?.trim()) argv.push("--desc", input.desc.trim());
  if (input.type) {
    if (!VALID_MEMORY_TYPES.has(input.type)) {
      return { ok: false, error: `type inválido '${input.type}'` };
    }
    argv.push("--type", input.type);
  }
  if (input.project?.trim()) argv.push("--project", normalizeProject(input.project));
  if (bodyText) argv.push("--body", bodyText);
  if (input.why?.trim()) argv.push("--why", input.why.trim());
  if (input.how?.trim()) argv.push("--how", input.how.trim());
  if (mode === "replace") argv.push("--replace");

  const r = runIsymem(argv, { space, agent, user, author, createIfMissing: true }, env, policy);
  appendMemoryAudit(
    {
      tool: "memory_update",
      op: "write",
      decision: "allow",
      agent,
      ...(space === "personal" ? { user } : {}),
      space,
      slug,
      evidence,
      ok: r.ok,
      ...(r.ok ? {} : { error: r.stderr || r.stdout }),
    },
    env,
  );
  if (!r.ok) {
    return { ok: false, space, slug, error: r.stderr || r.stdout || `isymem save exit ${r.exit_code}` };
  }
  return {
    ok: true,
    mode,
    space,
    ...(space === "agent" ? { agent } : {}),
    ...(space === "personal" ? { user } : {}),
    author,
    slug,
    ...(evidence ? { evidence } : {}),
    output: r.stdout,
  };
}

// ─── 7. memory_history ───────────────────────────────────────────────────────

export function memoryHistory(
  input: {
    slug?: string;
    project?: string;
    space?: MemorySpaceQuery;
    agent?: string;
    user?: string;
    include_audit?: boolean;
    audit_limit?: number;
  } = {},
  rawOpts?: MemoryServiceOptions,
): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const actor = pinned ?? agent;
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);
  const slug = input.slug?.trim() ? normalizeSlug(input.slug) : undefined;
  const project = input.project?.trim() ? normalizeProject(input.project) : undefined;
  const requested = resolveSpacesForQuery(input.space ?? "all");
  const access = assertReadAccess(requested, agent, "memory_history", { slug, project, user }, env, pinned, {
    user,
    pinnedUser,
    category: project,
    transport: opts?.transport,
    authenticatedActor: Boolean(pinned),
  });
  if (access.deniedError) {
    return { ok: false, error: access.deniedError };
  }

  const spacesOut: Record<string, unknown> = {};
  let personalDeniedError: string | undefined;
  for (const space of access.allowed) {
    const key = spaceKey(space, agent, user);
    if (space === "agent") {
      const paths = resolveAgentBankPaths(agent, env, policy);
      if (!existsSync(paths.rootDir)) {
        spacesOut[key] = { space, agent, initialized: false, snapshots: "" };
        continue;
      }
    } else if (space === "personal") {
      const paths = resolvePersonalBankPaths(user, env, policy);
      if (!existsSync(paths.rootDir)) {
        spacesOut[key] = { space, user, initialized: false, snapshots: "" };
        continue;
      }
      // Block A03: historial filtrado por ACL/sensibilidad/categoría excluida (nunca expone snapshots restringidos)
      const argv = [
        "personal",
        "history",
        "--user",
        user,
        "--agent",
        actor,
        "--max-sensitivity",
        policy.personal_max_sensitivity,
        "--json",
      ];
      if (slug) argv.push("--slug", slug);
      if (project) argv.push("--category", project);
      if (policy.personal_excluded_categories?.length) {
        argv.push("--exclude-categories", policy.personal_excluded_categories.join(","));
      }
      const r = runIsymem(argv, { space: "personal", agent: actor, user }, env, policy);
      const parsed = parseJsonSafe(r.stdout);
      if (parsed?.denied) {
        personalDeniedError = String(parsed.error ?? "DENIED");
        appendMemoryAudit(
          { tool: "memory_history", op: "read", decision: "deny", agent: actor, user, space: "personal", slug, project, reason: String(parsed.reason ?? "personal_history_denied") },
          env,
        );
        if (input.space === "personal") {
          return { ok: false, error: personalDeniedError, trust_notice: MEMORY_TRUST_NOTICE };
        }
        spacesOut[key] = { space: "personal", user, denied: true, snapshots: "(restringido)" };
        continue;
      }
      spacesOut[key] = {
        space: "personal",
        user,
        snapshots: (parsed?.snapshots as string) || "(sin historial visible)",
      };
      continue;
    }
    const histArgv = slug ? ["history", slug] : ["history"];
    const hist = runIsymem(histArgv, { space, agent, user }, env, policy);
    let projectTimeline: string | undefined;
    if (project) {
      const anchors = runIsymem(["project", project, "--all"], { space, agent, user }, env, policy);
      if (anchors.ok && anchors.stdout) projectTimeline = anchors.stdout;
    }
    spacesOut[key] = {
      space,
      ...(space === "agent" ? { agent } : {}),
      snapshots: hist.stdout || hist.stderr || "(sin historial)",
      ...(projectTimeline ? { project_timeline: projectTimeline } : {}),
    };
  }

  let recentAudit: unknown[] | undefined;
  if (input.include_audit !== false) {
    const rows = readMemoryAudit(input.audit_limit ?? 20, env);
    const exclCats = new Set(policy.personal_excluded_categories ?? []);
    recentAudit = rows.filter((row) => {
      if (slug && row.slug !== slug) return false;
      if (project && row.project !== project) return false;
      // Block A03: nunca filtrar auditoría de otros agentes/usuarios ni categorías excluidas
      if (pinned && !policy.allow_cross_agent_read && row.agent && row.agent !== pinned) return false;
      if (pinnedUser && !policy.allow_cross_user_read && typeof row.user === "string" && row.user && row.user !== pinnedUser) return false;
      if (typeof row.project === "string" && exclCats.has(row.project.toLowerCase())) return false;
      return true;
    });
  }

  appendMemoryAudit(
    { tool: "memory_history", op: "read", decision: "allow", agent: actor, user, space: input.space ?? "all", slug, project, ok: true },
    env,
  );

  return {
    ok: true,
    agent: actor,
    user,
    ...(slug ? { slug } : {}),
    ...(project ? { project } : {}),
    spaces: spacesOut,
    ...(recentAudit ? { audit: recentAudit } : {}),
    trust_notice: MEMORY_TRUST_NOTICE,
  };
}

// ─── 8. memory_forget ────────────────────────────────────────────────────────

export function memoryForget(
  input: { slug: string; space?: MemorySpace; agent?: string; user?: string; reason?: string },
  rawOpts?: MemoryServiceOptions,
): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const space: MemorySpace = input.space === "shared" ? "shared" : input.space === "personal" ? "personal" : "agent";
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const actor = pinned ?? agent;
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);
  const slug = normalizeSlug(input.slug);

  const decision = checkMemoryAccess(
    "archive",
    space,
    agent,
    env,
    pinned,
    space === "personal"
      ? { user, pinnedUser, transport: opts?.transport, authenticatedActor: Boolean(pinned) }
      : { transport: opts?.transport, authenticatedActor: Boolean(pinned) },
  );
  if (!decision.ok) {
    appendMemoryAudit(
      { tool: "memory_forget", op: "archive", decision: "deny", agent: actor, ...(space === "personal" ? { user } : {}), space, slug, reason: decision.reason },
      env,
    );
    return { ok: false, error: decision.message };
  }

  // Block A03: en space='personal' validar ACL/categoría/sensibilidad de la nota existente antes de archivar
  if (space === "personal") {
    const chkArgv = [
      "personal",
      "show",
      "--user",
      user,
      "--slug",
      slug,
      "--agent",
      actor,
      "--max-sensitivity",
      policy.personal_max_sensitivity,
      "--no-links",
      "--json",
    ];
    if (policy.personal_excluded_categories?.length) {
      chkArgv.push("--exclude-categories", policy.personal_excluded_categories.join(","));
    }
    const chk = runIsymem(chkArgv, { space: "personal", agent: actor, user }, env, policy);
    const parsedChk = parseJsonSafe(chk.stdout);
    if (parsedChk?.denied) {
      appendMemoryAudit(
        { tool: "memory_forget", op: "archive", decision: "deny", agent: actor, user, space: "personal", slug, reason: String(parsedChk.reason ?? "personal_note_denied") },
        env,
      );
      return { ok: false, error: String(parsedChk.error ?? "DENIED") };
    }
  }

  const r = runIsymem(["archive", slug], { space, agent, user }, env, policy);
  appendMemoryAudit(
    {
      tool: "memory_forget",
      op: "archive",
      decision: "allow",
      agent: actor,
      ...(space === "personal" ? { user } : {}),
      space,
      slug,
      ...(input.reason ? { reason: input.reason } : {}),
      ok: r.ok,
      ...(r.ok ? {} : { error: r.stderr || r.stdout }),
    },
    env,
  );
  if (!r.ok) {
    return { ok: false, space, slug, error: r.stderr || r.stdout || `isymem archive exit ${r.exit_code}` };
  }
  return {
    ok: true,
    action: "archived_non_destructive",
    space,
    ...(space === "agent" ? { agent } : {}),
    ...(space === "personal" ? { user } : {}),
    slug,
    output: r.stdout,
  };
}

// ─── 9. memory_import (ISyPC batch / Dual Mode SIMPLE & COMPLETE) ────────────

export interface MemoryImportInput {
  user?: string;
  agent?: string;
  items: Array<Record<string, unknown>>;
  batch_id?: string;
  migration_id?: string;
  mode?: "simple" | "complete";
  dry_run?: boolean;
  source_assistant?: string;
  semantic_threshold?: number;
  approved_payload_sha256?: string;
  verbosity?: "quiet" | "normal" | "verbose" | "audit";
}

export function memoryImport(
  input: MemoryImportInput,
  rawOpts?: MemoryServiceOptions,
): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);
  const actor = pinned ?? agent;
  const effMode = input.mode === "simple" ? "simple" : "complete";
  const effVerbosity = input.verbosity ?? (effMode === "simple" ? "normal" : "verbose");

  const decision = checkMemoryAccess("write", "personal", agent, env, pinned, {
    user,
    pinnedUser,
    transport: opts?.transport,
    authenticatedActor: Boolean(pinned),
  });
  if (!decision.ok) {
    appendMemoryAudit(
      { tool: "memory_import", op: "write", decision: "deny", agent: actor, user, space: "personal", reason: decision.reason },
      env,
    );
    return { ok: false, error: decision.message };
  }

  if (!Array.isArray(input.items) || input.items.length === 0) {
    return { ok: false, error: "items debe ser un array no vacío de unidades ISyPC." };
  }

  const sourceAssistant = pinned ? pinned : normalizeAgentId(input.source_assistant, actor);
  const useSimplePreview = Boolean(input.dry_run && effMode === "simple");
  const argv = useSimplePreview
    ? [
        "personal",
        "preview",
        "--user",
        user,
        "--stdin",
        "--mode",
        "simple",
        "--source-assistant",
        sourceAssistant,
        "--max-sensitivity",
        policy.personal_max_sensitivity,
        "--verbosity",
        effVerbosity,
        "--json",
      ]
    : [
        "personal",
        "import",
        "--user",
        user,
        "--stdin",
        "--mode",
        effMode,
        "--source-assistant",
        sourceAssistant,
        "--imported-by",
        actor,
        "--max-sensitivity",
        policy.personal_max_sensitivity,
        "--verbosity",
        effVerbosity,
        "--json",
      ];
  if (!useSimplePreview) {
    if (input.batch_id?.trim()) argv.push("--batch-id", input.batch_id.trim());
    if (input.migration_id?.trim()) argv.push("--migration-id", input.migration_id.trim());
    if (input.dry_run) argv.push("--dry-run");
    if (input.approved_payload_sha256?.trim()) argv.push("--approved-payload-sha256", input.approved_payload_sha256.trim());
    if (typeof input.semantic_threshold === "number" && Number.isFinite(input.semantic_threshold)) {
      argv.push("--semantic-threshold", String(input.semantic_threshold));
    }
  }
  if (policy.personal_excluded_categories?.length) {
    argv.push("--exclude-categories", policy.personal_excluded_categories.join(","));
  }

  const stdinPayload = JSON.stringify({
    schema: "isypc.v1",
    user_id: user,
    source_assistant: sourceAssistant,
    ...(input.batch_id ? { batch_id: input.batch_id } : {}),
    ...(input.migration_id ? { migration_id: input.migration_id } : {}),
    items: input.items,
  });
  const r = runIsymem(
    argv,
    { space: "personal", agent: actor, user, author: sourceAssistant, createIfMissing: !input.dry_run, stdin: stdinPayload },
    env,
    policy,
  );

  const parsed = parseJsonSafe(r.stdout);
  const counts = (parsed?.counts as Record<string, number> | undefined) ?? {};
  appendMemoryAudit(
    {
      tool: "memory_import",
      op: "write",
      decision: "allow",
      agent: actor,
      user,
      space: "personal",
      ...(input.batch_id ? { batch_id: input.batch_id } : {}),
      mode: effMode,
      hits: counts.created ?? 0,
      ok: r.ok && parsed?.ok !== false,
      ...(input.dry_run ? { reason: "dry_run" } : {}),
      ...(!r.ok || parsed?.ok === false ? { error: String(parsed?.error ?? (r.stderr || r.stdout)) } : {}),
    },
    env,
  );

  if (!r.ok || !parsed || parsed.ok === false) {
    return {
      ok: false,
      space: "personal",
      user,
      error: String(parsed?.message ?? parsed?.error ?? (r.stderr || r.stdout || `isymem personal import exit ${r.exit_code}`)),
      ...(parsed ? { detail: parsed } : {}),
    };
  }

  return {
    ...parsed,
    space: "personal",
    agent: actor,
    trust_notice: MEMORY_TRUST_NOTICE,
  };
}

// ─── 10. memory_export (ISyPC portable export) ───────────────────────────────

export interface MemoryExportInput {
  user?: string;
  agent?: string;
  categories?: string[];
  max_sensitivity?: SensitivityLevel;
}

export function memoryExport(
  input: MemoryExportInput = {},
  rawOpts?: MemoryServiceOptions,
): Record<string, unknown> {
  const opts = mergeOpts(rawOpts);
  const env = envOf(opts);
  const policy = readMemoryPolicy(env);
  const pinned = resolvePinnedAgent(opts, env, policy);
  const pinnedUser = resolvePinnedUser(opts, env, policy);
  const agent = normalizeAgentId(input.agent, pinned ?? policy.default_agent);
  const user = normalizeUserId(input.user, pinnedUser ?? policy.default_user);
  const actor = pinned ?? agent;

  const decision = checkMemoryAccess("read", "personal", agent, env, pinned, {
    user,
    pinnedUser,
    transport: opts?.transport,
    authenticatedActor: Boolean(pinned),
  });
  if (!decision.ok) {
    appendMemoryAudit(
      { tool: "memory_export", op: "read", decision: "deny", agent: actor, user, space: "personal", reason: decision.reason },
      env,
    );
    return { ok: false, error: decision.message };
  }

  const effectiveMaxSens =
    input.max_sensitivity && sensitivityRank(input.max_sensitivity) < sensitivityRank(policy.personal_max_sensitivity)
      ? input.max_sensitivity
      : policy.personal_max_sensitivity;

  const argv = [
    "personal",
    "export",
    "--user",
    user,
    "--max-sensitivity",
    effectiveMaxSens,
    "--agent",
    actor,
    "--json",
  ];
  if (input.categories?.length) {
    argv.push("--categories", input.categories.map((c) => normalizeProject(c)).join(","));
  }
  if (policy.personal_excluded_categories?.length) {
    argv.push("--exclude-categories", policy.personal_excluded_categories.join(","));
  }

  const r = runIsymem(argv, { space: "personal", agent: actor, user, createIfMissing: false }, env, policy);
  const parsed = parseJsonSafe(r.stdout);

  if (r.ok && parsed && parsed.ok !== false && Number(parsed.count ?? 0) > 0) {
    markTainted("memory_export", `personal:${user}(${parsed.count})`, env);
  }
  appendMemoryAudit(
    {
      tool: "memory_export",
      op: "read",
      decision: "allow",
      agent: actor,
      user,
      space: "personal",
      hits: typeof parsed?.count === "number" ? parsed.count : 0,
      ok: r.ok && parsed?.ok !== false,
    },
    env,
  );

  if (!r.ok || !parsed) {
    return { ok: false, space: "personal", user, error: r.stderr || r.stdout || `isymem personal export exit ${r.exit_code}` };
  }

  return {
    ...parsed,
    space: "personal",
    agent: actor,
    trust_notice: MEMORY_TRUST_NOTICE,
  };
}
