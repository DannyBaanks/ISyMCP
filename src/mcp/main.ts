import { registerIphoneTools, IPHONE_INSTRUCTIONS } from "../iphone/register";
// src/mcp/main.ts — entry point del servidor MCP stdio para el túnel.
//
// Protocolo: Model Context Protocol sobre stdio (lo que tunnel-client espera
// como --mcp-command). Expone las 8 tools del Codex GPT MCP (contrato native).
//
// Con un turn_token que coincide con una sesion del registro
// (~/.codex-web-http/codex-sessions.json) TODAS las tools ejecutan de verdad
// con la politica de esa sesion (read-only | writable) y un sandbox disponible:
//   - codex_exec: comando foreground, o background=true → exec_id persistente
//   - codex_write_stdin: stdin de un proceso vivo + delta de salida
//   - codex_apply_patch: formato nativo Codex (*** Begin Patch) o git diff
//   - codex_view_image, codex_tool_inventory, codex_tool_call (dispatch
//     local a las tools nativas, mismo sandbox y sesion)
// Un token DESCONOCIDO conserva los receipts stub (compat OpenISy): nada
// ejecuta y codex_tool_inventory lo declara (tools: []).
//
// El nombre publico del app ("Codex ISyMCP"), el token @CODEX ISYMCP y las
// instructions viven en ./identity.ts; las shapes/descripciones/capacidades
// de las tools en ./catalog.ts — un solo lugar cada cosa, sin deriva.
//
//   bun run src/mcp/main.ts --contract native [--broker-socket <ruta privada 0700>]
//
// Session tokens (v0.3): si el turn_token coincide con una sesion del registro
// (~/.codex-web-http/codex-sessions.json), las tools ejecutan de verdad con la
// politica de esa sesion (read-only | writable) y un sandbox disponible. Un token
// desconocido conserva el comportamiento stub (compat OpenISy).
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { basename, extname, join, resolve } from "node:path";
import { z } from "zod";
import {
  bridgeHome,
  isExpired,
  readSessionRequest,
  readSessions,
  findSessionByToken,
  fingerprint,
  patchPaths,
  resolveWithin,
  resolveWithinReal,
  sandboxAvailable,
  sandboxBackend,
  sandboxLabel,
  sandboxPlan,
  sandboxUnavailableReason,
  stopSandboxPlan,
  watchSandboxProcess,
  type CodexSession,
} from "../codex-sessions";
import { readMcpBootstrap } from "./bootstrap";
import { defaultBrokerSocketPath } from "./broker-socket";
import { routeNativeTool } from "./active-native";
import { capabilities, shapesFor, TOOL_DESCRIPTIONS, WIRE_ALIASES, type ToolName } from "./catalog";
import { drain, findLive, killSessionExecs, registerLiveExec, writeStdin as stdinWrite, type BgProc } from "./exec-registry";
import { CODEX_TOOLS, buildInstructions } from "./identity";
import { serverIcon } from "./icon";
import { registerMediaTools } from "../media/register";
import { registerVideoCardTools } from "../control-center/video";
import { registerGitHubCardTool } from "../control-center/github";
import { registerComfyTools } from "../comfyui/register";
import { registerGitHubTools } from "../github/register";
import { registerOpenSwiftTools } from "../openswift/register";
import { registerHandoffTools } from "../handoff/register";
import { registerDashSessionTools } from "../dash-sessions/register";
import { registerAskMailboxTools } from "../ask-mailbox/register";
import { registerMemoryTools } from "../memory/register";
import { registerIsyMcpGateway, registerControlCenterMcpTools } from "./gateway";
import { registerProcessConsoleTools } from "./process-console-tools";
import { ISYMCP_AGENT_PROTOCOL_MD } from "../agent-protocol";
import { executeShellCommand } from "../shell/executor";
import { checkExecGuard, readsCommandsFromStdin } from "../shell/exec-guard";
import { spawnAgentTui, spawnAgyTui } from "../tui-launcher";
import { checkGate, scrubbedEnv } from "../permissions";
import { adminEnabled, isAdminLabel } from "../admin/state";
import { registerTableroTools } from "../tablero/register";
import { appendTrace, sanitizeToolTraceText, sanitizeToolTraceValue } from "../tool-trace";
import { diagnose, recordError, type BridgeErrorCode } from "../bridge-errors";
import { handleQueueLeaseMcpCall, isQueueLeaseToken } from "../remote-monitor";
import { runWithTaintScope, sessionTaintScope } from "../taint";

const args = process.argv.slice(2);
function option(name: string, fallback: string): string {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const value = args[i + 1]?.trim();
  if (!value) throw new Error(`${name} requiere un valor`);
  return value;
}

const contract = option("--contract", "native") as "native" | "safe";
if (contract !== "native" && contract !== "safe") {
  throw new Error(`--contract debe ser native o safe, recibido: ${contract}`);
}
const brokerSocketPath = option("--broker-socket", "") || defaultBrokerSocketPath();
const isReadOnly = args.includes("--readonly") || process.env.ISYMCP_READONLY === "true";

/**
 * Identidad efectiva del backend que responde.
 *
 * Un `-32602 Tool not found` o un recibo stub solo son diagnosticables si la
 * respuesta dice QUIÉN contestó. Con varios backends/túneles/máquinas en la
 * misma conversación, el payload debe nombrar host, PID y home; si no, se
 * atribuye a ciegas (diagnóstico 2026-11-29: el stub no decía de dónde salía).
 */
function serverIdentity() {
  return {
    pid: process.pid,
    host: hostname(),
    home: bridgeHome(),
    contract,
    readonly: isReadOnly,
    broker_socket: brokerSocketPath,
  };
}

const turnKey = contract === "safe" ? "request_id" : "turn_token";

/** Shapes registradas y anunciadas salen del catalogo: una sola fuente. */
const S = shapesFor(contract);

const server = new McpServer({
  name: "codex-web-http",
  version: "0.3.0",
  icons: [serverIcon()],
}, {
  instructions: buildInstructions(contract) + (!isReadOnly && process.env.ISYMCP_DISABLE_IPHONE !== "1" ? "\n\n" + IPHONE_INSTRUCTIONS : ""),
  // ChatGPT guarda un SNAPSHOT del catalogo al conectar (Write 10 / Read 13 congelado mientras el
  // servidor anuncia 45). El protocolo MCP contempla avisar del cambio: se anuncia la capability
  // y se emite notifications/tools/list_changed al terminar de registrar. OpenAI no documenta que
  // lo atienda (su ruta oficial es el boton Refresh del plugin), pero es inocuo para el cliente
  // que no lo soporta y es el unico mecanismo automatico que existe.
  capabilities: { tools: { listChanged: true } },
});

/**
 * Nombres que este proceso anuncia en `tools/list`.
 *
 * `codex_tool_inventory` debe poder decir la verdad completa: `tools` son las
 * nativas `codex_*` (contrato), pero el servidor registra además `shell_exec`,
 * medios, GitHub, etc. Si el cliente responde `-32602 Tool <x> not found` a una
 * tool que aquí sí existe, su catálogo está desincronizado y el modelo necesita
 * saberlo sin adivinar. Se instrumenta `registerTool` en vez de leer internals
 * privados del SDK, que cambian entre versiones.
 */
