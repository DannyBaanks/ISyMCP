// src/console-message.ts — Mensaje de texto literal a UNA consola TUI registrada (tui.message).
//
// Diferencias con tui.send (que se conserva tal cual, sin autoridad nueva):
//   - Destino SOLO por console_id exacto del registro. Nunca sesión/socket/pane arbitrarios,
//     PID desnudo, ventana activa, teclas globales, shell ni terminal genérica.
//   - Texto literal: se rechazan controles (ESC, CR suelto, C1, DEL...) y los caracteres que al
//     inicio cambian el modo del editor (/ ! # ?). Nada se interpreta como comando.
//   - Cerca del envío se valida: sesión tmux exacta (=nombre) en el socket registrado, pane único
//     cuyo PID es el agente registrado, identidad del proceso (starttime dentro de la ventana de
//     lanzamiento: PID no reciclado), el agente en primer plano del TTY, y la pantalla: el editor
//     de mensajes VACÍO (ni diálogo de confirmación, ni modo shell, ni texto a medio escribir).
//     Si el adaptador de esa TUI no lo distingue de forma fiable, se rehúsa.
//   - Serialización por destino (lock), message_id idempotente y recibo HMAC sin el texto.
//   - Estados honestos: PREPARED → DELIVERED_TO_EDITOR → SUBMITTED. ACKNOWLEDGED solo existiría con
//     un ACK real de la TUI; hoy ninguna lo emite, así que nunca se declara. Si un paso queda incierto
//     NO se reinyecta: el reintento con el mismo message_id devuelve el recibo existente.
import type { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { appendConsoleEvent, consolesDir, getConsole, type ConsoleRecord } from "./console-registry";
import { hmacHex, randomHex, sha256Hex } from "./crypto";

export const MESSAGE_MAX_CHARS = 4000;
export const MESSAGE_MAX_BYTES = 16 * 1024;
export const MESSAGE_MAX_LINES = 200;
const CONSOLE_ID_RE = /^con-[a-f0-9]{8}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9._:-]{8,64}$/;

export type MessageState =
  | "PREPARED"
  | "DELIVERED_TO_EDITOR"
  | "SUBMITTED"
  | "PASTE_UNCERTAIN"
  | "SUBMIT_UNCERTAIN"
  | "REFUSED"
  | "FAILED";

export function consoleMessageDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.ISYMCP_DISABLE_CONSOLE_MESSAGE === "1";
}

// ---------------------------------------------------------------------------------------------
// Texto literal

export type TextCheck = { ok: true; text: string; chars: number; lines: number; bytes: number } | { ok: false; reason: string };

/** Valida y normaliza (CRLF → LF). Devuelve el motivo exacto del rechazo. */
export function validateMessageText(raw: unknown): TextCheck {
  if (typeof raw !== "string") return { ok: false, reason: "text_required" };
  const text = raw.replace(/\r\n/g, "\n");
  if (!text.trim()) return { ok: false, reason: "text_empty" };
  const chars = [...text].length;
  if (chars > MESSAGE_MAX_CHARS) return { ok: false, reason: `text_too_long: ${chars} > ${MESSAGE_MAX_CHARS} caracteres` };
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MESSAGE_MAX_BYTES) return { ok: false, reason: `text_too_large: ${bytes} > ${MESSAGE_MAX_BYTES} bytes` };
  const lines = text.split("\n").length;
  if (lines > MESSAGE_MAX_LINES) return { ok: false, reason: `text_too_many_lines: ${lines} > ${MESSAGE_MAX_LINES}` };
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    // ESC (secuencias, fin de bracketed paste), CR suelto (= Enter), C0 salvo \n \t, DEL y C1.
    if ((c < 0x20 && c !== 0x0a && c !== 0x09) || c === 0x7f || (c >= 0x80 && c <= 0x9f)) {
      return { ok: false, reason: `text_control_char: U+${c.toString(16).padStart(4, "0").toUpperCase()}` };
    }
  }
  // Al inicio del editor estos caracteres cambian de modo (slash command, shell, memoria, ayuda).
  const first = text.trimStart()[0];
  if (first && "/!#?".includes(first)) return { ok: false, reason: `text_mode_prefix: '${first}' al inicio cambia el modo del editor` };
  return { ok: true, text, chars, lines, bytes };
}

// ---------------------------------------------------------------------------------------------
// Adaptadores de pantalla por TUI

