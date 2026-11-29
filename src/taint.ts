// src/taint.ts — "El modelo ya leyó contenido externo" (sesión contaminada).
//
// Cuando una herramienta de ISyMCP le entrega al modelo texto o imágenes que no escribió el operador
// (issues/PRs/API de GitHub, metadatos, transcripciones o fotogramas de un medio importado), ese
// contenido puede traer instrucciones escondidas. A partir de ahí los permisos amplios (`isymcp allow
// ... on`, variables de entorno) ya no bastan para shell y consolas: cada uso necesita un permiso de un
// solo uso del operador (`isymcp allow once ...`) o un OperatorGrant del Control Center.
//
// Límites (a propósito, documentados):
//   - ISyMCP solo ve lo que entra por SUS herramientas. La búsqueda web y la lectura de páginas que
//     ChatGPT hace por su cuenta no pasan por aquí y no contaminan.
//   - No contaminan: la salida de shell_exec y de las consolas (ya están detrás de la puerta), el
//     monitor (tareas entre agentes) ni github_status/whoami (perfil propio).
//
// Estado (0600) aislado por ÁMBITO, no global:
//   <bridgeHome>/taint.json            -> ámbito heredado (legado; solo lo leen sesiones sin identidad)
//   <bridgeHome>/taints/<scope>.json   -> una sesión/owner por archivo
// El scope es la identidad ESTABLE de la sesión (el fp de la sesión padre, nunca el del turno efímero),
// así que GPT no contamina a Neon ni una consulta de GitHub bloquea al Link Monitor. Caduca solo
// (TAINT_TTL_MS desde la última lectura externa) o con `isymcp taint clear [--scope <s>]`.
// El efecto sobre la puerta está APAGADO por defecto; ISYMCP_TAINT_GATE=1 lo enciende (2026-11-28).
import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bridgeHome } from "./codex-sessions";

/** Cuánto dura la contaminación desde la ÚLTIMA lectura externa. */
export const TAINT_TTL_MS = 2 * 3600_000;
const MAX_SOURCES = 10;

export interface TaintSource {
  tool: string;
  at: string;
  detail?: string;
}

export interface TaintState {
  since: string;
  until: string;
  scope?: string;
  sources: TaintSource[];
}

type Env = Record<string, string | undefined>;

const taintScopeStorage = new AsyncLocalStorage<string>();

/**
 * Identidad estable de una sesión para aislar su contaminación.
 *
 * Un token de turno es efímero (nace y muere con el turno, `kind:"turn"`), así que usarlo como ámbito
 * borraría la contaminación entre turnos de la MISMA conversación. La identidad correcta es la sesión
 * padre cuando existe, y el propio fp cuando ya es una sesión de días.
 */
export function sessionTaintScope(session: { fp: string; kind?: "turn"; parent?: string } | null | undefined): string | undefined {
  if (!session) return undefined;
  const stable = session.kind === "turn" && session.parent ? session.parent : session.fp;
  return stable ? `session:${stable}` : undefined;
}

/** Ejecuta `fn` con un ámbito de contaminación aislado (p. ej. `session:<fp>` o `mcp:<id>`). */
export function runWithTaintScope<T>(scope: string, fn: () => T): T {
  const clean = scope.trim();
  if (!clean) return fn();
  return taintScopeStorage.run(clean, fn);
}

export function currentTaintScope(env: Env = process.env): string | undefined {
  return taintScopeStorage.getStore() ?? (env.ISYMCP_TAINT_SCOPE?.trim() || undefined);
}

function safeScopeName(scope: string): string {
  return scope.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "default";
}

export function taintPath(env: Env = process.env, scope: string | undefined = currentTaintScope(env)): string {
  if (!scope) return join(bridgeHome(env), "taint.json");
  return join(bridgeHome(env), "taints", `${safeScopeName(scope)}.json`);
}

function readState(env: Env, scope: string | undefined = currentTaintScope(env)): TaintState | null {
  const path = taintPath(env, scope);
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (!data || typeof data !== "object" || typeof data.until !== "string") return null;
    return {
      since: String(data.since ?? data.until),
      until: data.until,
      ...(typeof data.scope === "string" ? { scope: data.scope } : scope ? { scope } : {}),
      sources: Array.isArray(data.sources) ? data.sources : [],
    };
  } catch {
    // Ilegible: cuenta como contaminado (fail-closed) hasta que el operador lo limpie.
    const now = new Date().toISOString();
    return { since: now, until: new Date(Date.now() + TAINT_TTL_MS).toISOString(), ...(scope ? { scope } : {}), sources: [{ tool: "taint.json ilegible", at: now }] };
  }
}