const registeredTools = new Set<string>();
{
  const original = server.registerTool.bind(server) as (...args: any[]) => unknown;
  // ChatGPT descarta SILENCIOSAMENTE toda tool cuyo tools/list lleva `annotations` (medido
  // 2026-11-28: 23 presentes sin annotations, 22 ausentes con annotations; OpenAI pidio el
  // catalogo 2 veces y recibio 45). Las hints (readOnlyHint, destructiveHint...) son
  // informativas y ningun cliente de esta maquina las usa para decidir nada: se quitan del
  // anuncio para que el catalogo entre completo. ISYMCP_TOOL_ANNOTATIONS=1 las conserva.
  const keepAnnotations = process.env.ISYMCP_TOOL_ANNOTATIONS === "1";
  (server as unknown as { registerTool: (...args: any[]) => unknown }).registerTool = (name: string, ...rest: any[]) => {
    registeredTools.add(name);
    if (!keepAnnotations && rest[0] && typeof rest[0] === "object" && "annotations" in (rest[0] as object)) {
      const { annotations: _dropped, ...config } = rest[0] as Record<string, unknown>;
      return original(name, config, ...rest.slice(1));
    }
    return original(name, ...rest);
  };
}

function jsonText(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}

function fail(reason: string, extra: Record<string, unknown> = {}) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: reason, server: serverIdentity(), ...extra }) }],
    isError: true as const,
  };
}

// Traza local (JSONL, 0600) de cada llamada al MCP: herramienta, fingerprint
// del token y sesion resuelta. Es la prueba independiente del modelo para
// verificar revocaciones (nunca escribe el token completo).
function trace(event: string, detail: Record<string, unknown>): void {
  appendTrace(event, detail);
}

process.on("uncaughtException", (err) => {
  trace("uncaughtException", { message: String((err as Error)?.message ?? err) });
});
process.on("unhandledRejection", (err) => {
  trace("unhandledRejection", { message: String((err as Error)?.message ?? err) });
});

function sessionFrom(input: Record<string, unknown>, tool: string, callId: string): CodexSession | null {
  const token = String(input[turnKey] ?? "");
  const session = token ? findSessionByToken(token) : null;
  trace("call", {
    tool,
    call_id: callId,
    token_fp: token ? fingerprint(token) : null,
    session: session ? `${session.label}[${session.fp}]` : null,
    turn_id: session?.turnId ?? null,
  });
  return session;
}

/**
 * Evento de resultado por tool call: lo que el chat local muestra como
 * "tarjeta de tool". Va con token_fp (y turn_id si es un token de turno) para
 * correlacionar con el turno exacto. Nunca guarda stdout/stderr ni el token.
 */
function traceResult(session: CodexSession | null, tool: string, callId: string, token: string, out: { content: Array<{ type: string; text?: string }>; isError?
  : boolean }): void {
  try {
    const text = out.content.find((c) => c.type === "text")?.text ?? "{}";
    const r = JSON.parse(text) as Record<string, unknown>;
    const clipStr = (v: unknown) => typeof v === "string"
      ? sanitizeToolTraceText(v.replaceAll(token, token ? "[token redacted]" : "")).slice(0, 300)
      : undefined;
    trace("tool.result", {
      tool,
      call_id: callId,
      token_fp: session?.fp ?? (token ? fingerprint(token) : null),
      turn_id: session?.nativeOwner?.owner.turnId ?? session?.turnId ?? null,
      backend: r.backend,
      native_thread_id: session?.nativeOwner?.owner.threadId,
      ok: !out.isError && r.error === undefined && (r.executed !== false || tool === "codex_tool_inventory"),
      command: Array.isArray(r.command) ? clipStr((r.command as unknown[]).map(String).join(" ")) : undefined,
      exit_code: typeof r.exit_code === "number" ? r.exit_code : undefined,
      timed_out: r.timed_out === true ? true : undefined,
      duration_ms: typeof r.duration_ms === "number" ? r.duration_ms : undefined,
      files: Array.isArray(r.files) ? (r.files as unknown[]).map((value) => clipStr(String(value))).slice(0, 20) : undefined,
      path: clipStr(r.path),
      bytes: typeof r.bytes === "number" ? r.bytes : undefined,
      error: clipStr(r.error),
      error_code: clipStr(r.error_code),
    });
  } catch {
    /* la traza nunca rompe la tool */
  }
}

/**
 * Estado real de un token que findSessionByToken() no devolvió. Un token puede faltar porque nunca
 * existió, porque caducó o porque su sesión padre ya no está; el remedio cambia en cada caso.
 * `findSessionByToken` devuelve null para los tres, así que aquí se mira el registro directamente.
 */
function sessionDiagnosis(token: string): Record<string, unknown> {
  const base = { readonly_backend: isReadOnly, session_state: "absent" as string };
  if (!token) return { ...base, error_code: "SESSION_TOKEN_MISSING" };
  let rows: CodexSession[];
  try {
    rows = readSessions();
  } catch {
    return { ...base, error_code: isReadOnly ? "BACKEND_READONLY" : "BACKEND_UNAVAILABLE" };
  }
  const recorded = rows.find((s) => {
    const a = Buffer.from(s.token);
    const b = Buffer.from(token);
    return a.length === b.length && a.equals(b);
  });
  if (!recorded) return { ...base, error_code: isReadOnly ? "BACKEND_READONLY" : "SESSION_NOT_FOUND" };
  const parentGone = recorded.kind === "turn" && Boolean(recorded.parent)
    && !rows.some((p) => p.fp === recorded.parent && p.kind !== "turn" && !isExpired(p));
  if (parentGone) return { ...base, session_state: "closed", error_code: "SESSION_CLOSED", parent: recorded.parent };
  if (isExpired(recorded)) {
    return { ...base, session_state: "expired", error_code: "SESSION_EXPIRED", expired_at: recorded.expiresAt ?? null };
  }
  // Existe y no ha caducado, pero este backend no la puede atender.
  return {
    ...base,
    session_state: isReadOnly ? "readonly" : "ready",
    error_code: isReadOnly ? "BACKEND_READONLY" : "SESSION_READY",
    backend_note: isReadOnly
      ? "Este backend corre en solo lectura (--readonly) y no expone shell ni mutaciones."
      : "La sesión es válida pero este backend no la está sirviendo; revisa que el tunnel apunte al backend correcto.",
  };
}

/** Traduce un estado de sesión al catálogo tipado de errores del puente. */
function bridgeErrorCodeFor(state: string): BridgeErrorCode {
  switch (state) {
    case "SESSION_TOKEN_MISSING": return "turn_token_missing";
    case "SESSION_EXPIRED": return "permission_expired";
    case "SESSION_CLOSED": return "transport_session_terminated";
    case "BACKEND_READONLY": return "session_read_only";
    default: return "turn_token_unknown";
  }
}

function describeMissingSession(token: string): string {
  const d = sessionDiagnosis(token);
  switch (d.error_code) {
    case "SESSION_TOKEN_MISSING": return "SESSION_TOKEN_MISSING: falta turn_token";
    case "SESSION_EXPIRED": return "SESSION_EXPIRED: el token caducó";
    case "SESSION_CLOSED": return "SESSION_CLOSED: la sesión padre ya no existe";
    case "BACKEND_READONLY": return "BACKEND_READONLY: este backend no expone la sesión";
    case "BACKEND_UNAVAILABLE": return "BACKEND_UNAVAILABLE: no se pudo leer el registro de sesiones";
    case "SESSION_READY": return "SESSION_READY: sesión válida, pero otro backend la atiende";
    default: return "SESSION_NOT_FOUND: el token no corresponde a ninguna sesión";
  }
}