export type ScreenState = "editor_empty" | "editor_not_empty" | "confirmation" | "shell_mode" | "unknown";
export interface ScreenReading {
  state: ScreenState;
  busy: boolean;
  /** Texto del editor (solo para verificar la entrega; nunca se registra). */
  editor: string;
}

export interface MessageAdapter {
  id: string;
  classify(screen: string): ScreenReading;
  /** ¿El editor muestra este texto pegado (o su marcador de pegado largo)? */
  shows(reading: ScreenReading, text: string): boolean;
}

const RULE_RE = /^\s*─{12,}\s*$/;

/**
 * Quita secuencias ANSI de una línea capturada con `capture-pane -e`. `visible` conserva todo el
 * texto; `solid` omite lo pintado atenuado (SGR 2): así se distingue el placeholder gris de Claude
 * (`Try "fix lint errors"`) de texto escrito de verdad. Sin secuencias, ambos son iguales.
 */
export function splitAnsi(line: string): { visible: string; solid: string } {
  let visible = "", solid = "", dim = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\x1b") {
      const rest = line.slice(i);
      const m = /^\x1b\[([0-9;:]*)([A-Za-z])/.exec(rest) ?? /^\x1b[\]P][^\x07\x1b]*(?:\x07|\x1b\\)?/.exec(rest);
      if (m) {
        if (m[2] === "m") {
          const ps = (m[1] ?? "").split(/[;:]/).filter((x) => x !== "").map(Number);
          if (ps.length === 0) dim = false;
          for (const p of ps) { if (p === 2) dim = true; else if (p === 0 || p === 22) dim = false; }
        }
        i += m[0].length - 1;
        continue;
      }
    }
    visible += line[i];
    if (!dim) solid += line[i];
  }
  return { visible, solid };
}
const CONFIRM_RES = [
  /Do you want to /i,
  /❯\s*\d+\.\s/,
  /^\s*\d+\.\s*(Yes|No)\b/im,
  /Esc to cancel/i,
  /Enter to confirm/i,
  /trust (the files in )?this folder/i,
  /Press Enter to continue/i,
  /\(y\/n\)/i,
];

/**
 * Claude Code: el editor es la línea `❯ ` entre dos reglas `────` al pie de la pantalla.
 * Diálogos (permisos, trust, menús) se reconocen por sus textos y por `❯ 1.`; el modo shell por `!`.
 * Ante cualquier duda: "unknown" (se rehúsa).
 */
