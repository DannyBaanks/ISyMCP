// src/permissions.ts — Permisos del operador para lo que ejecuta código en el host.
//
// Dos capacidades, CERRADAS por defecto (fail-closed):
//   host_shell   shell_exec / shell.exec: bash en el host sin sandbox.
//   agent_spawn  abrir consolas de agentes (spawn_agy_tui, spawn_agent_tui, tui.spawn) y pegarles
//                tareas (monitor.submit + console_id). Un agente con prompt = ejecutar código.
//
// Se habilitan por cualquiera de estas vías (todas del operador, nunca del modelo):
//   1. Variable de entorno del proceso: ISYMCP_ALLOW_HOST_SHELL=1 / ISYMCP_ALLOW_AGENT_SPAWN=1.
//   2. ~/.codex-web-http/permissions.json (0600), escrito por `isymcp allow ...`. Se lee en CADA llamada:
//      encender/apagar no requiere reiniciar el server ni el túnel. Caduca solo (`<cap>_until`):
//      por defecto DEFAULT_TTL_MS; `--forever` lo deja sin caducidad a propósito.
//   3. Un OperatorGrant de un solo uso del Control Center (runWithOperatorAuthorization).
//   4. Un permiso de un solo uso del CLI (`isymcp allow once shell|agents`): sirve para UNA llamada
//      (o --uses N) y caduca en ONCE_DEFAULT_TTL_MS si nadie lo usa.
//
// Contaminación (src/taint.ts): si el modelo ya leyó contenido externo por una herramienta de ISyMCP,
// las vías 1 y 2 dejan de bastar; solo pasan 3 y 4, una decisión del operador por cada uso.
//
// Por qué: el modelo puede leer contenido externo (webs, repos, issues) con instrucciones escondidas.
// Lo que ejecuta código queda detrás de una decisión explícita del operador.
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { bridgeHome } from "./codex-sessions";
import { activeTaint, currentTaintScope, describeTaint, taintGateEnabled } from "./taint";
import { adminEnabled } from "./admin/state";

export type Capability = "host_shell" | "agent_spawn";
export const CAPABILITIES: Capability[] = ["host_shell", "agent_spawn"];

const ENV_VAR: Record<Capability, string> = {
  host_shell: "ISYMCP_ALLOW_HOST_SHELL",
  agent_spawn: "ISYMCP_ALLOW_AGENT_SPAWN",
};

export function capabilityEnvVar(cap: Capability): string {
  return ENV_VAR[cap];
}

const operatorAuth = new AsyncLocalStorage<{ authorized: true }>();

/** Marca el contexto async actual como autorizado por un OperatorGrant ya consumido. */
export function runWithOperatorAuthorization<T>(fn: () => T): T {
  return operatorAuth.run({ authorized: true }, fn);
}

export function permissionsPath(env: Record<string, string | undefined> = process.env): string {
  return join(bridgeHome(env), "permissions.json");
}

interface PermissionsFile {
  host_shell?: boolean;
  agent_spawn?: boolean;
  /** ISO: hasta cuándo vale el permiso del archivo; ausente = sin caducidad. */
  host_shell_until?: string;
  agent_spawn_until?: string;
  updated_at?: string;
}

/** Duración por defecto de `isymcp allow <cap> on` (sin --for ni --forever). */
export const DEFAULT_TTL_MS = 12 * 3600_000;
/** Máximo para --for: más que eso es --forever, y debe pedirse a propósito. */
export const MAX_TTL_MS = 24 * 3600_000;

/** "30m", "2h", "1d", "90s" -> ms; null si no se entiende. */
export function parseDuration(raw: string | undefined): number | null {
  const m = String(raw ?? "").trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = { s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 }[m[2]!.toLowerCase() as "s" | "m" | "h" | "d"];
  const ms = Math.round(n * unit);
  return ms > 0 ? ms : null;
}

export interface FileGrant {
  on: boolean;
  until: string | null;
  expired: boolean;
}

/** Estado del permiso en el archivo, con caducidad aplicada. */
export function fileGrant(cap: Capability, env: Record<string, string | undefined> = process.env, now = Date.now()): FileGrant {
  const data = readFile(env);
  const until = typeof data[`${cap}_until`] === "string" ? (data[`${cap}_until`] as string) : null;
  const untilMs = until ? Date.parse(until) : NaN;
  // Una fecha ilegible cuenta como caducada: cerrado.
  const expired = until !== null && (!Number.isFinite(untilMs) || untilMs <= now);
  return { on: data[cap] === true && !expired, until, expired: data[cap] === true && expired };
}

