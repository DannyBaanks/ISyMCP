// src/compose/service.ts — ISyMCP Compose Dispatch: contrato formal de delegación entre agentes.
//
// Separación estricta de responsabilidades:
//  - ISyMem conserva la especificación del compose, su historial y resultados (cero autoridad de ejecución).
//  - ISyMCP conserva el estado operativo, resolución de workspace, permisos (`agent_spawn`) y auditoría.
//  - Guardar un compose en ISyMem NUNCA autoriza ni dispara su ejecución.
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { bridgeHome } from "../codex-sessions";
import { memoryAdd, memoryShow, type MemoryServiceOptions } from "../memory/service";
import { normalizeAgentId, normalizeProject, normalizeSlug, realUserHome } from "../memory/policy";
import { checkGate } from "../permissions";
import { spawnAgentTui, type SpawnAgentResult } from "../tui-launcher";

export type ComposeDispatchState =
  | "DRAFT"
  | "PENDING_APPROVAL"
  | "DISPATCHED"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export type ComposeAuthMode = "require_operator" | "auto";
export type ComposeSessionMode = "new" | "existing";

export interface ComposeSpecRecord {
  compose_slug: string;
  project: string;
  title: string;
  space: "shared" | "agent";
  author: string;
  revision: number;
  content_sha256: string;
  bytes: number;
  created_at: string;
  updated_at: string;
}

export interface ComposeDispatchRecord {
  dispatch_id: string;
  compose_slug: string;
  project: string;
  revision: number;
  content_sha256: string;
  agent: string;
  workspace: string;
  workspace_path: string;
  session: ComposeSessionMode;
  console_id?: string;
  authorization: ComposeAuthMode;
  persist_result: boolean;
  state: ComposeDispatchState;
  reason?: string;
  task_id?: string;
  operation_id?: string;
  requested_by: string;
  approved_by?: string;
  result_summary?: string;
  commits?: string[];
  created_at: string;
  updated_at: string;
}

export interface ComposeStore {
  version: 1;
  specs: Record<string, ComposeSpecRecord>;
  dispatches: ComposeDispatchRecord[];
}

export interface ComposeServiceOptions extends MemoryServiceOptions {
  /** Override opcional del lanzador TUI para pruebas deterministas sin abrir ventanas reales. */
  spawnFn?: typeof spawnAgentTui;
  /** Override opcional del checkGate para pruebas. */
  gateFn?: typeof checkGate;
}

const VALID_AGENTS = new Set([
  "agy",
  "claude",
  "gemini",
  "codex",
  "opencode",
  "openisy",
  "isycode",
  "copilot",
  "droid",
  "kimi",
  "crush",
  "hermes",
  "openclaw",
  "grok",
]);

function envOf(opts?: ComposeServiceOptions): Record<string, string | undefined> {
  return opts?.env ?? process.env;
}

export function composeStorePath(env: Record<string, string | undefined> = process.env): string {
  return join(bridgeHome(env), "compose-dispatch.json");
}

export function composeAuditPath(env: Record<string, string | undefined> = process.env): string {
  return join(bridgeHome(env), "audit", "compose.jsonl");
}

