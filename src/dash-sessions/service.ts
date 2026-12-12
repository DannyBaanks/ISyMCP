// src/dash-sessions/service.ts — Sesiones de claude-dash y agy-dash vistas desde ISyMCP.
//
// Lista las sesiones de los dos dashboards (`claude-dash status --json`, `agy-dash status --json`)
// con un id estable `<dash>:<uuid>` y entrega mensajes a una sesión viva pegándolos en su panel
// tmux. El panel se localiza por el tty del proceso del agente (lo dan los dos dashboards), en
// cualquier servidor tmux del usuario: el del dash, el de las consolas de ISyMCP o uno propio.
// Sin shell: argv directo; el texto viaja por stdin a `tmux load-buffer`.
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type DashName = "claude" | "agy";
export const DASHES: DashName[] = ["claude", "agy"];

export type DashStatus = "busy" | "background" | "idle" | "saved" | "hibernated" | "unknown";

const STATUS_LABEL: Record<DashStatus, string> = {
  busy: "En tarea",
  background: "Tarea en 2º plano",
  idle: "Libre",
  saved: "Guardado",
  hibernated: "Hibernado",
  unknown: "Desconocido",
};

export interface DashSession {
  /** Id estable para dash_send: `<dash>:<uuid>`. No cambia al hibernar, guardar o reanudar. */
  id: string;
  dash: DashName;
  session_id: string;
  short_id: string;
  /** Estado tal cual lo da el dashboard (BUSY, IDLE, SAVED, RUNNING, BG-TASK...). */
  state: string;
  status: DashStatus;
  label: string;
  title: string;
  cwd: string;
  age: string;
  updated_at: string | null;
  ctx_pct: number | null;
  ram_mb: number | null;
  pid: number | null;
  tty: string | null;
  location: string | null;
  /** true si hay un panel tmux vivo con su tty: dash_send puede entregarle mensajes. */
  deliverable: boolean;
  why_not_deliverable?: string;
}

export interface Pane {
  socket: string;
  pane_id: string;
}

export interface RunResult {
  code: number;
  out: string;
  err: string;
}
export type Runner = (argv: string[], opts?: { stdin?: string; timeoutMs?: number }) => RunResult;

export interface DashDeps {
  run?: Runner;
  /** Rutas de los sockets tmux del usuario. */
  sockets?: () => string[];
  env?: Record<string, string | undefined>;
  now?: () => number;
  sleep?: (ms: number) => void;
}

const MAX_TEXT = 32_000;
const STATUS_TIMEOUT_MS = 20_000;

export const defaultRunner: Runner = (argv, opts = {}) => {
  try {
    const r = Bun.spawnSync(argv, {
      stdin: opts.stdin === undefined ? "ignore" : new TextEncoder().encode(opts.stdin),
      stdout: "pipe",
      stderr: "pipe",
      timeout: opts.timeoutMs ?? 5_000,
    });
    const dec = new TextDecoder();
    return {
      code: r.exitCode ?? 1,
      out: r.stdout ? dec.decode(r.stdout) : "",
      err: r.stderr ? dec.decode(r.stderr).slice(0, 400) : "",
    };
  } catch (e) {
    return { code: 127, out: "", err: (e as Error).message };
  }
};