function readFile(env: Record<string, string | undefined>): PermissionsFile {
  const path = permissionsPath(env);
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {}; // ilegible = cerrado
  }
}

export type PermissionSource = "env" | "file" | "operator_grant" | "mission" | "once" | "admin" | null;

/** Quién habilita la capacidad ahora mismo (null = cerrada). Solo `true` literal cuenta. */
export function permissionSource(cap: Capability, env: Record<string, string | undefined> = process.env): PermissionSource {
  if (adminEnabled()) return "admin";
  if (env[ENV_VAR[cap]] === "1") return "env";
  if (fileGrant(cap, env).on) return "file";
  if (operatorAuth.getStore()?.authorized === true) return "operator_grant";
  return null;
}

export function permissionEnabled(cap: Capability, env: Record<string, string | undefined> = process.env): boolean {
  return permissionSource(cap, env) !== null;
}

/**
 * Enciende/apaga en el archivo. `ttlMs`: undefined = DEFAULT_TTL_MS; null = sin caducidad (--forever).
 * Apagar borra la caducidad.
 */
export function setPermission(
  cap: Capability,
  on: boolean,
  env: Record<string, string | undefined> = process.env,
  ttlMs?: number | null,
): PermissionsFile {
  const home = bridgeHome(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const next: PermissionsFile = { ...readFile(env), [cap]: on, updated_at: new Date().toISOString() };
  const ttl = ttlMs === undefined ? DEFAULT_TTL_MS : ttlMs;
  if (on && ttl !== null) next[`${cap}_until`] = new Date(Date.now() + ttl).toISOString();
  else delete next[`${cap}_until`];
  const path = permissionsPath(env);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
  return next;
}

export function deniedMessage(cap: Capability): string {
  const what = cap === "host_shell" ? "shell_exec ejecuta en el host sin sandbox" : "abrir o escribir en consolas de agentes ejecuta código en el host";
  const allow = cap === "host_shell" ? "shell" : "agents";
  return `DENIED: ${what}; el operador lo habilita con \`isymcp allow ${allow} on\` (o ${ENV_VAR[cap]}=1)`;
}

// ─── Permisos de un solo uso (`isymcp allow once`) ──────────────────────────

/** Si nadie lo usa, un permiso de un solo uso caduca en esto. */
export const ONCE_DEFAULT_TTL_MS = 10 * 60_000;
export const ONCE_MAX_TTL_MS = 3600_000;
export const ONCE_MAX_USES = 10;

export interface OnceGrant {
  cap: Capability;
  uses: number;
  until: string;
  created_at: string;
}

function grantsDir(env: Record<string, string | undefined>): string {
  return join(bridgeHome(env), "grants");
}

/** Crea un permiso de un solo uso (o `uses` usos) para `cap`. Solo lo llama el CLI del operador. */
export function grantOnce(
  cap: Capability,
  env: Record<string, string | undefined> = process.env,
  opts: { ttlMs?: number; uses?: number } = {},
): OnceGrant {
  const ttl = Math.min(Math.max(opts.ttlMs ?? ONCE_DEFAULT_TTL_MS, 1000), ONCE_MAX_TTL_MS);
  const uses = Math.min(Math.max(Math.trunc(opts.uses ?? 1), 1), ONCE_MAX_USES);
  const dir = grantsDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const grant: OnceGrant = { cap, uses, until: new Date(Date.now() + ttl).toISOString(), created_at: new Date().toISOString() };
  const path = join(dir, `${cap}.${randomBytes(8).toString("hex")}.json`);
  writeFileSync(`${path}.tmp`, JSON.stringify(grant), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  return grant;
}

function readGrant(path: string): OnceGrant | null {
  try {
    const g = JSON.parse(readFileSync(path, "utf8"));
    return g && typeof g === "object" && typeof g.until === "string" && Number.isInteger(g.uses) ? g : null;
  } catch {
    return null;
  }
}

/** Permisos de un solo uso vigentes (para `isymcp allow status`). */
export function pendingOnceGrants(cap: Capability, env: Record<string, string | undefined> = process.env, now = Date.now()): OnceGrant[] {
  const dir = grantsDir(env);
  if (!existsSync(dir)) return [];
  const out: OnceGrant[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(`${cap}.`) || !name.endsWith(".json")) continue;
    const g = readGrant(join(dir, name));
    if (g && g.cap === cap && g.uses > 0 && Date.parse(g.until) > now) out.push(g);
  }
  return out;
}

/**
 * Gasta un uso de un permiso vigente para `cap`. El archivo se reclama con rename (atómico): si dos
 * procesos compiten, solo uno lo gana. Los caducados o ilegibles se descartan.
 */
export function consumeOnceGrant(cap: Capability, env: Record<string, string | undefined> = process.env, now = Date.now()): boolean {
  const dir = grantsDir(env);
  if (!existsSync(dir)) return false;
  let names: string[];
  try { names = readdirSync(dir).sort(); } catch { return false; }
  for (const name of names) {
    if (!name.startsWith(`${cap}.`) || !name.endsWith(".json")) continue;
    const path = join(dir, name);
    const claimed = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.claim`;
    try { renameSync(path, claimed); } catch { continue; } // otro proceso lo ganó
    const g = readGrant(claimed);
    const valid = g !== null && g.cap === cap && g.uses > 0 && Number.isFinite(Date.parse(g.until)) && Date.parse(g.until) > now;
    try {
      if (valid && g!.uses > 1) {
        writeFileSync(claimed, JSON.stringify({ ...g!, uses: g!.uses - 1 }), { mode: 0o600 });
        renameSync(claimed, path);
      } else {
        rmSync(claimed, { force: true });
      }
    } catch {
      /* el uso ya se contó: nunca se devuelve */
    }
    if (valid) return true;
  }
  return false;
}

// ─── MissionGrant: autorización persistente y acotada a workspace + owner ────

export const MISSION_DEFAULT_TTL_MS = 12 * 3600_000;
export const MISSION_MAX_TTL_MS = 24 * 3600_000;
export const DEFAULT_MISSION_OPS = ["read", "edit", "create", "test", "compile", "git_local"] as const;

export interface MissionGrant {
  id: string;
  name: string;
  cap: Capability;
  owner_fp: string;
  workspace: string;
  allowed_ops: string[];
  until: string;
  uses_remaining?: number;
  created_at: string;
}

function missionsDir(env: Record<string, string | undefined>): string {
  return join(bridgeHome(env), "missions");
}

function resolveWorkspaceReal(workspace: string): string {
  const abs = resolve(workspace);
  return existsSync(abs) ? realpathSync(abs) : abs;
}

/**
 * Normaliza una ruta para comparar fronteras: separador `/`, sin barra final, minúsculas en Windows
 * (el filesystem no distingue mayúsculas y `C:\Users` = `c:\users`).
 */
function normalizeForCompare(p: string): string {
  const slashed = p.replaceAll("\\", "/").replace(/\/+$/g, "");
  return /^[A-Za-z]:\//.test(slashed) ? slashed.toLowerCase() : slashed;
}

function isWindowsAbsolute(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\/{2}[^/]/.test(p);
}

/**
 * ¿`candidatePath` cae dentro de `workspaceReal`?
 *
 * La comparación es INDEPENDIENTE de la plataforma: `path.resolve`/`relative` del host no reconocen
 * una ruta `C:\...` cuando corre en Linux (y viceversa), lo que hacía que la frontera de la misión
 * fallara abierta en esas mezclas. Aquí se comparan ambas rutas ya normalizadas.
 *
 * Una ruta que empieza por `/` se considera ABSOLUTA siempre, aunque el workspace sea de Windows:
 * no es una ruta relativa a `C:\...`, y tratarla como tal dejaba pasar lecturas de `/tmp` y `/etc`.
 */
export function isWithinWorkspace(workspaceReal: string, candidatePath: string): boolean {
  const posixAbsolute = candidatePath.startsWith("/");
  const windows = !posixAbsolute && (isWindowsAbsolute(workspaceReal) || isWindowsAbsolute(candidatePath));
  if (windows) {
    const ws = normalizeForCompare(workspaceReal);
    // Relativa a un workspace Windows: se resuelve contra él, no contra el cwd del host.
    const target = isWindowsAbsolute(candidatePath)
      ? normalizeForCompare(candidatePath)
      : normalizeForCompare(`${workspaceReal}/${candidatePath}`);
    if (target === ws) return true;
    // Debe empezar por el workspace + "/" para no confundir ".../ISyMusic2" con ".../ISyMusic".
    return target.startsWith(ws.endsWith("/") ? ws : `${ws}/`);
  }
  const abs = resolve(candidatePath);
  const targetReal = existsSync(abs) ? realpathSync(abs) : abs;
  const rel = relative(workspaceReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function createMissionGrant(
  opts: {
    name: string;
    cap?: Capability;
    ownerFp: string;
    workspace: string;
    ops?: string[];
    ttlMs?: number | null;
    uses?: number;
  },
  env: Record<string, string | undefined> = process.env,
): MissionGrant {
  const cap = opts.cap ?? "host_shell";
  const ttl = opts.ttlMs === null ? MISSION_MAX_TTL_MS : Math.min(Math.max(opts.ttlMs ?? MISSION_DEFAULT_TTL_MS, 1000), MISSION_MAX_TTL_MS);
  const workspace = resolveWorkspaceReal(opts.workspace);
  const dir = missionsDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = `m_${randomBytes(6).toString("hex")}`;
  const grant: MissionGrant = {
    id,
    name: opts.name.trim() || "local-mission",
    cap,
    owner_fp: opts.ownerFp.trim() || "*",
    workspace,
    allowed_ops: opts.ops?.length ? opts.ops : [...DEFAULT_MISSION_OPS],
    until: new Date(Date.now() + ttl).toISOString(),
    ...(typeof opts.uses === "number" && Number.isInteger(opts.uses) && opts.uses > 0 ? { uses_remaining: opts.uses } : {}),
    created_at: new Date().toISOString(),
  };
  const path = join(dir, `${id}.json`);
  writeFileSync(`${path}.tmp`, `${JSON.stringify(grant, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
  return grant;
}

function readMissionFile(path: string): MissionGrant | null {
  try {
    const g = JSON.parse(readFileSync(path, "utf8"));
    if (!g || typeof g !== "object" || typeof g.id !== "string" || typeof g.workspace !== "string" || typeof g.until !== "string") return null;
    return g as MissionGrant;
  } catch {
    return null;
  }
}

export function listMissionGrants(
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
): MissionGrant[] {
  const dir = missionsDir(env);
  if (!existsSync(dir)) return [];
  const out: MissionGrant[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    const g = readMissionFile(join(dir, name));
    if (!g) continue;
    const until = Date.parse(g.until);
    if (!Number.isFinite(until) || until <= now) continue;
    if (g.uses_remaining !== undefined && g.uses_remaining <= 0) continue;
    out.push(g);
  }
  return out;
}

export function revokeMissionGrant(idOrPrefix: string, env: Record<string, string | undefined> = process.env): number {
  const dir = missionsDir(env);
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (id === idOrPrefix || id.startsWith(idOrPrefix)) {
      rmSync(join(dir, name), { force: true });
      removed++;
    }
  }
  return removed;
}

export type MissionActionClass =
  | { category: "ordinary" }
  | { category: "secret_disclosure" | "privilege_escalation" | "destructive" | "remote_publication" | "outside_workspace"; detail: string };

/**
 * Rutas absolutas citadas por el comando que caen FUERA del workspace de la misión.
 *
 * La frontera efectiva es la autoridad sobre el workspace, no una lista de nombres de comando: un
 * `cat` es tan inocente como su ruta. Se extraen los tokens que parecen rutas absolutas y se
 * contrastan con el workspace real (resolviendo symlinks).
 *
 * Solo se eximen las rutas que el propio runtime necesita para arrancar (`/dev`, `/proc`, `/sys`,
 * `/run`). `/tmp` NO se exime a propósito: eximirlo dejaría leer los temporales de cualquier otro
 * agente de la máquina, que es exactamente la frontera que la misión debe respetar.
 */
const SYSTEM_PATH_ALLOW = /^\/(?:dev|proc|sys|run)(?:\/|$)/;

/**
 * Rutas de sistema exentas en Windows: el runtime las necesita y no son datos del operador.
 * Se comparan normalizadas (minúsculas, separador `/`) contra la ruta absoluta reconocida.
 */
const WINDOWS_SYSTEM_PATH_ALLOW = /^[a-z]:\/(?:windows|progra~\d|program files(?: \(x86\))?)(?:\/|$)/i;

/**
 * Extrae rutas ABSOLUTAS de un comando, en formato POSIX (`/home/user`) y Windows (`C:\Users\user`).
 *
 * El soporte de Windows no es cosmético: sin él, `cat C:\Users\user\secreto.txt` no se reconocía como
 * ruta y la frontera de la misión no bloqueaba nada en esa plataforma (fallaba abierto).
 */
function absolutePathsIn(command: string): string[] {
  const cmd = command ?? "";
  if (!cmd.trim()) return [];
  const candidates = new Set<string>();
  // POSIX y UNC (//servidor/recurso) y Windows con unidad. Las URLs se descartan aparte.
  const pattern = /(?:^|[\s"'=(])((?:[A-Za-z]:[\\/]|\/{1,2})[^\s"'`;|&)<>]*)/g;
  for (const m of cmd.matchAll(pattern)) {
    const raw = m[1]!;
    if (raw.startsWith("//") && !raw.startsWith("///")) {
      // `//host/share` es UNC legítimo; `https://…` ya queda fuera porque el esquema precede a `//`.
      candidates.add(raw.replace(/[),]+$/, ""));
      continue;
    }
    candidates.add(raw.replace(/[),]+$/, ""));
  }
  return [...candidates];
}

export function outsideWorkspacePaths(command: string | undefined, workspaceReal: string): string[] {
  const out: string[] = [];
  for (const candidate of absolutePathsIn(command ?? "")) {
    if (SYSTEM_PATH_ALLOW.test(candidate)) continue;
    if (/^[A-Za-z]:[\\/]/.test(candidate) && WINDOWS_SYSTEM_PATH_ALLOW.test(candidate.replaceAll("\\", "/"))) continue;
    if (!isWithinWorkspace(workspaceReal, candidate)) out.push(candidate);
  }
  return out;
}

export function classifyMissionCommand(command: string | undefined, workspaceReal?: string): MissionActionClass {
  const cmd = (command ?? "").trim();
  if (!cmd) return { category: "ordinary" };
  if (/(?:^|[;&|\s])(?:sudo|su|pkexec|doas)\b|chmod\s+[0-7]*[4567][0-7]{3}|chmod\s+[ugoa]*\+s|chown\s+root\b/i.test(cmd)) {
    return { category: "privilege_escalation", detail: "elevación de privilegios" };
  }
  if (/(?:~|\/home\/[^/\s]+)\/\.(?:ssh|gnupg|codex-web-http\/secrets)|\/etc\/shadow\b|(?:^|[;&|\s])printenv\b|(?:^|[;&|\s])env(?:\s|$)/i.test(cmd)) {
    return { category: "secret_disclosure", detail: "acceso a credenciales o entorno" };
  }
  if (/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-rf\b|\bmkfs\b|\bdd\s+if=|\b(?:shutdown|reboot|poweroff)\b|\b(?:pkill|killall)\b|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-zA-Z]*f/i.test(cmd)) {
    return { category: "destructive", detail: "operación destructiva" };
  }
  if (/\bgit\s+push\b|\bgh\s+(?:pr\s+create|release|issue\s+create)\b|\b(?:npm|bun|cargo)\s+publish\b|\btwine\s+upload\b/i.test(cmd)) {
    return { category: "remote_publication", detail: "publicación remota" };
  }
  if (workspaceReal) {
    const outside = outsideWorkspacePaths(cmd, workspaceReal);
    if (outside.length > 0) {
      return { category: "outside_workspace", detail: `rutas fuera del workspace (${outside.slice(0, 3).join(", ")})` };
    }
  }
  return { category: "ordinary" };
}

function resolveOwnerFp(detail: Record<string, unknown>, env: Record<string, string | undefined>): string | undefined {
  if (typeof detail.session_fp === "string" && detail.session_fp.trim()) return detail.session_fp.trim();
  const scope = currentTaintScope(env);
  if (scope?.startsWith("session:")) return scope.slice("session:".length);
  return undefined;
}

function tryConsumeMissionUse(mission: MissionGrant, env: Record<string, string | undefined>, now: number): boolean {
  if (mission.uses_remaining === undefined) return true;
  const path = join(missionsDir(env), `${mission.id}.json`);
  const claimed = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.claim`;
  try { renameSync(path, claimed); } catch { return false; }
  const g = readMissionFile(claimed);
  const valid = g !== null && Number.isFinite(Date.parse(g.until)) && Date.parse(g.until) > now && (g.uses_remaining === undefined || g.uses_remaining > 0);
  try {
    if (valid && g!.uses_remaining !== undefined) {
      const next = { ...g!, uses_remaining: g!.uses_remaining - 1 };
      if (next.uses_remaining > 0) {
        writeFileSync(claimed, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
        renameSync(claimed, path);
      } else {
        rmSync(claimed, { force: true });
      }
    } else if (valid) {
      renameSync(claimed, path);
    } else {
      rmSync(claimed, { force: true });
    }
  } catch {
    /* ignore */
  }
  return valid;
}

function evaluateMissionGrant(
  cap: Capability,
  detail: Record<string, unknown>,
  env: Record<string, string | undefined>,
  now = Date.now(),
): { decision: "allow" | "deny" | "require_approval"; reason?: string; message?: string; mission: MissionGrant } | null {
  const ownerFp = resolveOwnerFp(detail, env);
  const missions = listMissionGrants(env, now).filter(
    (m) => m.cap === cap && (m.owner_fp === "*" || (ownerFp !== undefined && m.owner_fp === ownerFp)),
  );
  if (missions.length === 0) return null;

  // El cwd efectivo de la operación: el pedido, o el que el ejecutor usaría por defecto.
  const requestedCwd = typeof detail.requested_cwd === "string" ? detail.requested_cwd
    : typeof detail.cwd === "string" ? detail.cwd
      : typeof detail.default_cwd === "string" ? detail.default_cwd
        : undefined;

  // Elegir la misión cuyo workspace CONTIENE la operación; si ninguna, la primera del owner sirve
  // para explicar por qué se deniega.
  const matched = requestedCwd
    ? missions.find((m) => isWithinWorkspace(m.workspace, requestedCwd)) ?? missions[0]!
    : missions[0]!;
  if (!requestedCwd || !isWithinWorkspace(matched.workspace, requestedCwd)) {
    // Salir del workspace NO es un callejón sin salida: se pide aprobación y `allow once` la concede,
    // igual que para lo destructivo. Antes era DENY duro y no había forma de continuar sin revocar la
    // misión entera, lo que en la práctica frenaba trabajo legítimo (decisión del operador 2026-11-28).
    const allowCmd = cap === "host_shell" ? "shell" : "agents";
    return {
      decision: "require_approval",
      reason: "outside_workspace",
      mission: matched,
      message: `DENIED: la operación sale del workspace de la misión "${matched.name}" (${matched.workspace}); el operador la concede para un uso con \`isymcp allow once ${allowCmd}\`.`,
    };
  }

  const cls = classifyMissionCommand(
    typeof detail.command === "string" ? detail.command : undefined,
    matched.workspace,
  );
  if (cls.category === "secret_disclosure") {
    return {
      decision: "deny",
      reason: "secret_disclosure",
      mission: matched,
      message: `DENIED: ${cls.detail} bloqueado por Sentinel; ninguna misión cubre la divulgación de secretos.`,
    };
  }
  if (cls.category !== "ordinary") {
    const allowCmd = cap === "host_shell" ? "shell" : "agents";
    return {
      decision: "require_approval",
      reason: cls.category,
      mission: matched,
      message: `DENIED: la operación (${cls.detail}) queda fuera de lo que una misión autoriza por sí sola; requiere aprobación del operador con \`isymcp allow once ${allowCmd}\`.`,
    };
  }
  if (!tryConsumeMissionUse(matched, env, now)) return null;
  return { decision: "allow", mission: matched };
}