/** Resultado MCP compatible con el SDK (el `type` debe ser literal, no `string`). */
type McpToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** Owns the call identity for one MCP dispatch and its matching receipt. */
async function tracedCall(
  tool: string,
  input: Record<string, unknown>,
  dispatch: (session: CodexSession | null, callId: string) => Promise<McpToolResult> | McpToolResult,
): Promise<McpToolResult> {
  const callId = randomUUID();
  const session = sessionFrom(input, tool, callId);
  const token = String(input[turnKey] ?? "");
  // Aislamiento de taint: el dispatch corre en el ámbito de la sesión ESTABLE (el padre de un turno,
  // no el turno efímero) para que markTainted() escriba en el archivo de esa sesión y no en el global.
  // Así lo que lee GPT no bloquea a Neon, y checkGate() de este mismo dispatch ve su propia procedencia.
  const taintScope = sessionTaintScope(session);
  const run = () => dispatch(session, callId);
  try {
    // El diagnóstico de transporte de origin/main se conserva; el dispatch corre dentro del ámbito
    // de taint de la sesión para que markTainted() no escriba en el estado global.
    const ran = await (taintScope ? runWithTaintScope(taintScope, run) : run());
    const result = withDiagnosis(tool, session, token, ran);
    traceResult(session, tool, callId, token, result);
    return result;
  } catch (error) {
    const result = withDiagnosis(tool, session, token, fail(`tool dispatch failed: ${String(error)}`));
    traceResult(session, tool, callId, token, result);
    return result;
  }
}

/**
 * Si la tool fallo, adjunta `diagnosis` (codigo estable + causa + remedio, src/bridge-errors.ts) para
 * que el modelo explique QUE fallo y QUIEN lo arregla, y lo deja en audit/errors.jsonl. Nunca rompe
 * la tool: ante cualquier problema devuelve el resultado tal cual.
 */
function withDiagnosis<T extends { content: Array<{ type: string; text?: string }>; isError?: boolean }>(
  tool: string, session: CodexSession | null, token: string, out: T): T {
  try {
    const idx = out.content.findIndex((c) => c.type === "text");
    if (idx < 0) return out;
    const r = JSON.parse(out.content[idx]!.text ?? "{}") as Record<string, unknown>;
    if (!r || typeof r !== "object" || Array.isArray(r) || r.diagnosis !== undefined) return out;
    const stub = !session && r.executed === false && typeof r.stderr === "string" && /V1 stub/.test(r.stderr);
    const message = typeof r.error === "string" ? r.error : stub ? String(r.stderr) : null;
    if (!out.isError && message === null) return out;
    const text = (message ?? "error sin detalle").replaceAll(token || "\u0000", "[token redacted]");
    const diagnosis = diagnose(text);
    recordError(tool, text, { session: session ? `${session.label}[${session.fp}]` : null, code: diagnosis.code });
    const content = [...out.content];
    content[idx] = { ...content[idx]!, text: JSON.stringify({ ...r, diagnosis }) };
    return { ...out, content };
  } catch {
    return out;
  }
}

function sessionMeta(session: CodexSession) {
  return { fp: session.fp, label: session.label, cwd: session.cwd, writable: session.writable };
}

function isAdminSession(session: CodexSession): boolean {
  if (!adminEnabled() || session.nativeOwner) return false;
  if (isAdminLabel(session.label)) return true;
  return !!session.parent && readSessions().some((s) => s.fp === session.parent && isAdminLabel(s.label) && !isExpired(s));
}