function appendComposeAudit(entry: Record<string, unknown>, env: Record<string, string | undefined>): void {
  if (env.NODE_ENV === "test" && !env.CODEX_WEB_HTTP_HOME) return;
  try {
    const path = composeAuditPath(env);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    const row = { ts: new Date().toISOString(), ...entry };
    appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch {
    /* auditoría nunca rompe la operación */
  }
}

export function readComposeStore(env: Record<string, string | undefined> = process.env): ComposeStore {
  const path = composeStorePath(env);
  if (!existsSync(path)) return { version: 1, specs: {}, dispatches: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ComposeStore>;
    return {
      version: 1,
      specs: raw.specs && typeof raw.specs === "object" ? raw.specs : {},
      dispatches: Array.isArray(raw.dispatches) ? raw.dispatches : [],
    };
  } catch {
    return { version: 1, specs: {}, dispatches: [] };
  }
}

function writeComposeStore(store: ComposeStore, env: Record<string, string | undefined>): void {
  const home = bridgeHome(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = composeStorePath(env);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeTargetAgent(raw: string | undefined): string {
  const cleaned = normalizeAgentId(raw, "claude");
  const aliases: Record<string, string> = { claudio: "claude", antigravity: "agy" };
  const mapped = aliases[cleaned] ?? cleaned;
  if (!VALID_AGENTS.has(mapped)) {
    throw new Error(`agent inválido '${raw}': usa uno de ${[...VALID_AGENTS].join(", ")}`);
  }
  return mapped;
}

/** Resuelve un nombre o ruta de workspace de forma segura (fail-closed si no existe o contiene '..'). */
export function resolveComposeWorkspace(
  workspace: string,
  env: Record<string, string | undefined> = process.env,
): { ok: true; path: string; label: string } | { ok: false; error: string } {
  const raw = String(workspace ?? "").trim();
  if (!raw) return { ok: false, error: "workspace requerido" };
  if (raw.includes("..")) return { ok: false, error: `workspace inválido '${raw}': no se permite '..'` };

  const osHome = realUserHome(env);
  const candidates: string[] = [];

  if (isAbsolute(raw)) {
    candidates.push(resolve(raw));
  } else {
    if (env.ISYMCP_WORKSPACE_ROOT?.trim()) {
      candidates.push(join(resolve(env.ISYMCP_WORKSPACE_ROOT.trim()), raw));
    }
    candidates.push(join(osHome, "Development", "ISyCo Git", raw));
    candidates.push(join(osHome, "Development", "ISyCo", raw));
    candidates.push(join(osHome, "Development", raw));
    if (raw.toLowerCase() === "isyco") {
      candidates.push(join(osHome, "Development", "ISyCo"));
    }
  }

  for (const cand of candidates) {
    try {
      if (existsSync(cand) && statSync(cand).isDirectory()) {
        return { ok: true, path: cand, label: basename(cand) };
      }
    } catch {
      /* seguir con siguiente candidato */
    }
  }
  return {
    ok: false,
    error: `workspace '${raw}' no encontrado en disco (buscado en: ${candidates.slice(0, 3).join(", ")}).`,
  };
}

// ─── 1. compose.save ─────────────────────────────────────────────────────────

export interface ComposeSaveInput {
  project: string;
  compose_slug: string;
  title?: string;
  summary?: string;
  body: string;
  space?: "shared" | "agent";
  author?: string;
  agent?: string;
  source?: string;
}

export function composeSave(input: ComposeSaveInput, opts?: ComposeServiceOptions): Record<string, unknown> {
  const env = envOf(opts);
  const project = normalizeProject(input.project);
  const slug = normalizeSlug(input.compose_slug);
  const body = String(input.body ?? "").trim();
  if (!body) return { ok: false, error: "body requerido para guardar un compose" };

  const space: "shared" | "agent" = input.space === "agent" ? "agent" : "shared";
  const author = normalizeAgentId(input.author ?? input.agent, opts?.pinnedAgent ?? "chatgpt");
  const title = String(input.title ?? slug).trim();
  const desc = String(input.summary ?? `Compose spec ${slug} (${project})`).trim().slice(0, 180);

  const store = readComposeStore(env);
  const prev = store.specs[slug];
  const nextRevision = prev ? prev.revision + 1 : 1;
  const contentSha = sha256Hex(body);
  const now = new Date().toISOString();

  // Persistir la especificación en ISyMem (con cero autoridad de ejecución)
  const memRes = memoryAdd(
    {
      space,
      agent: author,
      author,
      project,
      slug,
      name: `${title} (rev ${nextRevision})`,
      desc,
      type: "project",
      body: `<!-- isymcp:compose slug=${slug} project=${project} rev=${nextRevision} sha256=${contentSha} -->\n\n${body}`,
      evidence: "observed",
      source: input.source ?? `compose.save:${author}:rev${nextRevision}`,
    },
    opts,
  );

  if (memRes.ok === false) {
    appendComposeAudit({ action: "compose.save", ok: false, slug, project, author, error: memRes.error }, env);
    return { ok: false, error: memRes.error ?? "No se pudo guardar el compose en ISyMem" };
  }

  const spec: ComposeSpecRecord = {
    compose_slug: slug,
    project,
    title,
    space,
    author,
    revision: nextRevision,
    content_sha256: contentSha,
    bytes: Buffer.byteLength(body, "utf8"),
    created_at: prev?.created_at ?? now,
    updated_at: now,
  };
  store.specs[slug] = spec;
  writeComposeStore(store, env);

  appendComposeAudit(
    { action: "compose.save", ok: true, slug, project, revision: nextRevision, sha256: contentSha, author, space },
    env,
  );

  return {
    ok: true,
    action: "compose.save",
    state: "DRAFT",
    executed: false,
    note: "Compose guardado en ISyMem. Guardar una especificación nunca autoriza ni dispara su ejecución.",
    spec,
  };
}

// ─── 2. compose.dispatch ─────────────────────────────────────────────────────

export interface ComposeDispatchInput {
  project: string;
  compose_slug: string;
  revision?: number;
  agent: string;
  workspace: string;
  session?: ComposeSessionMode;
  console_id?: string;
  authorization?: ComposeAuthMode;
  persist_result?: boolean;
  dry_run?: boolean;
  mode?: "plan" | "auto" | "accept-edits";
  terminal?: "auto" | "gui" | "tmux";
  requested_by?: string;
}

function buildAgentDispatchPrompt(rec: ComposeDispatchRecord, composeContent: string): string {
  const trimmed = composeContent.length > 14000 ? `${composeContent.slice(0, 14000)}\n\n...[truncado; lee completo con: isymem show ${rec.compose_slug}]` : composeContent;
  return [
    `[ISyMCP Compose Dispatch · ${rec.dispatch_id}]`,
    `Proyecto: ${rec.project} · Compose: ${rec.compose_slug} (rev ${rec.revision}) · SHA-256: ${rec.content_sha256.slice(0, 16)}`,
    `Workspace: ${rec.workspace_path} · Solicitado por: ${rec.requested_by}`,
    rec.persist_result
      ? `Al terminar, registra resultados/commits/evidencia en ISyMem enlazados a [[${rec.compose_slug}]] (o vía compose.complete dispatch_id=${rec.dispatch_id}).`
      : "",
    "",
    trimmed,
  ]
    .filter((l) => l !== "")
    .join("\n");
}

async function executeDispatchRecord(
  rec: ComposeDispatchRecord,
  composeContent: string,
  opts: ComposeServiceOptions | undefined,
  extra: { mode?: "plan" | "auto" | "accept-edits"; terminal?: "auto" | "gui" | "tmux" },
): Promise<{ ok: boolean; spawn?: SpawnAgentResult; error?: string }> {
  const spawn = opts?.spawnFn ?? spawnAgentTui;
  const prompt = buildAgentDispatchPrompt(rec, composeContent);
  const taskId = rec.task_id ?? `compose-${rec.dispatch_id}`;
  const operationId = rec.operation_id ?? `op-${rec.compose_slug}-r${rec.revision}`;

  const res = await spawn({
    agent: rec.agent,
    prompt,
    cwd: rec.workspace_path,
    title: `Compose: ${rec.compose_slug} (${rec.agent})`,
    mode: extra.mode ?? "auto",
    terminalPreference: extra.terminal ?? "auto",
    dangerouslySkipPermissions: false,
    includeMonitorHint: true,
    taskId,
    operationId,
  });

  if (!res.ok) {
    return { ok: false, spawn: res, error: res.error ?? "spawnAgentTui falló" };
  }
  rec.task_id = taskId;
  rec.operation_id = operationId;
  return { ok: true, spawn: res };
}

export async function composeDispatch(
  input: ComposeDispatchInput,
  opts?: ComposeServiceOptions,
): Promise<Record<string, unknown>> {
  const env = envOf(opts);
  const project = normalizeProject(input.project);
  const slug = normalizeSlug(input.compose_slug);
  const agent = normalizeTargetAgent(input.agent);
  const session: ComposeSessionMode = input.session === "existing" ? "existing" : "new";
  const authorization: ComposeAuthMode = input.authorization === "auto" ? "auto" : "require_operator";
  const persistResult = input.persist_result !== false;
  const dryRun = input.dry_run === true;
  const requestedBy = normalizeAgentId(input.requested_by, opts?.pinnedAgent ?? "chatgpt");

  // 1. Resolver workspace de forma segura (fail-closed)
  const ws = resolveComposeWorkspace(input.workspace, env);
  if (!ws.ok) {
    appendComposeAudit({ action: "compose.dispatch", ok: false, slug, project, agent, workspace: input.workspace, reason: "workspace_not_found" }, env);
    return { ok: false, error: ws.error };
  }

  // 2. Recuperar el compose exacto desde ISyMem + validar revisión si existe en el catálogo
  const store = readComposeStore(env);
  const spec = store.specs[slug];
  if (spec && input.revision !== undefined && input.revision !== spec.revision) {
    return {
      ok: false,
      error: `Revisión solicitada (${input.revision}) no coincide con la revisión actual de '${slug}' (${spec.revision}).`,
    };
  }

  const shown = memoryShow({ slug, space: spec?.space ?? "all", agent: requestedBy }, opts);
  if (shown.ok === false || !Array.isArray(shown.matches) || shown.matches.length === 0) {
    appendComposeAudit({ action: "compose.dispatch", ok: false, slug, project, agent, reason: "compose_not_found" }, env);
    return {
      ok: false,
      error: `Compose '${slug}' no encontrado en ISyMem. Guárdalo primero con compose.save o memory_add.`,
    };
  }
  const match = shown.matches[0] as { content: string };
  const composeContent = match.content;
  const revision = spec?.revision ?? input.revision ?? 1;
  const contentSha = spec?.content_sha256 ?? sha256Hex(composeContent);

  const now = new Date().toISOString();
  const dispatchId = `dsp-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const record: ComposeDispatchRecord = {
    dispatch_id: dispatchId,
    compose_slug: slug,
    project,
    revision,
    content_sha256: contentSha,
    agent,
    workspace: input.workspace,
    workspace_path: ws.path,
    session,
    ...(input.console_id ? { console_id: String(input.console_id) } : {}),
    authorization,
    persist_result: persistResult,
    state: "PENDING_APPROVAL",
    requested_by: requestedBy,
    created_at: now,
    updated_at: now,
  };

  // 3. Evaluar autoridad de ejecución (fail-closed: nunca ejecuta sin permiso explícito)
  if (dryRun) {
    record.reason = "dry_run";
    appendComposeAudit({ action: "compose.dispatch", ok: true, dry_run: true, dispatch_id: dispatchId, slug, agent, workspace: ws.path }, env);
    return {
      ok: true,
      executed: false,
      dry_run: true,
      dispatch: record,
      approve_command: `isymcp compose approve ${dispatchId}`,
    };
  }

  if (authorization === "require_operator") {
    record.reason = "awaiting_operator_approval";
    store.dispatches.push(record);
    writeComposeStore(store, env);
    appendComposeAudit({ action: "compose.dispatch", ok: true, state: "PENDING_APPROVAL", dispatch_id: dispatchId, slug, agent, workspace: ws.path }, env);
    return {
      ok: true,
      executed: false,
      state: "PENDING_APPROVAL",
      dispatch: record,
      approve_command: `isymcp compose approve ${dispatchId}`,
      note: "Compose encolado como pendiente. El operador debe aprobar con `isymcp compose approve` para lanzar el agente.",
    };
  }

  // authorization === "auto": verificar gate vivo agent_spawn
  const gateCheck = opts?.gateFn ?? checkGate;
  const gate = gateCheck("agent_spawn", "compose.dispatch", { agent, cwd: ws.path, compose_slug: slug, dispatch_id: dispatchId });
  if (!gate.ok) {
    record.reason = "agent_spawn_disabled";
    store.dispatches.push(record);
    writeComposeStore(store, env);
    appendComposeAudit({ action: "compose.dispatch", ok: true, state: "PENDING_APPROVAL", reason: "agent_spawn_disabled", dispatch_id: dispatchId, slug, agent }, env);
    return {
      ok: true,
      executed: false,
      state: "PENDING_APPROVAL",
      dispatch: record,
      approve_command: `isymcp compose approve ${dispatchId}`,
      note: `Permiso agent_spawn deshabilitado (${gate.message}). El compose quedó guardado como pendiente sin ejecutar.`,
    };
  }

  // Gate autorizado -> despachar al agente seleccionado
  const execRes = await executeDispatchRecord(record, composeContent, opts, { mode: input.mode, terminal: input.terminal });
  if (!execRes.ok) {
    record.state = "FAILED";
    record.reason = execRes.error;
    record.updated_at = new Date().toISOString();
    store.dispatches.push(record);
    writeComposeStore(store, env);
    appendComposeAudit({ action: "compose.dispatch", ok: false, state: "FAILED", dispatch_id: dispatchId, slug, agent, error: execRes.error }, env);
    return { ok: false, executed: false, state: "FAILED", dispatch: record, error: execRes.error };
  }

  record.state = "DISPATCHED";
  record.approved_by = "policy:auto";
  record.reason = "dispatched_auto";
  record.updated_at = new Date().toISOString();
  store.dispatches.push(record);
  writeComposeStore(store, env);
  appendComposeAudit({ action: "compose.dispatch", ok: true, state: "DISPATCHED", dispatch_id: dispatchId, slug, agent, workspace: ws.path }, env);

  return {
    ok: true,
    executed: true,
    state: "DISPATCHED",
    dispatch: record,
    spawn: execRes.spawn,
  };
}

// ─── 3. compose.approve (operador aprueba un dispatch pendiente) ─────────────

export async function composeApprove(
  input: { dispatch_id: string; approved_by?: string; mode?: "plan" | "auto" | "accept-edits"; terminal?: "auto" | "gui" | "tmux" },
  opts?: ComposeServiceOptions,
): Promise<Record<string, unknown>> {
  const env = envOf(opts);
  const store = readComposeStore(env);
  const rec = store.dispatches.find((d) => d.dispatch_id === input.dispatch_id);
  if (!rec) return { ok: false, error: `dispatch_id '${input.dispatch_id}' no encontrado.` };
  if (rec.state !== "PENDING_APPROVAL") {
    return { ok: false, error: `dispatch '${rec.dispatch_id}' está en estado '${rec.state}', no en PENDING_APPROVAL.` };
  }

  const shown = memoryShow({ slug: rec.compose_slug, space: "all", agent: rec.requested_by }, opts);
  if (shown.ok === false || !Array.isArray(shown.matches) || shown.matches.length === 0) {
    return { ok: false, error: `Compose '${rec.compose_slug}' ya no existe en ISyMem.` };
  }
  const composeContent = (shown.matches[0] as { content: string }).content;

  const execRes = await executeDispatchRecord(rec, composeContent, opts, { mode: input.mode, terminal: input.terminal });
  if (!execRes.ok) {
    rec.state = "FAILED";
    rec.reason = execRes.error;
    rec.updated_at = new Date().toISOString();
    writeComposeStore(store, env);
    appendComposeAudit({ action: "compose.approve", ok: false, dispatch_id: rec.dispatch_id, error: execRes.error }, env);
    return { ok: false, dispatch: rec, error: execRes.error };
  }

  rec.state = "DISPATCHED";
  rec.approved_by = input.approved_by ?? "operator";
  rec.reason = "operator_approved";
  rec.updated_at = new Date().toISOString();
  writeComposeStore(store, env);
  appendComposeAudit({ action: "compose.approve", ok: true, dispatch_id: rec.dispatch_id, agent: rec.agent, approved_by: rec.approved_by }, env);

  return { ok: true, executed: true, state: "DISPATCHED", dispatch: rec, spawn: execRes.spawn };
}

// ─── 4. compose.list / compose.status / compose.complete / compose.cancel ────

export function composeList(
  input: { project?: string; agent?: string; state?: ComposeDispatchState; limit?: number } = {},
  opts?: ComposeServiceOptions,
): Record<string, unknown> {
  const env = envOf(opts);
  const store = readComposeStore(env);
  const proj = input.project?.trim().toLowerCase();
  const ag = input.agent?.trim().toLowerCase();
  const st = input.state;
  const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));

  const specs = Object.values(store.specs)
    .filter((s) => (!proj || s.project === proj))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));

  const dispatches = store.dispatches
    .filter((d) => (!proj || d.project === proj) && (!ag || d.agent === ag) && (!st || d.state === st))
    .slice(-limit)
    .reverse();

  return {
    ok: true,
    specs_count: specs.length,
    dispatches_count: dispatches.length,
    specs,
    dispatches,
  };
}

export function composeComplete(
  input: {
    dispatch_id: string;
    status?: "COMPLETED" | "FAILED" | "CANCELLED";
    result_summary: string;
    commits?: string[];
    agent?: string;
  },
  opts?: ComposeServiceOptions,
): Record<string, unknown> {
  const env = envOf(opts);
  const store = readComposeStore(env);
  const rec = store.dispatches.find((d) => d.dispatch_id === input.dispatch_id);
  if (!rec) return { ok: false, error: `dispatch_id '${input.dispatch_id}' no encontrado.` };

  const finalState = input.status ?? "COMPLETED";
  rec.state = finalState;
  rec.result_summary = String(input.result_summary ?? "").trim();
  if (Array.isArray(input.commits)) rec.commits = input.commits.map(String);
  rec.updated_at = new Date().toISOString();
  writeComposeStore(store, env);

  let persistedAnchor: Record<string, unknown> | undefined;
  if (rec.persist_result && rec.result_summary) {
    const commitTag = rec.commits?.length ? ` (commits: ${rec.commits.join(", ")})` : "";
    persistedAnchor = memoryAdd(
      {
        space: "shared",
        agent: input.agent ?? rec.agent,
        author: input.agent ?? rec.agent,
        project: rec.project,
        kind: finalState === "FAILED" ? "fail" : "state",
        text: `Compose ${rec.compose_slug} rev ${rec.revision} [${finalState}] por ${rec.agent}: ${rec.result_summary}${commitTag}`,
        link: rec.compose_slug,
        evidence: "observed",
        source: `compose.complete:${rec.dispatch_id}`,
      },
      opts,
    );
  }

  appendComposeAudit(
    { action: "compose.complete", ok: true, dispatch_id: rec.dispatch_id, state: finalState, agent: rec.agent },
    env,
  );

  return {
    ok: true,
    dispatch: rec,
    ...(persistedAnchor ? { persisted_result: persistedAnchor } : {}),
  };
}