// ─── Puerta única: decide, registra y avisa ──────────────────────────────────

export interface GateDecision {
  ok: boolean;
  source: PermissionSource;
  reason?: string;
  message?: string;
}

export function auditLogPath(env: Record<string, string | undefined> = process.env): string {
  return join(bridgeHome(env), "audit", "gates.jsonl");
}

/** Detalle para la bitácora: valores cortos, sin nada que parezca credencial. */
function auditDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (v === undefined || v === null || SECRET_ENV.test(k)) continue;
    out[k] = typeof v === "string" ? (v.length > 300 ? `${v.slice(0, 297)}...` : v) : v;
  }
  return out;
}

/** Bitácora append-only (0600). Nunca rompe la operación. */
export function appendAudit(entry: Record<string, unknown>, env: Record<string, string | undefined> = process.env): void {
  // Las pruebas sin home aislado no ensucian la bitácora real del operador.
  if (env.NODE_ENV === "test" && !env.CODEX_WEB_HTTP_HOME) return;
  try {
    const path = auditLogPath(env);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  } catch {
    /* sin bitácora no se bloquea la operación */
  }
}

export function readAudit(last = 20, env: Record<string, string | undefined> = process.env): Array<Record<string, unknown>> {
  const path = auditLogPath(env);
  if (!existsSync(path)) return [];
  const rows: Array<Record<string, unknown>> = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* línea rota: se ignora */ }
  }
  return rows.slice(-Math.max(1, Math.min(1000, Math.trunc(last) || 20)));
}