function clip(text: string, max = 64 * 1024): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[truncado ${text.length - max} bytes]`;
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = typeof v === "number" ? v : Number(v ?? "");
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

async function runExec(session: CodexSession, command: unknown, cwdArg: unknown, background?: unknown, captureMs?: unknown) {
  if (!Array.isArray(command) || command.length === 0 || command.some((c) => typeof c !== "string" || !c.trim())) {
    return fail("command debe ser un argv no vacio de strings");
  }
  const admin = isAdminSession(session);
  const workdir = admin ? resolve(session.cwd, typeof cwdArg === "string" && cwdArg ? cwdArg : ".")
    : resolveWithinReal(session.cwd, typeof cwdArg === "string" && cwdArg ? cwdArg : ".");
  if (!workdir || !existsSync(workdir) || !statSync(workdir).isDirectory()) {
    return fail(`cwd fuera del workspace o inexistente: ${String(cwdArg ?? ".")}`, { session: sessionMeta(session) });
  }
  const blocked = await checkExecGuard(command as string[], workdir);
  if (blocked) return fail(blocked, { executed: false, session: sessionMeta(session) });
  const launch = admin ? { argv: command as string[], backend: "none" as const, env: scrubbedEnv(process.env) }
    : sandboxPlan(session, workdir, command as string[]);
  if (!launch) {
    return fail(`fail-closed: ${sandboxUnavailableReason()} (sin sandbox no se ejecuta; CODEX_WEB_HTTP_SANDBOX=off solo habilita sesiones writable)`,
      { session: sessionMeta(session) });
  }
  const { argv } = launch;
  const sandbox = launch.backend === "none" ? "none" : sandboxLabel(session);
  const started = Date.now();
  if (background === true) {
    // Proceso persistente: stdin abierto, exec_id para codex_write_stdin.
    // NO sufre el timeout de foreground; lo limita el TTL del registro.
    let raw: ReturnType<typeof Bun.spawn> | undefined;
    try {
      raw = Bun.spawn(argv, {
        cwd: workdir,
        stdout: "pipe",
        stderr: "pipe",
        stdin: "pipe",
        env: launch.env ?? process.env,
      });
      watchSandboxProcess(launch, raw.exited);
      const proc: BgProc = {
        pid: raw.pid,
        stdin: raw.stdin as unknown as BgProc["stdin"],
        stdout: raw.stdout as unknown as BgProc["stdout"],
        stderr: raw.stderr as unknown as BgProc["stderr"],
        kill: (signal) => { stopSandboxPlan(launch); raw.kill(signal); },
        exited: raw.exited,
        idleOutputMs: launch.backend === "docker" || launch.backend === "codex-windows" ? 1000 : 250,
      };
      const rootFp = session.parent ?? session.fp;
      const rec = registerLiveExec({ sessionFp: rootFp, command: command as string[], cwd: workdir, proc, persistent: admin });
      trace("exec.bg.spawn", { exec_id: rec.id, writable: session.writable, workdir });
      const initial = await drain(rec, clampInt(captureMs, 0, 5000, 1500));
      return jsonText({
        executed: true,
        background: true,
        exec_id: rec.id,
        sandbox,
        session: sessionMeta(session),
        command,
        cwd: workdir,
        stdout: clip(initial.stdout),
        stderr: clip(initial.stderr),
        alive: initial.alive,
        exit_code: initial.exitCode,
        expires_at: new Date(rec.expiresAt).toISOString(),
        duration_ms: Date.now() - started,
      });
    } catch (err) {
      // registerLiveExec puede fallar después de que el watcher marque el
      // sandbox como observado; en ese estado stopSandboxPlan ya no mata el
      // proceso nativo. Cierra también el hijo directo para no dejarlo huérfano.
      if (raw) {
        try {
          raw.kill();
          await raw.exited;
        } catch {
          /* se conserva el error original de registro/spawn */
        }
      }
      stopSandboxPlan(launch);
      return fail(`background spawn fallo: ${String(err)}`, { session: sessionMeta(session) });
    }
  }
  const execTimeoutMs = Number(process.env.CODEX_WEB_HTTP_EXEC_TIMEOUT_MS ?? "") || 60_000;
  let timedOut = false;
  try {
    // Async (no spawnSync): el server MCP no puede bloquear su event loop
    // (visto 2026-10-06: spawnSync con timeout dejaba el turno sin respuesta).
    const proc = Bun.spawn(argv, {
      cwd: workdir,
      stdout: "pipe",
      stderr: "pipe",
      env: launch.env ?? process.env,
    });
    watchSandboxProcess(launch, proc.exited);
    trace("exec.spawn", { writable: session.writable, workdir });
    const timer = admin ? undefined : setTimeout(() => {
      timedOut = true;
      trace("exec.kill", {});
      stopSandboxPlan(launch);
      proc.kill();
    }, execTimeoutMs);
    // Drain both pipes concurrently: waiting for stdout EOF before reading
    // stderr can deadlock a child that fills its stderr pipe.
    const stdoutPromise = new Response(proc.stdout).text();
    const stderrPromise = new Response(proc.stderr).text();
    const [stdout, stderr, exitCode] = await Promise.all([stdoutPromise, stderrPromise, proc.exited]);
    trace("exec.stdout", { len: stdout.length });
    trace("exec.stderr", { len: stderr.length });
    trace("exec.exited", { exitCode, timedOut });
    clearTimeout(timer);
    return jsonText({
      executed: true,
      sandbox,
      session: sessionMeta(session),
      command,
      cwd: workdir,
      exit_code: exitCode,
      timed_out: timedOut,
      stdout: clip(stdout),
      stderr: clip(stderr),
      duration_ms: Date.now() - started,
    });
  } catch (err) {
    stopSandboxPlan(launch);
    return fail(`spawn fallo: ${String(err)}`, { session: sessionMeta(session) });
  }
}

async function runApplyPatch(session: CodexSession, patch: unknown) {
  if (typeof patch !== "string" || !patch.trim()) return fail("patch requerido");
  if (isAdminSession(session)) {
    const native = patch.trimStart().startsWith("*** Begin Patch");
    if (native) {
      try {
        const { applyCodexPatch } = await import("./codex-patch");
        const absolute = patch.replace(/^(\*\*\* (?:Update|Add|Delete) File: )(.+)$/gm,
          (_line, prefix: string, path: string) => `${prefix}${resolve(session.cwd, path.trim())}`);
        const files = applyCodexPatch("/", absolute);
        return jsonText({ executed: true, format: "codex-native", session: sessionMeta(session), files, exit_code: 0 });
      } catch (error) { return fail(`patch admin falló: ${String(error)}`, { executed: false, session: sessionMeta(session) }); }
    }
    try {
      const proc = Bun.spawn(["git", "apply", "--unsafe-paths", "--whitespace=nowarn", "-"], {
        cwd: session.cwd, stdout: "pipe", stderr: "pipe", stdin: "pipe", env: scrubbedEnv(process.env),
      });
      proc.stdin.write(patch.endsWith("\n") ? patch : `${patch}\n`);
      proc.stdin.end();
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return code === 0 ? jsonText({ executed: true, exit_code: code, stdout, stderr, session: sessionMeta(session) })
        : fail(stderr || stdout || `git apply exit ${code}`, { executed: false, exit_code: code, session: sessionMeta(session) });
    } catch (error) { return fail(`patch admin falló: ${String(error)}`, { executed: false, session: sessionMeta(session) }); }
  }
  if (!session.writable) return fail("sesion read-only: apply_patch denegado", { session: sessionMeta(session) });
  const { paths, codexFormat } = patchPaths(patch);
  if (!codexFormat && paths.length === 0) return fail("no se detectaron paths en el patch", { session: sessionMeta(session) });
  for (const p of paths) {
    if (!resolveWithinReal(session.cwd, p)) {
      return fail(`path fuera del workspace: ${p}`, { session: sessionMeta(session) });
    }
  }
  const backend = sandboxBackend();
  const windowsDocker = process.platform === "win32" && backend === "docker";
  const patchModule = windowsDocker ? "/opt/isymcp/src/mcp/codex-patch.ts" : join(import.meta.dir, "codex-patch.ts");
  let patchHelper: string | undefined;
  let patchModuleSpecifier = patchModule;
  if (codexFormat && !windowsDocker) {
    // The sandbox deliberately hides the bridge's home/application tree. Put
    // this one trusted helper in the authorized workspace so Bun can resolve
    // it after that isolation is applied, then remove it on every exit path.
    patchHelper = join(session.cwd, `.isymcp-codex-patch-${randomUUID()}.ts`);
    try {
      writeFileSync(patchHelper, readFileSync(patchModule), { flag: "wx", mode: 0o600 });
    } catch (error) {
      return fail(`no se pudo preparar apply_patch aislado: ${String(error)}`, { session: sessionMeta(session) });
    }
    patchModuleSpecifier = `./${basename(patchHelper)}`;
  }
  const patchRoot = windowsDocker ? "/workspace" : session.cwd;
  const command = codexFormat
    ? ["bun", "-e", `import { applyCodexPatch } from ${JSON.stringify(
      patchModuleSpecifier)}; const patch = await Bun.stdin.text(); try { console.log(JSON.stringify({files: applyCodexPatch(${
      JSON.stringify(patchRoot)}, patch)})); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }`]
    : ["git", "apply", "--whitespace=nowarn", "-"];
  const launch = sandboxPlan(session, session.cwd, command);
  if (!launch) {
    if (patchHelper) { try { unlinkSync(patchHelper); } catch { /* preserve fail-closed result */ } }
    return fail(`fail-closed: ${sandboxUnavailableReason()} (no se aplica el patch fuera del sandbox)`, { session: sessionMeta(session) });
  }
  try {
    // git apply exige newline final; los modelos suelen omitirlo.
    const normalizedPatch = patch.endsWith("\n") ? patch : `${patch}\n`;
    const proc = Bun.spawn(launch.argv, {
      cwd: session.cwd,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "pipe",
      env: launch.env ?? process.env,
    });
    watchSandboxProcess(launch, proc.exited);
    proc.stdin.write(normalizedPatch);
    proc.stdin.end();
    const timer = setTimeout(() => { stopSandboxPlan(launch); proc.kill(); }, 60_000);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (exitCode !== 0) {
      const reason = stderr.trim() || stdout.trim() || `patch termino con exit ${exitCode}`;
      return fail(reason, {
        executed: false,
        ...(codexFormat ? { format: "codex-native" } : {}),
        session: sessionMeta(session),
        files: [...new Set(paths)],
        exit_code: exitCode,
        stdout: clip(stdout),
        stderr: clip(stderr),
      });
    }
    const result = codexFormat && exitCode === 0 ? JSON.parse(stdout) as { files?: string[] } : undefined;
    return jsonText({
      executed: exitCode === 0,
      ...(codexFormat ? { format: "codex-native" } : {}),
      session: sessionMeta(session),
      files: codexFormat ? result?.files ?? paths : [...new Set(paths)],
      exit_code: exitCode,
      stdout: clip(stdout),
      stderr: clip(stderr),
    });
  } catch (err) {
    stopSandboxPlan(launch);
    return fail(`patch sandbox fallo: ${String(err)}`, { session: sessionMeta(session) });
  } finally {
    if (patchHelper) { try { unlinkSync(patchHelper); } catch { /* helper may already be absent */ } }
  }
}

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function runViewImage(session: CodexSession, pathArg: unknown) {
  if (typeof pathArg !== "string" || !pathArg.trim()) return fail("path requerido");
  // Real: un symlink del workspace que apunta afuera no sirve para leer fuera.
  const abs = isAdminSession(session) ? resolve(session.cwd, pathArg) : resolveWithinReal(session.cwd, pathArg);
  if (!abs || !existsSync(abs) || !statSync(abs).isFile()) {
    return fail(`path fuera del workspace o inexistente: ${pathArg}`, { session: sessionMeta(session) });
  }
  const mime = IMAGE_MIME[extname(abs).toLowerCase()];
  if (!mime) return fail("extension no soportada (png/jpg/jpeg/webp/gif)", { session: sessionMeta(session) });
  const bytes = statSync(abs).size;
  if (bytes > 8 * 1024 * 1024) return fail(`imagen demasiado grande: ${bytes} bytes (max 8MB)`);
  const data = readFileSync(abs).toString("base64");
  return {
    content: [
      { type: "image" as const, data, mimeType: mime },
      { type: "text" as const, text: JSON.stringify({ executed: true, session: sessionMeta(session), path: abs, bytes }) },
    ],
  };
}

/** Cuerpo de codex_write_stdin (tambien lo usa codex_tool_call). */
async function runWriteStdin(session: CodexSession, input: Record<string, unknown>) {
  const id = String(input.exec_id ?? "");
  if (!id) return fail("exec_id requerido", { session: sessionMeta(session) });
  const rec = findLive(id);
  if (!rec) return fail("exec_id desconocido o expirado", { session: sessionMeta(session) });
  const rootFp = session.parent ?? session.fp;
  if (rec.sessionFp !== session.fp && rec.sessionFp !== rootFp) return fail("exec_id pertenece a otra sesion", { session: sessionMeta(session) });
  const signal = input.signal === "TERM" || input.signal === "KILL" ? (input.signal as "TERM" | "KILL") : undefined;
  const data = String(input.data ?? "");
  if (rec.exited && !signal && (data.length > 0 || input.close_stdin === true)) {
    return fail("el proceso ya termino", { exec_id: id, exit_code: rec.exitCode, session: sessionMeta(session) });
  }
  if (rec.stdinClosed && !signal && data.length > 0) {
    return fail("el stdin ya esta cerrado", { exec_id: id, session: sessionMeta(session) });
  }
  if (data && readsCommandsFromStdin(rec.command)) {
    const blocked = await checkExecGuard(data, rec.cwd);
    if (blocked) return fail(blocked, { executed: false, exec_id: id, session: sessionMeta(session) });
  }
  const out = await stdinWrite(rec, data, {
    close: input.close_stdin === true,
    signal,
    waitMs: clampInt(input.wait_ms, 0, 10_000, 2_000),
  });
  return jsonText({
    executed: true,
    exec_id: id,
    wrote: out.wrote,
    alive: out.alive,
    exit_code: out.exitCode,
    stdout: clip(out.stdout),
    stderr: clip(out.stderr),
    close_stdin: input.close_stdin === true,
    signal,
    session: sessionMeta(session),
  });
}

/**
 * Nota de catálogo para el modelo. `tools` (8 nativas) no es el catálogo del
 * conector: el proceso registra más tools y el cliente pudo cachear menos. Un
 * `-32602 Tool <x> not found` con la tool presente aquí es desincronización del
 * cliente, no del servidor.
 */
const CATALOG_NOTE =
  "tools = nativas codex_* del contrato. server_tools = TODO lo que este proceso anuncia en tools/list. " +
  "Si el cliente responde -32602 (Tool ... not found) a una tool listada en server_tools, su catálogo está " +
  "desincronizado: refresca/reconecta el conector y, mientras tanto, usa codex_exec o codex_tool_call.";

function serverToolNames(): string[] {
  return [...registeredTools].sort();
}

/** Inventario real de la sesion: solo tools ejecutables, con capacidades. */
function sessionInventory(session: CodexSession) {
  return jsonText({
    session: sessionMeta(session),
    tools: [...CODEX_TOOLS],
    server_tools: serverToolNames(),
    tool_catalog_note: CATALOG_NOTE,
    server: serverIdentity(),
    capabilities: capabilities(contract),
    source: "codex-web-http sessions",
    sandbox: isAdminSession(session) ? "none (admin)" : sandboxLabel(session),
  });
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}

type ToolCallResult = Awaited<ReturnType<typeof dispatchTool>>;
interface CachedToolCall {
  at: number;
  signature: string;
  pending: Promise<ToolCallResult>;
  settled: boolean;
}
/** Retry identity belongs to a session; concurrent retries share the same result. */
const toolCallCache = new Map<string, CachedToolCall>();
const TOOL_CALL_TTL_MS = 10 * 60_000;
const TOOL_CALL_MAX = 64;

function replayToolCall(out: ToolCallResult, wire: string): ToolCallResult {
  return {
    ...out,
    content: out.content.map((item) => {
      if (item.type !== "text") return item;
      try {
        return { ...item, text: JSON.stringify({ ...JSON.parse(item.text), replayed: true, wire_name: wire }) };
      } catch {
        return item;
      }
    }),
  };
}

/** Dispatch local de codex_tool_call a las tools nativas ejecutables. */
async function dispatchTool(session: CodexSession, tool: "codex_exec" | "codex_write_stdin" | "codex_apply_patch" | "codex_view_image" | "codex_tool_inventory",
  args: Record<string, unknown>) {
  switch (tool) {
    case "codex_exec":
      return runExec(session, args.command, args.cwd, args.background, args.capture_ms);
    case "codex_apply_patch":
      return runApplyPatch(session, args.patch);
    case "codex_view_image":
      return runViewImage(session, args.path);
    case "codex_write_stdin":
      return runWriteStdin(session, args);
    case "codex_tool_inventory":
      return sessionInventory(session);
  }
}

async function runToolCall(session: CodexSession, input: Record<string, unknown>) {
  const wire = String(input.wire_name ?? "");
  // shell_exec por esta via: ChatGPT expone el contrato codex_* y NO siempre anuncia
  // shell_exec en su catalogo, asi que el modelo se quedaba sin acceso al host y el
  // unico camino era codex_exec (sandbox). Reproducido 2026-11-29: la tool directa
  // existia en tools/list (has_shell_exec:true) pero el modelo no la veia, y
  // codex_tool_call("shell_exec") devolvia "tool no soportada por el harness".
  // Se ejecuta con la MISMA identidad de sesion y la MISMA puerta que la tool directa.
  const isShell = wire === "shell_exec" || wire === "shell";
  const tool = WIRE_ALIASES[wire] as ToolName | undefined;
  if (!isShell && (!tool || (tool !== "codex_exec" && tool !== "codex_write_stdin" && tool !== "codex_apply_patch" && tool !== "codex_view_image" &&
    tool !== "codex_tool_inventory"))) {
    return fail(`tool no soportada por el harness: ${wire}; usa codex_tool_inventory para ver las disponibles (o wire_name "shell_exec")`, { session: sessionMeta(session) });
  }
  // arguments: objeto directo, o JSON de arguments en input (tool "custom").
  let args: Record<string, unknown> = {};
  if (input.arguments !== undefined && input.arguments !== null && typeof input.arguments === "object" && !Array.isArray(input.arguments)) {
    args = input.arguments as Record<string, unknown>;
  } else if (typeof input.input === "string" && input.input.trim()) {
    try {
      const parsed: unknown = JSON.parse(input.input);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return fail("input debe ser un objeto JSON de arguments", { session: sessionMeta(session) });
      }
      args = parsed as Record<string, unknown>;
    } catch {
      return fail("input no es un JSON valido de arguments", { session: sessionMeta(session) });
    }
  }
  if (isShell) {
    const shape = z.object({
      command: z.string().min(1).describe("Comando de shell o bash a ejecutar"),
      cwd: z.string().optional(),
      timeout_ms: z.number().int().min(1000).max(300000).optional(),
    });
    const shellCheck = shape.safeParse(args);
    if (!shellCheck.success) {
      const detail = shellCheck.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      return fail(`arguments no validos para shell_exec: ${detail}`, { session: sessionMeta(session) });
    }
    const result = await executeShellCommand({
      command: shellCheck.data.command,
      cwd: shellCheck.data.cwd,
      timeoutMs: shellCheck.data.timeout_ms,
      sessionFp: session.fp,
    });
    return jsonText(result);
  }
  // Validar contra el contrato de la tool (misma shape que el registro).
  // El guard de arriba ya excluyo codex_tool_call / turn_start / turn_complete; el cast
  // conserva ese estrechamiento despues del atajo de shell_exec.
  const harnessTool = tool as Exclude<ToolName, "codex_tool_call" | "codex_turn_start" | "codex_turn_complete">;
  const check = z.object(S[harnessTool]).safeParse({ [turnKey]: input[turnKey], ...args });
  if (!check.success) {
    const detail = check.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    return fail(`arguments no validos para ${harnessTool}: ${detail}`, { session: sessionMeta(session) });
  }
  const callId = typeof input.call_id === "string" ? input.call_id : null;
  if (!callId) return dispatchTool(session, harnessTool, args);
  const cacheKey = `${session.fp}|${callId}`;
  // Ignore nested tokens: authority always comes from the outer authorized session.
  const validatedArgs = { ...check.data };
  delete validatedArgs[turnKey];
  const signature = `${harnessTool}|${stableStringify(validatedArgs)}`;
  const now = Date.now();
  for (const [key, entry] of toolCallCache) {
    if (entry.settled && now - entry.at >= TOOL_CALL_TTL_MS) toolCallCache.delete(key);
  }
  const hit = toolCallCache.get(cacheKey);
  if (hit) {
    if (hit.signature !== signature) {
      return fail("call_id ya utilizado con otra tool o arguments", { session: sessionMeta(session) });
    }
    return replayToolCall(await hit.pending, wire);
  }
  if (toolCallCache.size >= TOOL_CALL_MAX) {
    const removable = [...toolCallCache].find(([, entry]) => entry.settled);
    if (removable) toolCallCache.delete(removable[0]);
    else return fail("limite de tool calls pendientes alcanzado", { session: sessionMeta(session) });
  }
  // Publish before dispatch starts so a retry cannot cross the await boundary twice.
  const entry: CachedToolCall = {
    at: now, signature, settled: false,
    pending: Promise.resolve().then(() => dispatchTool(session, harnessTool, validatedArgs)),
  };
  toolCallCache.set(cacheKey, entry);
  try {
    return await entry.pending;
  } finally {
    entry.settled = true;
    entry.at = Date.now();
  }
}

function runQueueLeaseTool(tool: string, token: string, input: Record<string, unknown>) {
  const res = handleQueueLeaseMcpCall(tool, token, input);
  if (res.isError) {
    return fail(String(res.payload.error ?? "DENY"), res.payload);
  }
  return jsonText(res.payload);
}

if (!isReadOnly) {
server.registerTool(
  "codex_turn_start",
  {
    description: TOOL_DESCRIPTIONS.codex_turn_start,
    inputSchema: S.codex_turn_start,
  },
  async (input: Record<string, unknown>): Promise<any> => tracedCall("codex_turn_start", input, async (session) => {
    const token = String(input[turnKey] ?? "");
    if (!token) return fail(`${turnKey} requerido`);
    if (session?.nativeOwner) return routeNativeTool(session, "codex_turn_start", input, contract as "native" | "safe");
    if (session) {
      try {
        const bootstrap = readMcpBootstrap();
        const request = readSessionRequest(session);
        return jsonText({ started: true, session: sessionMeta(session), bootstrap, ...(request ? { request } : {}) });
      } catch (err) {
        return fail(`local bootstrap failed: ${String(err)}`, { session: sessionMeta(session) });
      }
    }
    if (isQueueLeaseToken(token)) return runQueueLeaseTool("codex_turn_start", token, input);
    // TOKEN NO RECONOCIDO: nunca devolver éxito silencioso (el stub `started:true` de V1 engañaba
    // al modelo: creía tener sesión y no había ni bootstrap ni ejecución). Se distingue "no existe"
    // de "existe pero caducó/está cerrada" porque el remedio es distinto en cada caso, y el fallo
    // queda registrado para el diagnóstico del puente.
    const diagnosis = sessionDiagnosis(token);
    // Se mapea el estado al catálogo de errores del puente para que el diagnóstico del Control Center
    // siga funcionando (no todos mis estados tienen código propio allí).
    recordError("codex_turn_start", String(diagnosis.error_code ?? "turn_token_unknown"), {
      session: null,
      code: bridgeErrorCodeFor(String(diagnosis.error_code ?? "")),
    });
    return fail(describeMissingSession(token), diagnosis);
  }),
);

server.registerTool(
  "codex_exec",
  {
    description: TOOL_DESCRIPTIONS.codex_exec,
    inputSchema: S.codex_exec,
  },
  async (input: Record<string, unknown>): Promise<any> => tracedCall("codex_exec", input, async (session) => {
    const token = String(input[turnKey] ?? "");
    if (!token) return fail(`${turnKey} requerido`);
    if (session?.nativeOwner) return routeNativeTool(session, "codex_exec", input, contract as "native" | "safe");
    if (session) return runExec(session, input.command, input.cwd, input.background, input.capture_ms);
    if (isQueueLeaseToken(token)) return runQueueLeaseTool("codex_exec", token, input);
    // TOKEN NO ATENDIBLE POR ESTE BACKEND: mismo diagnóstico tipado que codex_turn_start.
    // El stub V1 ("broker not connected") mentía sobre la causa: un token de turno caducado a
    // los 15 min se veía idéntico a un backend equivocado, y esa ambigüedad mandó el diagnóstico
    // hacia permisos/workspace/conector durante semanas (2026-11-28, @fail#e60c).
    const diagnosis = sessionDiagnosis(token);
    recordError("codex_exec", String(diagnosis.error_code ?? "turn_token_unknown"), {
      session: null,
      code: bridgeErrorCodeFor(String(diagnosis.error_code ?? "")),
    });
    return fail(describeMissingSession(token), {
      turn_token: token,
      requested: input.command,
      executed: false,
      diagnosis,
      server: serverIdentity(),
    });
  }),
);

server.registerTool(
  "codex_turn_complete",
  {
    description: TOOL_DESCRIPTIONS.codex_turn_complete,
    inputSchema: S.codex_turn_complete,
  },
  async (input: Record<string, unknown>): Promise<any> => tracedCall("codex_turn_complete", input, async (session) => {
    const token = String(input[turnKey] ?? "");
    const response = String(input.response ?? "");
    if (!token || !response) {
      return fail(`${turnKey} y response requeridos`);
    }
    if (session?.nativeOwner) return routeNativeTool(session, "codex_turn_complete", input, contract as "native" | "safe");
    if (session) {
      // Cerrar el turno no deja procesos huérfanos de esa sesion.
      const killed = isAdminSession(session) ? 0 : killSessionExecs(session.fp);
      return jsonText({ completed: true, session: sessionMeta(session), live_execs_killed: killed });
    }
    if (isQueueLeaseToken(token)) return runQueueLeaseTool("codex_turn_complete", token, input);
    return jsonText({ completed: true, turn_token: token, server: serverIdentity() });
  }),
);

server.registerTool(
  "codex_tool_inventory",
  {
    description: TOOL_DESCRIPTIONS.codex_tool_inventory,
    inputSchema: S.codex_tool_inventory,
  },
  async (input: Record<string, unknown>): Promise<any> => tracedCall("codex_tool_inventory", input, async (session) => {
    if (session?.nativeOwner) return routeNativeTool(session, "codex_tool_inventory", input, contract as "native" | "safe");
    if (session) {
      return sessionInventory(session);
    }
    const token = String(input[turnKey] ?? "");
    if (isQueueLeaseToken(token)) return runQueueLeaseTool("codex_tool_inventory", token, input);
    // Modo stub (token sin sesion): NADA es ejecutable. No se anuncian
    // tools que no corren; se dice como conseguir una sesion real.
    return jsonText({
      tools: [],
      server_tools: serverToolNames(),
      tool_catalog_note: CATALOG_NOTE,
      server: serverIdentity(),
      source: "codex-web-http V1 stub",
      reason: `${turnKey} no corresponde a una sesion registrada: en modo stub nada es ejecutable (isymcp session mint --cwd <dir> --write)`,
    });
  }),
);

server.registerTool(
  "codex_write_stdin",
  {
    description: TOOL_DESCRIPTIONS.codex_write_stdin,
    inputSchema: S.codex_write_stdin,
  },
  async (input: Record<string, unknown>): Promise<any> => tracedCall("codex_write_stdin", input, async (session) => {
    if (session?.nativeOwner) return routeNativeTool(session, "codex_write_stdin", input, contract as "native" | "safe");
    if (session) return runWriteStdin(session, input);
    const token = String(input[turnKey] ?? "");
    if (isQueueLeaseToken(token)) return runQueueLeaseTool("codex_write_stdin", token, input);
    return jsonText({
      turn_token: input[turnKey],
      receipt: "V1: broker no implementado",
    });
  }),
);

server.registerTool(
  "codex_apply_patch",
  {
    description: TOOL_DESCRIPTIONS.codex_apply_patch,
    inputSchema: S.codex_apply_patch,
  },
  async (input: Record<string, unknown>): Promise<any> => tracedCall("codex_apply_patch", input, async (session) => {
    if (session?.nativeOwner) return routeNativeTool(session, "codex_apply_patch", input, contract as "native" | "safe");
    if (session) return runApplyPatch(session, input.patch);
    const token = String(input[turnKey] ?? "");
    if (isQueueLeaseToken(token)) return runQueueLeaseTool("codex_apply_patch", token, input);
    return jsonText({
      turn_token: input[turnKey],
      receipt: "V1: broker no implementado",
    });
  }),
);

server.registerTool(
  "codex_view_image",
  {
    description: TOOL_DESCRIPTIONS.codex_view_image,
    inputSchema: S.codex_view_image,
  },
  async (input: Record<string, unknown>): Promise<any> => tracedCall("codex_view_image", input, async (session) => {
    if (session?.nativeOwner) return routeNativeTool(session, "codex_view_image", input, contract as "native" | "safe");
    if (session) return runViewImage(session, input.path);
    const token = String(input[turnKey] ?? "");
    if (isQueueLeaseToken(token)) return runQueueLeaseTool("codex_view_image", token, input);
    return jsonText({
      turn_token: input[turnKey],
      receipt: "V1: broker no implementado",
    });
  }),
);

server.registerTool(
  "codex_tool_call",
  {
    title: "Call any tool from the current Codex harness",
    description: TOOL_DESCRIPTIONS.codex_tool_call,
    inputSchema: S.codex_tool_call,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async (input: Record<string, unknown>): Promise<any> => tracedCall("codex_tool_call", input, async (session) => {
    if (session?.nativeOwner) return routeNativeTool(session, "codex_tool_call", input, contract as "native" | "safe");
    if (session) return runToolCall(session, input);
    const token = String(input[turnKey] ?? "");
    if (isQueueLeaseToken(token)) return runQueueLeaseTool("codex_tool_call", token, input);
    return jsonText({
      turn_token: input[turnKey],
      wire_name: input.wire_name,
      executed: false,
      receipt: "V1: broker no implementado — la tool llega pero no ejecuta todavia",
    });
  }),
);

const disableAux = process.env.CODEX_WEB_HTTP_DISABLE_AUX_TOOLS === "true" ||
  process.env.CODEX_WEB_HTTP_DISABLE_AUX_TOOLS === "1";
if (!disableAux) {
  registerMediaTools(server);
  registerComfyTools(server);
  registerGitHubTools(server);
  registerOpenSwiftTools(server);
}
registerHandoffTools(server);
// Sesiones de claude-dash / agy-dash: listar (solo lectura) y mandar mensaje (gate agent_spawn).
registerDashSessionTools(server);
// Buzón de `isymcp ask --async`: GPT responde con el token de un uso y despierta al worker.
registerAskMailboxTools(server);
// Memoria persistente ISyMem × ISyMCP (sin turn_token; permisos revocables en memory-policy.json).
// Identidad fijada al canal del túnel (defecto 'chatgpt'; ISYMCP_MEMORY_PINNED_AGENT=none para multi-agente local).
// Block A01: las tools directas `memory_*` y las acciones `memory.*` del gateway comparten la MISMA autoridad.
const serverMemoryOpts = {
  pinnedAgent: process.env.ISYMCP_MEMORY_PINNED_AGENT || "chatgpt",
  transport: (process.env.ISYMCP_MEMORY_PINNED_AGENT?.trim().toLowerCase() === "none" ? "local" : "remote") as "local" | "remote",
};
registerMemoryTools(server, serverMemoryOpts);
// Solo si el usuario creo tablero.json; apagado por defecto (ver src/tablero/config.ts).
registerTableroTools(server);

server.registerTool(
  "spawn_agy_tui",
  {
    description:
      "Abre una consola TUI de Antigravity (agy) en una ventana de terminal visible en el escritorio de Danny para ejecutar una tarea o continuar una sesión coordinada con ISyMCP.",
    inputSchema: {
      prompt: z.string().describe("Instrucción o tarea que ejecutará el nuevo agente"),
      cwd: z.string().optional().describe("Directorio de trabajo (por defecto workspace actual)"),
      title: z.string().optional().describe("Título de la ventana de la terminal"),
      mode: z.enum(["auto", "plan", "accept-edits"]).optional().describe("Modo de ejecución del agente (auto por defecto)"),
      terminal: z.enum(["auto", "gui", "tmux"]).optional().describe("Preferencia de terminal"),
      include_monitor_hint: z.boolean().optional().describe("Si incluye el recordatorio de sincronización con el monitor de ISyMCP"),
      task_id: z.string().optional().describe("ID de tarea para vincular con el monitor de ISyMCP (auto-generado si se omite)"),
      operation_id: z.string().optional().describe("ID de operación asociada en el monitor"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async (input) => {
    const gate = checkGate("agent_spawn", "spawn_agy_tui", { agent: "agy", cwd: input.cwd, prompt: String(input.prompt ?? "") });
    if (!gate.ok) return jsonText({ ok: false, error: "agent_spawn_disabled", message: gate.message });
    const res = await spawnAgyTui({
      prompt: String(input.prompt ?? ""),
      cwd: input.cwd ? String(input.cwd) : undefined,
      title: input.title ? String(input.title) : undefined,
      mode: input.mode as any,
      terminalPreference: input.terminal as any,
      includeMonitorHint: input.include_monitor_hint !== false,
      taskId: input.task_id ? String(input.task_id) : undefined,
      operationId: input.operation_id ? String(input.operation_id) : undefined,
    });
    return jsonText(res);
  }
);

server.registerTool(
  "spawn_agent_tui",
  {
    description:
      "Abre una consola de agente en el escritorio de Danny (ventana visible + tmux) coordinada con ISyMCP: agy, claude, opencode, openisy, isycode, codex, gemini, copilot, droid, kimi, crush, hermes u openclaw. Registra la consola (console_id, PID real, ACK firmado) igual que agy. Las tareas siguientes se envían con isymcp(action='monitor.submit', arguments={console_id, description}).",
    inputSchema: {
      agent: z.string().describe("Agente: agy | claude | opencode | openisy | isycode | codex | gemini | copilot | droid | kimi | crush | hermes | openclaw"),
      prompt: z.string().describe("Instrucción o tarea que ejecutará el nuevo agente"),
      cwd: z.string().optional().describe("Directorio de trabajo (por defecto workspace actual)"),
      title: z.string().optional().describe("Título de la ventana de la terminal"),
      mode: z.enum(["auto", "plan", "accept-edits"]).optional().describe("Solo agy: modo de ejecución"),
      terminal: z.enum(["auto", "gui", "tmux"]).optional().describe("Preferencia de terminal ('tmux' = sin ventana)"),
      include_monitor_hint: z.boolean().optional().describe("Si incluye el protocolo de coordinación con el monitor"),
      task_id: z.string().optional().describe("ID de tarea para el monitor (auto-generado si se omite)"),
      operation_id: z.string().optional().describe("ID de operación asociada en el monitor"),
      dry_run: z.boolean().optional().describe("true: devuelve el comando exacto sin lanzar nada"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async (input) => {
    if (input.dry_run !== true) {
      const gate = checkGate("agent_spawn", "spawn_agent_tui", { agent: String(input.agent ?? "agy"), cwd: input.cwd, prompt: String(input.prompt ?? "") });
      if (!gate.ok) return jsonText({ ok: false, error: "agent_spawn_disabled", message: gate.message });
    }
    const res = await spawnAgentTui({
      agent: String(input.agent ?? "agy"),
      prompt: String(input.prompt ?? ""),
      cwd: input.cwd ? String(input.cwd) : undefined,
      title: input.title ? String(input.title) : undefined,
      mode: input.mode as any,
      terminalPreference: input.terminal as any,
      includeMonitorHint: input.include_monitor_hint !== false,
      taskId: input.task_id ? String(input.task_id) : undefined,
      operationId: input.operation_id ? String(input.operation_id) : undefined,
      dryRun: input.dry_run === true,
    });
    return jsonText(res);
  }
);

server.registerTool(
  "shell_exec",
  {
    description:
      "Ejecuta comandos shell arbitrarios en bash en la máquina de Danny. Soporta comandos de navegación interactiva como 'cd <ruta>' (persistiendo el directorio de trabajo entre turnos), pipes, git, bun, npm, python y scripts del sistema.",
    inputSchema: {
      // El token DEBE estar declarado: el SDK valida y descarta los campos que el inputSchema no
      // conoce, así que sin esto la sesión no se resolvía y la puerta denegaba sin mirar la misión
      // (defecto de routing del diagnóstico: catálogo que anuncia algo que el handler no recibe).
      [turnKey]: z.string().optional().describe("Token de la sesión o del turno; liga la ejecución a su owner y a su ámbito de taint"),
      command: z.string().describe("Comando de shell o bash a ejecutar (ej. 'ls -la', 'cd /ruta', 'git status', 'bun run build')"),
      cwd: z.string().optional().describe("Directorio de trabajo inicial opcional"),
      timeout_ms: z.number().int().min(1000).max(300000).optional().describe("Tiempo límite en milisegundos (por defecto 30000)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async (input) => {
    // shell_exec pasa por la MISMA identidad y el MISMO ámbito de taint que las tools codex_*:
    // si la sesión ya leyó contenido externo, la puerta lo ve aquí (antes leía el taint global y
    // se saltaba el suyo propio). tracedCall deja además la traza de la llamada.
    return tracedCall("shell_exec", input, async (session) => {
      const result = await executeShellCommand({
        command: String(input.command ?? ""),
        cwd: input.cwd ? String(input.cwd) : undefined,
        timeoutMs: input.timeout_ms ? Number(input.timeout_ms) : undefined,
        sessionFp: session?.fp,
      });
      return jsonText(result);
    });
  }
);

// Universal Gateway estilo REA: expone la herramienta unificada `isymcp` con glosario interactivo
// El gateway `isymcp` (GitHub, medios, shell.*) NO pasa por tracedCall, pero sí marca taint cuando
// entrega contenido externo. Se envuelve aquí para que esa marca caiga en el ámbito de la sesión que
// hizo la llamada y no en un archivo global que bloquearía a todos los agentes de la máquina (G1).
registerIsyMcpGateway(server, {
  resolveScope: (input) => sessionTaintScope(sessionFrom(input as Record<string, unknown>, "isymcp", randomUUID())),
  memoryOptions: serverMemoryOpts,
});
}

// Control Center y tarjetas de ChatGPT Apps según el perfil del servidor
registerControlCenterMcpTools(server, { readOnly: isReadOnly });
registerVideoCardTools(server);
registerGitHubCardTool(server);

// Métricas de procesos (ISyTask) y mensajes a una consola registrada: tools tipadas delgadas sobre
// las acciones process.* / tui.message del gateway (mismo backend, mismos gates).
registerProcessConsoleTools(server);
if (!isReadOnly) registerIphoneTools(server);

// Recurso oficial: Protocolo de coordinación de agentes
server.resource(
  "isymcp_agents_protocol",
  "isymcp://protocol/agents.md",
  { mimeType: "text/markdown", description: "Protocolo oficial de bootstrap para agentes coordinados por ISyMCP y ChatGPT" },
  async () => ({
    contents: [
      {
        uri: "isymcp://protocol/agents.md",
        mimeType: "text/markdown",
        text: ISYMCP_AGENT_PROTOCOL_MD,
      },
    ],
  }),
);

const transport = new StdioServerTransport();
await server.connect(transport);
// Traza de `tools/list`: antes solo se trazaba tools/call, asi que cuando ChatGPT dice que
// "refresco el catalogo" no habia forma de saber si el pedido llego a ESTE backend (un Refresh que
// no llega es un snapshot viejo en la nube; uno que llega y devuelve 45 es filtro de alla). Se
// envuelve el transport (API publica) y no internals del SDK: se recuerda el id de cada
// tools/list que entra y se traza la respuesta cuando sale.
{
  const t = transport as unknown as {
    onmessage?: (m: unknown, extra?: unknown) => void;
    send: (m: unknown) => Promise<void>;
  };
  const listIds = new Set<number | string>();
  // tools/call de TODAS las tools (las registradas fuera de main.ts, como process_top, console_list o
  // ask_reply, no pasan por sessionFrom y no dejaban rastro). Solo nombre, id y resultado: nunca argumentos.
  const callIds = new Map<number | string, { tool: string; t0: number }>();
  const origOn = t.onmessage?.bind(t);
  if (origOn) {
    t.onmessage = (m, extra) => {
      const msg = m as { id?: number | string; method?: string; params?: { name?: unknown } };
      if (msg?.method === "tools/list" && msg.id !== undefined) listIds.add(msg.id);
      if (msg?.method === "tools/call" && msg.id !== undefined) {
        const tool = typeof msg.params?.name === "string" ? msg.params.name.slice(0, 80) : "?";
        callIds.set(msg.id, { tool, t0: Date.now() });
        trace("rpc.call", { pid: process.pid, tool, rpc_id: msg.id });
      }
      return origOn(m, extra);
    };
  }
  const origSend = t.send.bind(t);
  t.send = async (m) => {
    const msg = m as { id?: number | string; result?: { tools?: { name: string }[]; isError?: boolean }; error?: unknown };
    if (msg?.id !== undefined && listIds.delete(msg.id)) {
      const names = Array.isArray(msg.result?.tools) ? msg.result!.tools!.map((x) => x.name) : [];
      trace("tools.list", { pid: process.pid, count: names.length, has_shell_exec: names.includes("shell_exec") });
    }
    const call = msg?.id !== undefined ? callIds.get(msg.id) : undefined;
    if (call) {
      callIds.delete(msg.id!);
      trace("rpc.result", { pid: process.pid, tool: call.tool, rpc_id: msg.id, ok: !msg.error && msg.result?.isError !== true, ms: Date.now() - call.t0 });
    }
    return origSend(m);
  };
}
// Todas las tools ya estan registradas: aviso estandar de que el catalogo puede diferir del snapshot.
try {
  await server.sendToolListChanged();
  trace("tools.list_changed", { pid: process.pid, tools: registeredTools.size });
} catch (err) {
  console.error(`[codex-web-http MCP] list_changed no emitido: ${String(err)}`);
}
console.error(`[codex-web-http MCP] contract=${contract} broker=${brokerSocketPath} sandbox=${sandboxAvailable() ? sandboxLabel({
  writable: false }) : "unavailable"}`);
trace("startup", { pid: process.pid, contract, sandbox: sandboxAvailable() ? sandboxLabel({ writable: false }) : "unavailable" });