/** Sockets tmux del usuario: `$TMUX_TMPDIR/tmux-<uid>/*` (por defecto /tmp). */
export function userTmuxSockets(env: Record<string, string | undefined> = process.env): string[] {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const base = join(env.TMUX_TMPDIR || "/tmp", `tmux-${uid}`);
  try {
    return readdirSync(base)
      .map((n) => join(base, n))
      .filter((p) => {
        try {
          return statSync(p).isSocket();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

function dashBinary(dash: DashName, env: Record<string, string | undefined>): string {
  const override = dash === "claude" ? env.ISYMCP_CLAUDE_DASH_BIN : env.ISYMCP_AGY_DASH_BIN;
  if (override?.trim()) return override.trim();
  const name = dash === "claude" ? "claude-dash" : "agy-dash";
  const onPath = typeof Bun !== "undefined" ? Bun.which(name, { PATH: env.PATH ?? "" }) : null;
  if (onPath) return onPath;
  const local = join(env.HOME || homedir(), ".local", "bin", name);
  return existsSync(local) ? local : name;
}

export function normalizeStatus(state: string): DashStatus {
  switch (state.toUpperCase()) {
    case "BUSY":
    case "RUNNING":
      return "busy";
    case "BG-TASK":
      return "background";
    case "IDLE":
      return "idle";
    case "SAVED":
      return "saved";
    case "HIBERNATED":
      return "hibernated";
    default:
      return "unknown";
  }
}

export function ageString(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function cleanTty(tty: unknown): string | null {
  if (typeof tty !== "string") return null;
  const t = tty.trim().replace(/^\/dev\//, "");
  return t && t !== "?" ? t : null;
}

/** Fila del JSON de un dashboard → sesión normalizada (sin decidir aún si es entregable). */
export function normalizeRow(dash: DashName, row: Record<string, any>, nowMs: number): DashSession | null {
  const sid = typeof row.session_id === "string" ? row.session_id.trim() : "";
  if (!sid) return null;
  const state = String(row.state ?? "UNKNOWN");
  const status = normalizeStatus(state);
  const pid = typeof row.pid === "number" && row.pid > 0 ? row.pid : null;
  const ts = typeof row.last_modified_ts === "number" && row.last_modified_ts > 0 ? row.last_modified_ts : null;
  const age = typeof row.age === "string" && row.age ? row.age : ts ? ageString(nowMs / 1000 - ts) : "?";
  return {
    id: `${dash}:${sid}`,
    dash,
    session_id: sid,
    short_id: sid.slice(0, 8),
    state,
    status,
    label: STATUS_LABEL[status],
    title: String(row.title ?? "").trim() || sid.slice(0, 8),
    cwd: String(row.cwd ?? ""),
    age,
    updated_at: ts ? new Date(ts * 1000).toISOString() : null,
    ctx_pct: typeof row.ctx_pct === "number" ? row.ctx_pct : null,
    ram_mb: typeof row.ram_mb === "number" && row.ram_mb > 0 ? row.ram_mb : null,
    pid,
    tty: pid ? cleanTty(row.tty) : null,
    location: typeof row.location === "string" ? row.location : null,
    deliverable: false,
  };
}

/** tty → panel tmux vivo, en todos los servidores tmux del usuario. */
export function paneMap(deps: DashDeps = {}): Map<string, Pane> {
  const run = deps.run ?? defaultRunner;
  const sockets = (deps.sockets ?? (() => userTmuxSockets(deps.env ?? process.env)))();
  const map = new Map<string, Pane>();
  for (const socket of sockets) {
    const r = run(["tmux", "-S", socket, "list-panes", "-a", "-F", "#{pane_id}\t#{pane_tty}\t#{pane_dead}"]);
    if (r.code !== 0) continue; // servidor muerto o socket huérfano
    for (const line of r.out.split("\n")) {
      const [paneId, tty, dead] = line.split("\t");
      const t = cleanTty(tty);
      if (!paneId || !t || dead === "1" || map.has(t)) continue;
      map.set(t, { socket, pane_id: paneId });
    }
  }
  return map;
}

export interface ListResult {
  sessions: DashSession[];
  sources: Record<DashName, { ok: boolean; count: number; error?: string }>;
}

function readDash(dash: DashName, limit: number, deps: DashDeps): { rows: Record<string, any>[]; error?: string } {
  const run = deps.run ?? defaultRunner;
  const env = deps.env ?? process.env;
  const r = run([dashBinary(dash, env), "status", "--json", "--limit", String(limit)], { timeoutMs: STATUS_TIMEOUT_MS });
  if (r.code !== 0) return { rows: [], error: `exit ${r.code}: ${(r.err || r.out).trim().slice(0, 200)}` };
  try {
    const data = JSON.parse(r.out);
    const rows = Array.isArray(data?.sessions) ? data.sessions : null;
    if (!rows) return { rows: [], error: "json sin 'sessions'" };
    return { rows };
  } catch {
    // agy-dash sin --json (versión anterior) imprime la tabla: no es JSON
    return { rows: [], error: "salida no es JSON (¿versión sin `status --json`?)" };
  }
}

export interface ListOptions {
  dash?: DashName | "all";
  limit?: number;
  include_saved?: boolean;
}

export function listDashSessions(opts: ListOptions = {}, deps: DashDeps = {}): ListResult {
  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 40)));
  const nowMs = (deps.now ?? Date.now)();
  const which = !opts.dash || opts.dash === "all" ? DASHES : [opts.dash];
  const sources = {} as ListResult["sources"];
  let sessions: DashSession[] = [];
  for (const dash of DASHES) {
    if (!which.includes(dash)) continue;
    const { rows, error } = readDash(dash, limit, deps);
    const norm = rows.map((r) => normalizeRow(dash, r, nowMs)).filter((s): s is DashSession => s !== null);
    sources[dash] = error ? { ok: false, count: 0, error } : { ok: true, count: norm.length };
    sessions.push(...norm);
  }
  const panes = sessions.some((s) => s.tty) ? paneMap(deps) : new Map<string, Pane>();
  for (const s of sessions) {
    if (!s.pid) s.why_not_deliverable = "no está viva (guardada/hibernada): ábrela primero";
    else if (!s.tty) s.why_not_deliverable = "sin tty conocido";
    else if (!panes.has(s.tty)) s.why_not_deliverable = "no corre dentro de tmux";
    else s.deliverable = true;
  }
  if (opts.include_saved === false) sessions = sessions.filter((s) => s.pid !== null);
  // Vivas primero (en tarea antes que libres), luego el orden de cada dashboard (más reciente primero).
  const rank = (s: DashSession) => (s.pid ? (s.status === "busy" || s.status === "background" ? 0 : 1) : 2);
  sessions = sessions.map((s, i) => ({ s, i })).sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i).map(({ s }) => s);
  return { sessions, sources };
}

/** Resuelve `claude:<uuid>`, `agy:<prefijo>`, `<uuid>` o `<prefijo>` (≥6 hex) a UNA sesión. */
export function resolveSession(id: string, sessions: DashSession[]): { session?: DashSession; error?: string } {
  const raw = id.trim();
  const m = raw.match(/^(claude|agy):(.+)$/i);
  const dash = m ? (m[1].toLowerCase() as DashName) : null;
  const key = (m ? m[2] : raw).trim().toLowerCase();
  if (key.length < 6) return { error: "id demasiado corto: usa el id de dash_sessions (ej. claude:9b532f6d)" };
  const pool = sessions.filter((s) => !dash || s.dash === dash);
  const exact = pool.filter((s) => s.session_id.toLowerCase() === key);
  if (exact.length === 1) return { session: exact[0] };
  const pref = pool.filter((s) => s.session_id.toLowerCase().startsWith(key));
  if (pref.length === 1) return { session: pref[0] };
  if (pref.length > 1) return { error: `id ambiguo: ${pref.map((s) => s.id).join(", ")}` };
  return { error: `session_not_found: ${raw}` };
}

export interface SendOptions {
  id: string;
  text: string;
  submit?: boolean;
}

export interface SendResult {
  delivered: boolean;
  reason: string;
  id?: string;
  title?: string;
  state?: string;
  status?: DashStatus;
  pane?: Pane;
  submit?: boolean;
  note?: string;
}

/** Pega `text` en el panel de la sesión (bracketed paste: multilínea = UN mensaje) y pulsa Enter. */
export function sendToDashSession(opts: SendOptions, deps: DashDeps = {}): SendResult {
  const text = String(opts.text ?? "");
  if (!text.trim()) return { delivered: false, reason: "text_required" };
  if (text.length > MAX_TEXT) return { delivered: false, reason: `text_too_long: ${text.length} > ${MAX_TEXT}` };
  const listed = listDashSessions({ limit: 100 }, deps);
  const { session, error } = resolveSession(String(opts.id ?? ""), listed.sessions);
  if (!session) return { delivered: false, reason: error ?? "session_not_found" };
  const base = { id: session.id, title: session.title, state: session.state, status: session.status };
  if (!session.pid) return { ...base, delivered: false, reason: `session_not_live: ${session.state}` };
  if (!session.tty) return { ...base, delivered: false, reason: "session_without_tty" };
  const pane = paneMap(deps).get(session.tty);
  if (!pane) return { ...base, delivered: false, reason: `no_tmux_pane: ${session.tty} no corre dentro de tmux` };

  const submit = opts.submit !== false;
  const pasted = pasteToPane(pane, text, { submit, buffer: `isymcp-dash-${session.short_id}` }, deps);
  if (!pasted.ok) return { ...base, pane, delivered: false, reason: pasted.reason };
  return {
    ...base,
    pane,
    submit,
    delivered: true,
    reason: submit ? "pasted_and_submitted" : "pasted_without_enter",
    note: session.status === "busy" || session.status === "background"
      ? "la sesión estaba trabajando: el mensaje queda en su cola de entrada"
      : undefined,
  };
}

/**
 * Pega `text` en un panel tmux como un solo mensaje (bracketed paste) y, si `submit`, pulsa Enter.
 * Sin shell: el texto viaja por stdin a `tmux load-buffer`. Compartido por dash_send y ask_reply.
 */
export function pasteToPane(
  pane: { socket: string; pane_id: string },
  text: string,
  opts: { submit?: boolean; buffer: string },
  deps: DashDeps = {},
): { ok: true; reason: string } | { ok: false; reason: string } {
  const run = deps.run ?? defaultRunner;
  const tmux = ["tmux", "-S", pane.socket];
  const load = run([...tmux, "load-buffer", "-b", opts.buffer, "-"], { stdin: text });
  if (load.code !== 0) return { ok: false, reason: `tmux_load_failed: ${load.err}` };
  const paste = run([...tmux, "paste-buffer", "-p", "-d", "-b", opts.buffer, "-t", pane.pane_id]);
  if (paste.code !== 0) return { ok: false, reason: `tmux_paste_failed: ${paste.err}` };
  if (opts.submit !== false) {
    // Deja que la TUI termine de procesar el pegado antes del Enter.
    (deps.sleep ?? ((ms: number) => Bun.sleepSync(ms)))(150);
    const enter = run([...tmux, "send-keys", "-t", pane.pane_id, "Enter"]);
    if (enter.code !== 0) return { ok: false, reason: `tmux_enter_failed: ${enter.err}` };
  }
  return { ok: true, reason: opts.submit !== false ? "pasted_and_submitted" : "pasted_without_enter" };
}