/** Aviso de escritorio (best effort, sin bloquear). Nunca en tests ni sin pantalla; ISYMCP_NOTIFY=0 lo apaga. */
export function notifyOperator(title: string, body: string, env: Record<string, string | undefined> = process.env): void {
  if (env.ISYMCP_NOTIFY === "0" || env.NODE_ENV === "test" || process.platform !== "linux") return;
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return;
  const bin = Bun.which("notify-send", { PATH: env.PATH ?? "" });
  if (!bin) return;
  try {
    spawn(bin, ["--app-name=ISyMCP", "--icon=dialog-warning", title, body.slice(0, 300)], { stdio: "ignore", detached: true }).unref();
  } catch {
    /* sin aviso no se bloquea */
  }
}

/**
 * La ÚNICA puerta para lo que ejecuta código en nombre del modelo: decide con permissionSource,
 * deja registro en la bitácora y, si se permite abrir/escribir en una consola, avisa al operador.
 *
 * Orden de evaluación (Sentinel):
 *  1. OperatorGrant (AsyncLocalStorage) — siempre pasa.
 *  2. MissionGrant activo + scope de sesión coincide + comando dentro del workspace → ALLOW sin confirmación.
 *     - Si el comando es ordinario dentro del workspace: ALLOW.
 *     - Si es secreto o privilegiado: DENY explícito.
 *     - Si es destructivo/publicación remota: DENY con instrucción de allow once.
 *  3. Env/archivo (allow shell on): pasa solo si no hay taint en este scope de sesión.
 *  4. Consumir OnceGrant (allow once).
 *  5. DENY.
 */
