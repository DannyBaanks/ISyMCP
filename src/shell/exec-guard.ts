// src/shell/exec-guard.ts — Freno externo para comandos, común a todas las puertas.
//
// Lee la MISMA configuración que Claude Duet (integrations/claude-duet/exec_hook.py):
//   ~/.config/isymcp-duet/exec-hook.json  (o $ISYMCP_DUET_EXEC_HOOK)
//   {"argv": ["/usr/bin/python3", "/ruta/absoluta/al/hook.py"], "timeout": 5}
// Habla el protocolo PreToolUse(Bash) de Claude Code. Sin archivo no hay freno;
// con él, cualquier fallo deniega. Lee texto: reduce accidentes, no es un sandbox.
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash", "mksh", "fish"]);
const seen = new Set<string>(); // borrar la config con el proceso en marcha no apaga el freno

class GuardError extends Error {}

function configPath(): string {
  return process.env.ISYMCP_DUET_EXEC_HOOK || join(homedir(), ".config", "isymcp-duet", "exec-hook.json");
}

function load(): { argv: string[]; timeoutMs: number } | null {
  const path = configPath();
  try {
    lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new GuardError("configuración inaccesible");
    if (seen.has(path)) throw new GuardError("la configuración del freno desapareció con el servidor en marcha");
    return null;
  }
  seen.add(path);
  let data: { argv?: unknown; timeout?: unknown };
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new GuardError("configuración ilegible");
  }
  const argv = data?.argv;
  if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === "string" && a)) {
    throw new GuardError("argv debe ser una lista de cadenas no vacía");
  }
  const seconds = data.timeout === undefined ? 5 : Number(data.timeout);
  if (!Number.isFinite(seconds)) throw new GuardError("timeout no válido");
  return { argv, timeoutMs: Math.min(Math.max(seconds, 0.1), 30) * 1000 };
}

/** argv -> texto de shell equivalente, para que el hook lo lea como un comando. */
export function shellJoin(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'"'"'`)}'`)).join(" ");
}

/** true si el proceso interpreta su stdin como comandos. */
export function readsCommandsFromStdin(argv: string[]): boolean {
  return argv.some((a) => SHELLS.has(basename(a)));
}

async function ask(argv: string[], timeoutMs: number, command: string, cwd: string): Promise<string | null> {
  const payload = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd });
  let timedOut = false;
  let code: number;
  let stdout: string;
  let stderr: string;
  try {
    const proc = Bun.spawn(argv, { stdin: new Blob([payload]), stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, timeoutMs);
    [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    clearTimeout(timer);
  } catch {
    throw new GuardError("no se pudo consultar");
  }
  if (timedOut) throw new GuardError("no respondió a tiempo");
  if (code === 2) return stderr.trim().slice(0, 1000) || "denegado por el freno";
  if (code !== 0) throw new GuardError(`terminó con código ${code}`);
  if (!stdout.trim()) return null;
  let out: any;
  try {
    out = JSON.parse(stdout);
  } catch {
    throw new GuardError("respuesta ilegible");
  }
  if (out === null || typeof out !== "object" || Array.isArray(out)) throw new GuardError("respuesta ilegible");
  const decision = out.hookSpecificOutput?.permissionDecision;
  const legacy = out.decision;
  if (decision === "deny" || decision === "ask" || legacy === "block") { // aquí no hay a quién preguntar
    return String(out.hookSpecificOutput?.permissionDecisionReason ?? out.reason ?? "denegado por el freno").slice(0, 1000);
  }
  if ((decision !== undefined && decision !== "allow") || (legacy !== undefined && legacy !== "approve")) {
    throw new GuardError("decisión desconocida");
  }
  return null;
}

/** Motivo para no ejecutar, o null si se puede. Nunca lanza. */
export async function checkExecGuard(command: string | string[], cwd: string): Promise<string | null> {
  try {
    const spec = load();
    if (!spec) return null;
    const text = typeof command === "string" ? command : shellJoin(command);
    const reason = await ask(spec.argv, spec.timeoutMs, text, cwd);
    return reason && `rechazado por el freno de comandos: ${reason}`;
  } catch (err) {
    const why = err instanceof GuardError ? err.message : "error interno";
    return `rechazado: el freno de comandos falló y se deniega por seguridad: ${why}`;
  }
}