export const claudeAdapter: MessageAdapter = {
  id: "claude",
  classify(screen: string): ScreenReading {
    const raw = screen.replace(/\u00a0/g, " ").split("\n").map((l) => splitAnsi(l));
    const all = raw.map((l) => l.visible.replace(/\s+$/, ""));
    while (all.length && !all[all.length - 1]) { all.pop(); raw.pop(); }
    const tail = all.slice(-40);
    const solidTail = raw.slice(-40).map((l) => l.solid.replace(/\s+$/, ""));
    const busy = /esc to interrupt/i.test(tail.join("\n"));
    const rules: number[] = [];
    tail.forEach((l, i) => { if (RULE_RE.test(l)) rules.push(i); });
    // Editor = el último par de reglas, y la de abajo cerca del pie (pie de estado debajo).
    let editorLines: string[] | null = null;
    let solidEditor: string[] = [];
    let below: string[] = [];
    for (let k = rules.length - 1; k > 0; k--) {
      const lo = rules[k - 1], hi = rules[k];
      if (hi - lo >= 2 && hi >= tail.length - 8) {
        editorLines = tail.slice(lo + 1, hi);
        solidEditor = solidTail.slice(lo + 1, hi);
        below = tail.slice(hi + 1);
        break;
      }
      if (hi < tail.length - 8) break;
    }
    // Un diálogo de Claude REEMPLAZA al editor: sin editor al pie, cualquier texto de diálogo en la
    // cola es confirmación. Con editor, solo cuenta lo que hay dentro o debajo (no la transcripción).
    const scope = editorLines ? [...editorLines, ...below] : tail;
    if (CONFIRM_RES.some((re) => re.test(scope.join("\n")))) return { state: "confirmation", busy, editor: "" };
    if (!editorLines) return { state: "unknown", busy, editor: "" };
    const head = editorLines[0].trimStart();
    if (/^!\s/.test(head) || head === "!") return { state: "shell_mode", busy, editor: "" };
    if (!/^[❯>](\s|$)/.test(head)) return { state: "unknown", busy, editor: "" };
    // Contenido = solo texto NO atenuado: el placeholder gris de Claude no cuenta como escrito.
    const solidHead = (solidEditor[0] ?? "").trimStart().replace(/^[❯>]/, "");
    const editor = [solidHead, ...solidEditor.slice(1).map((l) => l.replace(/^\s{0,4}/, ""))].join("\n").trim();
    return { state: editor ? "editor_not_empty" : "editor_empty", busy, editor };
  },
  shows(reading, text) {
    if (reading.state !== "editor_not_empty") return false;
    if (/\[Pasted text #\d+/.test(reading.editor)) return true;
    const firstLine = text.split("\n").find((l) => l.trim())?.trim() ?? "";
    const probe = firstLine.slice(0, 40);
    return probe.length > 0 && reading.editor.replace(/\s+/g, " ").includes(probe.replace(/\s+/g, " "));
  },
};

/** TUIs cuyo editor sabemos distinguir. Las demás: tui_unsupported (fail-closed). */
export const MESSAGE_ADAPTERS: Record<string, MessageAdapter> = { claude: claudeAdapter };

// ---------------------------------------------------------------------------------------------
// tmux y /proc (inyectables para tests)

export interface TargetOps {
  /** `display -p` de la sesión EXACTA: pane_pid, pane_dead, nº de panes. null si no existe. */
  paneInfo(socket: string, session: string): { panePid: number; dead: boolean; panes: number } | null;
  capture(socket: string, session: string): string | null;
  paste(socket: string, session: string, text: string): boolean;
  enter(socket: string, session: string): boolean;
  /** /proc/<pid>/stat: starttime, pgrp y tpgid (grupo en primer plano del TTY). */
  procStat(pid: number): { starttime: number; pgrp: number; tpgid: number } | null;
  /** Arranque del proceso en epoch ms. */
  startMs(starttime: number): number;
  sleep(ms: number): Promise<void>;
}

function tmux(socket: string, args: string[], stdin?: string): { code: number; out: string } {
  const r = Bun.spawnSync(["tmux", "-L", socket, ...args], {
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode ?? 1, out: r.stdout ? new TextDecoder().decode(r.stdout) : "" };
}

let btimeCache: number | null = null;
function btime(): number {
  if (btimeCache === null) {
    const m = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
    btimeCache = m ? Number(m[1]) : 0;
  }
  return btimeCache;
}

export function parseProcStatFields(txt: string): { starttime: number; pgrp: number; tpgid: number } | null {
  const close = txt.lastIndexOf(")");
  if (close < 0) return null;
  const f = txt.slice(close + 2).trim().split(/\s+/);
  // tras ')': 0 state 1 ppid 2 pgrp 3 session 4 tty_nr 5 tpgid ... 19 starttime
  if (f.length < 20) return null;
  return { pgrp: Number(f[2]), tpgid: Number(f[5]), starttime: Number(f[19]) };
}

export const realTargetOps: TargetOps = {
  paneInfo(socket, session) {
    // `=nombre`: coincidencia EXACTA (sin el '=' tmux acepta prefijos y patrones).
    if (tmux(socket, ["has-session", "-t", `=${session}`]).code !== 0) return null;
    const r = tmux(socket, ["display-message", "-p", "-t", `=${session}:`, "#{pane_pid} #{pane_dead} #{window_panes} #{session_windows}"]);
    if (r.code !== 0) return null;
    const [pid, dead, panes, windows] = r.out.trim().split(" ").map(Number);
    if (![pid, panes, windows].every(Number.isInteger)) return null;
    return { panePid: pid, dead: dead === 1, panes: panes * windows };
  },
  capture(socket, session) {
    // -e: con atributos, para distinguir el placeholder atenuado de texto real.
    const r = tmux(socket, ["capture-pane", "-p", "-e", "-t", `=${session}:`]);
    return r.code === 0 ? r.out : null;
  },
  paste(socket, session, text) {
    const buffer = `isymcp-msg-${randomHex(4)}`;
    if (tmux(socket, ["load-buffer", "-b", buffer, "-"], text).code !== 0) return false;
    // -p: bracketed paste (el texto multilínea es UN mensaje); -d: borra el buffer.
    return tmux(socket, ["paste-buffer", "-p", "-d", "-b", buffer, "-t", `=${session}:`]).code === 0;
  },
  enter(socket, session) {
    return tmux(socket, ["send-keys", "-t", `=${session}:`, "Enter"]).code === 0;
  },
  procStat(pid) {
    try {
      return parseProcStatFields(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return null;
    }
  },
  startMs(starttime) {
    return Math.round((btime() + starttime / 100) * 1000);
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

// ---------------------------------------------------------------------------------------------
// Recibos

export function ensureMessageSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS console_messages (
      message_id TEXT PRIMARY KEY,
      console_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      text_sha256 TEXT NOT NULL,
      chars INTEGER NOT NULL,
      lines INTEGER NOT NULL,
      state TEXT NOT NULL,
      reason TEXT,
      timeline TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      receipt_hmac TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_console_messages_console ON console_messages(console_id);
  `);
}

export interface MessageReceipt {
  message_id: string;
  console_id: string;
  agent: string;
  state: MessageState;
  reason: string | null;
  submitted: boolean;
  acknowledged: false;
  ack: string;
  text_sha256: string;
  chars: number;
  lines: number;
  timeline: { state: string; at: string }[];
  agent_busy?: boolean;
  duplicate?: boolean;
  receipt_hmac: string | null;
}

const ACK_NOTE = "sin ACK: la TUI no emite acuse de lectura; SUBMITTED = el editor aceptó el envío, no prueba que el agente lo leyó ni respondió";

function rowToReceipt(row: any): MessageReceipt {
  return {
    message_id: row.message_id,
    console_id: row.console_id,
    agent: row.agent,
    state: row.state,
    reason: row.reason ?? null,
    submitted: row.state === "SUBMITTED",
    acknowledged: false,
    ack: ACK_NOTE,
    text_sha256: row.text_sha256,
    chars: Number(row.chars),
    lines: Number(row.lines),
    timeline: JSON.parse(row.timeline),
    receipt_hmac: row.receipt_hmac ? String(row.receipt_hmac).slice(0, 16) + "…" : null,
  };
}

export function getMessageReceipt(db: Database, messageId: string): MessageReceipt | null {
  ensureMessageSchema(db);
  const row = db.query("SELECT * FROM console_messages WHERE message_id = ?").get(messageId);
  return row ? rowToReceipt(row) : null;
}

// ---------------------------------------------------------------------------------------------
// Lock por destino (entre procesos: varios MCP stdio pueden convivir)

function acquireLock(path: string, now: () => number): boolean {
  try {
    const fd = openSync(path, "wx", 0o600);
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch {
    try {
      // Lock huérfano (proceso muerto a mitad): se recupera pasados 30 s.
      if (existsSync(path) && now() - statSync(path).mtimeMs > 30_000) {
        rmSync(path, { force: true });
        return acquireLock(path, () => 0);
      }
    } catch { /* otro lo tomó */ }
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Envío

export interface SendInput {
  console_id: unknown;
  text: unknown;
  message_id?: unknown;
  submit?: unknown;
}

export interface SendDeps {
  ops?: TargetOps;
  hmacSecret: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** Gate de autoridad (lo inyecta el gateway: checkGate agent_spawn). */
  gate: (detail: Record<string, unknown>) => { ok: boolean; message?: string };
  pasteVerifyMs?: number;
  submitVerifyMs?: number;
  lockWaitMs?: number;
}

export type SendResult = { ok: boolean; error?: string; receipt?: MessageReceipt };

export async function sendConsoleMessage(db: Database, input: SendInput, deps: SendDeps): Promise<SendResult> {
  const env = deps.env ?? process.env;
  const ops = deps.ops ?? realTargetOps;
  const now = deps.now ?? Date.now;
  if (consoleMessageDisabled(env)) return { ok: false, error: "console_message_disabled (ISYMCP_DISABLE_CONSOLE_MESSAGE=1)" };

  const consoleId = typeof input.console_id === "string" ? input.console_id.trim() : "";
  if (!CONSOLE_ID_RE.test(consoleId)) return { ok: false, error: "invalid_console_id: se exige un console_id exacto (con-xxxxxxxx) de tui.consoles" };
  const check = validateMessageText(input.text);
  if (check.ok === false) return { ok: false, error: (check as { reason: string }).reason };
  const chk = check as Extract<TextCheck, { ok: true }>;
  const submit = input.submit !== false;
  let messageId: string;
  if (input.message_id !== undefined && input.message_id !== null && input.message_id !== "") {
    if (typeof input.message_id !== "string" || !MESSAGE_ID_RE.test(input.message_id)) {
      return { ok: false, error: "invalid_message_id: 8-64 caracteres [A-Za-z0-9._:-]" };
    }
    messageId = input.message_id;
  } else {
    messageId = `msg-${randomHex(8)}`;
  }
  const textHash = sha256Hex(chk.text);

  // Idempotencia: el mismo message_id NUNCA se reinyecta (ni si el anterior quedó incierto).
  ensureMessageSchema(db);
  const existing = db.query("SELECT * FROM console_messages WHERE message_id = ?").get(messageId) as any;
  if (existing) {
    if (existing.console_id !== consoleId || existing.text_sha256 !== textHash) {
      return { ok: false, error: "message_id_conflict: ese message_id ya se usó con otro destino o texto" };
    }
    return { ok: existing.state === "SUBMITTED" || existing.state === "DELIVERED_TO_EDITOR", receipt: { ...rowToReceipt(existing), duplicate: true } };
  }

  // Autoridad de escritura, separada de la lectura (tui.consoles/process.* no pasan por aquí).
  const gate = deps.gate({ console_id: consoleId, message_id: messageId, chars: chk.chars, text_sha256: textHash.slice(0, 12) });
  if (!gate.ok) return { ok: false, error: gate.message ?? "agent_spawn_disabled" };

  const rec = getConsole(db, consoleId, env);
  if (!rec || rec.console_id !== consoleId) return { ok: false, error: `console_not_found:${consoleId}` };
  const adapter = MESSAGE_ADAPTERS[rec.agent];
  if (!adapter) return { ok: false, error: `tui_unsupported:${rec.agent} (sin adaptador que distinga su editor de un shell o un diálogo)` };
  if (!rec.tmux_session || !rec.tmux_socket) return { ok: false, error: `console_not_injectable:${consoleId} (sin sesión tmux registrada)` };

  const lockPath = join(consolesDir(env), `${consoleId}.msg.lock`);
  const lockDeadline = now() + (deps.lockWaitMs ?? 10_000);
  while (!acquireLock(lockPath, now)) {
    if (now() >= lockDeadline) return { ok: false, error: `target_busy: otro mensaje a ${consoleId} está en curso` };
    await ops.sleep(100);
  }

  const timeline: { state: string; at: string }[] = [];
  const stamp = (s: string) => timeline.push({ state: s, at: new Date(now()).toISOString() });
  const persist = (state: MessageState, reason: string | null) => {
    const t = now();
    const hmac = hmacHex(deps.hmacSecret, JSON.stringify({ message_id: messageId, console_id: consoleId, text_sha256: textHash, state, ts: t }));
    db.query("UPDATE console_messages SET state = ?, reason = ?, timeline = ?, updated_at = ?, receipt_hmac = ? WHERE message_id = ?")
      .run(state, reason, JSON.stringify(timeline), t, hmac, messageId);
    try {
      appendConsoleEvent(db, consoleId, `MESSAGE_${state}`, { message_id: messageId, text_sha256: textHash.slice(0, 16), chars: chk.chars, ...(reason ? { reason } : {}) }, t);
    } catch { /* el log es auditoría, no bloquea el recibo */ }
  };
  const finish = (state: MessageState, reason: string | null, extra: Partial<MessageReceipt> = {}): SendResult => {
    stamp(state);
    persist(state, reason);
    const receipt = { ...getMessageReceipt(db, messageId)!, ...extra };
    const ok = state === "SUBMITTED" || (state === "DELIVERED_TO_EDITOR" && !submit);
    return { ok, receipt, ...(ok ? {} : { error: reason ?? state }) };
  };

  try {
    stamp("PREPARED");
    db.query(
      `INSERT INTO console_messages (message_id, console_id, agent, text_sha256, chars, lines, state, reason, timeline, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'PREPARED', NULL, ?, ?, ?)`,
    ).run(messageId, consoleId, rec.agent, textHash, chk.chars, chk.lines, JSON.stringify(timeline), now(), now());

    type Verified = { ok: true; reading: ScreenReading; reason?: undefined } | { ok: false; reason: string; reading?: undefined };
    const verify = (): Verified => {
      const v = verifyTarget(rec, ops);
      if (v.ok === false) return { ok: false, reason: v.reason! };
      const screen = ops.capture(rec.tmux_socket!, rec.tmux_session!);
      if (screen === null) return { ok: false, reason: "target_capture_failed" };
      return { ok: true, reading: adapter.classify(screen) };
    };

    // 1. Destino exacto y editor vacío, justo antes de pegar.
    const pre = verify();
    if (pre.ok === false) return finish("REFUSED", pre.reason!);
    if (pre.reading.state !== "editor_empty") return finish("REFUSED", `target_not_ready:${pre.reading.state}`);
    const busy = pre.reading.busy;

    // 2. Pegar (bracketed paste) y comprobar que el texto está en el editor.
    if (!ops.paste(rec.tmux_socket, rec.tmux_session, chk.text)) return finish("FAILED", "paste_failed");
    let shown = false;
    const pasteDeadline = now() + (deps.pasteVerifyMs ?? 2000);
    do {
      await ops.sleep(120);
      const screen = ops.capture(rec.tmux_socket, rec.tmux_session);
      if (screen !== null && adapter.shows(adapter.classify(screen), chk.text)) { shown = true; break; }
    } while (now() < pasteDeadline);
    // Incierto: el texto puede estar en el editor sin enviar. No se pulsa Enter ni se reintenta.
    if (!shown) return finish("PASTE_UNCERTAIN", "paste_not_verified: no se vio el texto en el editor; no se envió Enter ni se reinyecta", { agent_busy: busy });
    stamp("DELIVERED_TO_EDITOR");
    persist("DELIVERED_TO_EDITOR", null);
    if (!submit) return finish("DELIVERED_TO_EDITOR", null, { agent_busy: busy });

    // 3. Revalidar (TOCTOU corto: proceso, primer plano, sin diálogo) y enviar.
    const mid = verifyTarget(rec, ops);
    if (mid.ok === false) return finish("SUBMIT_UNCERTAIN", `${mid.reason} (texto pegado en el editor, Enter NO enviado)`, { agent_busy: busy });
    const midScreen = ops.capture(rec.tmux_socket, rec.tmux_session);
    const midReading = midScreen === null ? null : adapter.classify(midScreen);
    if (!midReading || midReading.state !== "editor_not_empty") {
      return finish("SUBMIT_UNCERTAIN", `target_changed:${midReading?.state ?? "capture_failed"} (Enter NO enviado)`, { agent_busy: busy });
    }
    if (!ops.enter(rec.tmux_socket, rec.tmux_session)) return finish("SUBMIT_UNCERTAIN", "enter_failed (texto en el editor sin enviar)", { agent_busy: busy });
    const submitDeadline = now() + (deps.submitVerifyMs ?? 3000);
    do {
      await ops.sleep(150);
      const screen = ops.capture(rec.tmux_socket, rec.tmux_session);
      const r = screen === null ? null : adapter.classify(screen);
      if (r && r.state === "editor_empty") return finish("SUBMITTED", null, { agent_busy: busy || r.busy });
    } while (now() < submitDeadline);
    return finish("SUBMIT_UNCERTAIN", "submit_not_verified: Enter enviado pero el editor no se vació a tiempo; no se reintenta", { agent_busy: busy });
  } catch (e) {
    return finish("FAILED", `error:${(e as Error).message.slice(0, 200)}`);
  } finally {
    rmSync(lockPath, { force: true });
  }
}

/** Valida identidad del destino: sesión exacta, pane único = agente, PID no reciclado, primer plano. */
export function verifyTarget(rec: ConsoleRecord, ops: TargetOps): { ok: boolean; reason?: string } {
  if (!rec.agent_pid) return { ok: false, reason: "target_pid_unknown" };
  const pane = ops.paneInfo(rec.tmux_socket!, rec.tmux_session!);
  if (!pane) return { ok: false, reason: "target_closed: la sesión tmux registrada no existe" };
  if (pane.dead) return { ok: false, reason: "target_closed: pane muerto" };
  if (pane.panes !== 1) return { ok: false, reason: `target_ambiguous: ${pane.panes} panes en la sesión` };
  if (pane.panePid !== rec.agent_pid) return { ok: false, reason: "target_reused: el pane no ejecuta el agente registrado" };
  const st = ops.procStat(rec.agent_pid);
  if (!st) return { ok: false, reason: "target_closed: el agente registrado ya no existe" };
  const start = ops.startMs(st.starttime);
  if (start < rec.created_at - 5_000 || start > rec.created_at + 600_000) {
    return { ok: false, reason: "target_reused: el PID registrado pertenece a otro proceso (starttime fuera de la ventana de lanzamiento)" };
  }
  if (st.tpgid !== st.pgrp) return { ok: false, reason: "target_foreground_mismatch: otro proceso (shell, editor...) tiene el primer plano del terminal" };
  return { ok: true };
}