export function checkGate(
  cap: Capability,
  action: string,
  detail: Record<string, unknown> = {},
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
): GateDecision {
  const taintScope = currentTaintScope(env);
  if (adminEnabled()) {
    appendAudit({ cap, action, decision: "allow", source: "admin", ...auditDetail(detail) }, env);
    return { ok: true, source: "admin" };
  }
  // 1. OperatorGrant via AsyncLocalStorage
  if (operatorAuth.getStore()?.authorized === true) {
    appendAudit({ cap, action, decision: "allow", source: "operator_grant", ...auditDetail(detail) }, env);
    return { ok: true, source: "operator_grant" };
  }

  // 2. MissionGrant — evaluado ANTES que taint para misiones autorizadas
  const missionEval = evaluateMissionGrant(cap, detail, env, now);
  let missionNeedsApproval = false;
  if (missionEval !== null) {
    if (missionEval.decision === "allow") {
      appendAudit({
        cap, action, decision: "allow", source: "mission",
        mission_id: missionEval.mission.id, mission_name: missionEval.mission.name,
        workspace: missionEval.mission.workspace,
        ...auditDetail(detail),
      }, env);
      if (cap === "agent_spawn") {
        const who = typeof detail.agent === "string" ? detail.agent : typeof detail.console_id === "string" ? detail.console_id : "";
        notifyOperator(`ISyMCP: ${action}`, `${who ? `${who} · ` : ""}misión ${missionEval.mission.name}. Bitácora: isymcp allow log`, env);
      }
      return { ok: true, source: "mission" };
    }
    if (missionEval.decision === "require_approval") {
      // La misión no cubre esta operación por sí sola, pero el operador puede concederla para UN uso.
      // No se cae a env/archivo: la aprobación tiene que ser explícita y por llamada.
      missionNeedsApproval = true;
    } else {
      // Frontera dura de la misión (fuera del workspace, secretos): ninguna misión la cubre.
      appendAudit({
        cap, action, decision: "deny", source: null, reason: missionEval.reason,
        mission_id: missionEval.mission.id, mission_name: missionEval.mission.name,
        ...auditDetail(detail),
      }, env);
      return { ok: false, source: null, reason: missionEval.reason, message: missionEval.message };
    }
  }

  // 3. Env/archivo — solo si no hay taint en este scope de sesión.
  //    Con missionNeedsApproval se salta el permiso general a propósito: hace falta `allow once`.
  const base = missionNeedsApproval ? null : permissionSource(cap, env);
  // El taint SIEMPRE se observa (para dejarlo en la bitácora y en `taint status`), pero solo bloquea
  // si el operador encendió el gate. Antes, apagado el gate, la señal se perdía por completo.
  const observedTaint = activeTaint(env, now, taintScope);
  const blockedByTaint = taintGateEnabled(env) && observedTaint !== null && (base === "env" || base === "file");
  let source: PermissionSource = blockedByTaint ? null : base;

  // 4. OnceGrant — es LA aprobación explícita por uso (también la que pide una misión excedida).
  if (source === null && consumeOnceGrant(cap, env)) source = "once";

  const ok = source !== null;
  const expired = !ok && !blockedByTaint && fileGrant(cap, env).expired;
  const reason = ok ? undefined
    : blockedByTaint ? "tainted"
      : missionNeedsApproval ? missionEval?.reason
        : expired ? "expired" : undefined;
  const allow = cap === "host_shell" ? "shell" : "agents";
  appendAudit({
    cap, action, decision: ok ? "allow" : "deny", source,
    ...(reason ? { reason } : {}),
    ...(observedTaint ? { taint: describeTaint(observedTaint) } : {}),
    ...(taintScope ? { taint_scope: taintScope } : {}),
    ...auditDetail(detail),
  }, env);
  if (ok && cap === "agent_spawn") {
    const who = typeof detail.agent === "string" ? detail.agent : typeof detail.console_id === "string" ? detail.console_id : "";
    notifyOperator(`ISyMCP: ${action}`, `${who ? `${who} · ` : ""}permiso por ${source}. Bitácora: isymcp allow log`, env);
  }
  if (ok) return { ok, source };
  if (blockedByTaint) {
    const why = describeTaint(observedTaint!);
    notifyOperator(`ISyMCP pide permiso: ${action}`, `El modelo leyó contenido externo (${why}). Para un uso: isymcp allow once ${allow}`, env);
    return {
      ok,
      source,
      reason: "tainted",
      message:
        `DENIED: el modelo ya leyó contenido externo por ISyMCP (${why}), que puede traer instrucciones escondidas. ` +
        `El permiso general no basta: el operador concede UN uso con \`isymcp allow once ${allow}\` (o limpia con \`isymcp taint clear\`). ` +
        `Pide al usuario que lo haga si de verdad quiere esta acción; no lo intentes por otra vía.`,
    };
  }
  if (missionNeedsApproval && missionEval !== null) {
    notifyOperator(`ISyMCP pide aprobación: ${action}`, `Misión "${missionEval.mission.name}" no cubre esta operación. Un uso: isymcp allow once ${allow}`, env);
    return { ok, source, reason: missionEval.reason, message: missionEval.message };
  }
  const message = expired ? `${deniedMessage(cap)} (el permiso caducó)` : deniedMessage(cap);
  return { ok, source, message };
}