/** Contaminación vigente, o null. Una fecha ilegible cuenta como vigente. */
export function activeTaint(env: Env = process.env, now = Date.now(), scope: string | undefined = currentTaintScope(env)): TaintState | null {
  const state = readState(env, scope);
  if (!state) return null;
  const until = Date.parse(state.until);
  if (Number.isFinite(until) && until <= now) return null;
  return state;
}

/** Lista todos los ámbitos contaminados vigentes (incluye legado global si existe). */
export function listActiveTaints(env: Env = process.env, now = Date.now()): Array<{ scope: string; state: TaintState }> {
  const out: Array<{ scope: string; state: TaintState }> = [];
  const legacy = activeTaint(env, now, "");
  if (legacy) out.push({ scope: "global", state: legacy });
  const dir = join(bridgeHome(env), "taints");
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const fileScope = name.slice(0, -5);
    try {
      const data = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (!data || typeof data !== "object" || typeof data.until !== "string") continue;
      const until = Date.parse(data.until);
      if (Number.isFinite(until) && until <= now) continue;
      out.push({
        scope: typeof data.scope === "string" ? data.scope : fileScope,
        state: {
          since: String(data.since ?? data.until),
          until: data.until,
          scope: typeof data.scope === "string" ? data.scope : fileScope,
          sources: Array.isArray(data.sources) ? data.sources : [],
        },
      });
    } catch {
      /* ignore unreadable */
    }
  }
  return out;
}

/**
 * Si la contaminación cierra la puerta. **Apagada por defecto** (`ISYMCP_TAINT_GATE=1` la enciende).
 *
 * Decisión del operador (2026-11-28): el taint era el mayor freno para nuestro propio trabajo —
 * convertir un permiso general en uno de UN uso por cada llamada. El taint se sigue REGISTRANDO y
 * se puede consultar (`isymcp taint status`), y el ámbito por sesión sigue funcionando; simplemente
 * ya no bloquea salvo que se pida explícitamente. Para un sistema de un externo, encender con
 * ISYMCP_TAINT_GATE=1.
 */
export function taintGateEnabled(env: Env = process.env): boolean {
  return env.ISYMCP_TAINT_GATE === "1";
}

/**
 * Marca que el modelo recibió contenido externo por `tool`. Extiende la caducidad. Nunca lanza:
 * una marca fallida no rompe la herramienta (pero sí se intenta en cada llamada).
 */
export function markTainted(
  tool: string,
  detail?: string,
  env: Env = process.env,
  now = Date.now(),
  scope: string | undefined = currentTaintScope(env),
): void {
  // Las pruebas sin home aislado no tocan el estado real del operador.
  if (env.NODE_ENV === "test" && !env.CODEX_WEB_HTTP_HOME) return;
  try {
    const prev = activeTaint(env, now, scope);
    const at = new Date(now).toISOString();
    const src: TaintSource = { tool, at, ...(detail ? { detail: detail.length > 200 ? `${detail.slice(0, 197)}...` : detail } : {}) };
    const next: TaintState = {
      since: prev?.since ?? at,
      until: new Date(now + TAINT_TTL_MS).toISOString(),
      ...(scope ? { scope } : {}),
      sources: [...(prev?.sources ?? []), src].slice(-MAX_SOURCES),
    };
    const path = taintPath(env, scope);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
    if (process.platform !== "win32") chmodSync(path, 0o600);
  } catch {
    /* sin marca no se rompe la herramienta */
  }
}

/** Propaga contaminación explícita por handoff desde `fromScope` hacia `toScope`. */
export function propagateHandoffTaint(
  fromScope: string,
  toScope: string,
  detail?: string,
  env: Env = process.env,
  now = Date.now(),
): boolean {
  const src = activeTaint(env, now, fromScope);
  if (!src) return false;
  markTainted("handoff", detail ?? `provenance:${fromScope}`, env, now, toScope);
  return true;
}

/** Limpia la contaminación (decisión del operador: `isymcp taint clear`). */
export function clearTaint(env: Env = process.env, scope?: string): boolean {
  if (scope !== undefined) {
    const path = taintPath(env, scope);
    if (!existsSync(path)) return false;
    rmSync(path, { force: true });
    return true;
  }
  let cleared = false;
  const legacy = taintPath(env, "");
  if (existsSync(legacy)) {
    rmSync(legacy, { force: true });
    cleared = true;
  }
  const dir = join(bridgeHome(env), "taints");
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      rmSync(join(dir, name), { force: true });
      cleared = true;
    }
  }
  return cleared;
}

/** "github.issues hace 3 min" — para mensajes y avisos. */
export function describeTaint(state: TaintState, now = Date.now()): string {
  const last = state.sources[state.sources.length - 1];
  if (!last) return "contenido externo";
  const mins = Math.max(0, Math.round((now - Date.parse(last.at)) / 60_000));
  return `${last.tool}${last.detail ? ` (${last.detail})` : ""} hace ${mins} min`;
}