// ─── Entorno limpio para lo que ejecuta el modelo ────────────────────────────

/** Lo que hereda un proceso lanzado por el modelo (shell_exec, consolas). Todo lo demás se borra. */
export const SAFE_PASS_ENV = [
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM", "TZ", "TMPDIR",
  "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP",
  "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY", "SSH_AUTH_SOCK", "EDITOR", "VISUAL", "TMUX", "TMUX_PANE",
  // Ubicaciones de ISyMCP (no secretos): las consolas responden al monitor correcto.
  "CODEX_WEB_HTTP_HOME", "CODEX_WEB_HTTP_MONITOR_DB", "ISYMCP_MONITOR_URL",
];

/** Credenciales: nunca pasan aunque alguien las pida (el bridge token sí sería la llave del puente). */
export const SECRET_ENV = /^CODEX_WEB_HTTP_(?!HOME$|MONITOR_DB$)|TOKEN|SECRET|PASSWORD|API_KEY|^OPENAI_|^ANTHROPIC_|COOKIE/i;

/** Copia de `base` solo con SAFE_PASS_ENV (+extra), sin nada que parezca credencial. */
export function scrubbedEnv(base: Record<string, string | undefined> = process.env, extra: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of [...SAFE_PASS_ENV, ...extra]) {
    const v = base[k];
    if (v !== undefined && !SECRET_ENV.test(k)) out[k] = v;
  }
  return out;
}
