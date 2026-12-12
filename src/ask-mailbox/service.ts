// src/ask-mailbox/service.ts — Buzón de respuestas asíncronas de `isymcp ask --async`.
//
// Flujo: un worker pregunta a ChatGPT sin quedarse bloqueado. Cada pregunta abre un ticket con
// un token secreto de un solo uso que viaja en el mensaje; GPT responde llamando la tool
// `ask_reply(token, text)`. El buzón guarda la respuesta y despierta al worker en su panel tmux.
// Si GPT no llama la tool, la respuesta normal del turno entra por el mismo camino (`fallback`).
//
// Garantías:
// - En disco solo vive sha256(token); el id público del ticket se deriva del hash, no da el token.
// - Un token responde UNA vez (lock O_EXCL + estado PENDING) y caduca (TTL).
// - La respuesta es DATO: nunca da permisos ni se ejecuta. Al panel solo se pega un aviso FIJO
//   generado aquí (jamás el texto de GPT), y no se pega si el panel quedó en una shell.
// - Si el worker ya espera con `isymcp ask --wait`, no se pega nada: el waiter la recoge.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bridgeHome } from "../codex-sessions";
import { defaultRunner, pasteToPane, type DashDeps } from "../dash-sessions/service";

export const ASK_TICKET_SCHEMA = "isymcp.ask-ticket/v1";
export const ASK_TOKEN_RE = /^isyask-[0-9a-f]{32}$/;
export const ASK_ID_RE = /^ask-[0-9a-f]{16}$/;
export const DEFAULT_TTL_MS = 2 * 60 * 60_000;
export const MAX_TTL_MS = 24 * 60 * 60_000;
export const MAX_REPLY_CHARS = 200_000;
/** Programas que, en primer plano, ejecutarían el aviso como comando: ahí no se pega. */
const SHELLS = new Set(["bash", "zsh", "sh", "dash", "fish", "ksh", "tcsh", "csh", "nu", "pwsh", "login"]);

export type AskState = "PENDING" | "ANSWERED" | "FAILED" | "EXPIRED";
export type ReplyVia = "tool" | "fallback";

export interface AskWaker {
  kind: "tmux";
  socket: string;
  pane_id: string;
}

export interface AskWake {
  at: number;
  delivered: boolean;
  reason: string;
}

export interface AskTicket {
  schema: typeof ASK_TICKET_SCHEMA;
  id: string;
  token_sha256: string;
  state: AskState;
  created_at: number;
  expires_at: number;
  question_sha256: string;
  question_preview: string;
  conversation_url: string | null;
  waker: AskWaker | null;
  answered_at?: number;
  reply_via?: ReplyVia;
  reply?: string;
  reply_sha256?: string;
  error?: string;
  wake?: AskWake;
}

export interface MailboxDeps extends DashDeps {
  dir?: string;
  isAlive?: (pid: number) => boolean;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const now = (deps: MailboxDeps) => (deps.now ?? Date.now)();

export function mailboxDir(deps: MailboxDeps = {}): string {
  return deps.dir ?? join(bridgeHome(deps.env ?? process.env), "ask-mailbox");
}

function ensureDir(deps: MailboxDeps): string {
  const dir = mailboxDir(deps);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function ticketIdForToken(token: string): string {
  return `ask-${sha256(token).slice(0, 16)}`;
}

function ticketPath(dir: string, id: string): string {
  if (!ASK_ID_RE.test(id)) throw new Error(`id de ticket inválido: ${id}`);
  return join(dir, `${id}.json`);
}

function writeTicket(dir: string, t: AskTicket): void {
  const path = ticketPath(dir, t.id);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(t, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Lee un ticket; marca EXPIRED (en memoria y en disco) si pasó su TTL estando PENDING. */
export function readTicket(id: string, deps: MailboxDeps = {}): AskTicket | null {
  if (!ASK_ID_RE.test(id)) return null;
  const dir = mailboxDir(deps);
  const path = ticketPath(dir, id);
  if (!existsSync(path)) return null;
  try {
    const t = JSON.parse(readFileSync(path, "utf8")) as AskTicket;
    if (t.schema !== ASK_TICKET_SCHEMA || t.id !== id) return null;
    if (t.state === "PENDING" && now(deps) > t.expires_at) {
      t.state = "EXPIRED";
      try { writeTicket(dir, t); } catch { /* solo lectura: igual se informa EXPIRED */ }
    }
    return t;
  } catch {
    return null;
  }
}

export function listTickets(deps: MailboxDeps = {}): AskTicket[] {
  const dir = mailboxDir(deps);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^ask-[0-9a-f]{16}\.json$/.test(f))
    .map((f) => readTicket(f.slice(0, -5), deps))
    .filter((t): t is AskTicket => !!t)
    .sort((a, b) => b.created_at - a.created_at);
}

/** Panel tmux del proceso actual ($TMUX + $TMUX_PANE), o null si no corre dentro de tmux. */
export function wakerFromEnv(env: Record<string, string | undefined> = process.env): AskWaker | null {
  const socket = env.TMUX?.split(",")[0]?.trim();
  const pane = env.TMUX_PANE?.trim();
  if (!socket || !pane || !/^%\d+$/.test(pane)) return null;
  return { kind: "tmux", socket, pane_id: pane };
}

export interface CreateOptions {
  question: string;
  waker?: AskWaker | null;
  ttlMs?: number;
  conversationUrl?: string | null;
}

export function createTicket(opts: CreateOptions, deps: MailboxDeps = {}): { ticket: AskTicket; token: string } {
  const dir = ensureDir(deps);
  const token = `isyask-${randomBytes(16).toString("hex")}`;
  const t0 = now(deps);
  const ttl = Math.min(Math.max(opts.ttlMs ?? DEFAULT_TTL_MS, 60_000), MAX_TTL_MS);
  const ticket: AskTicket = {
    schema: ASK_TICKET_SCHEMA,
    id: ticketIdForToken(token),
    token_sha256: sha256(token),
    state: "PENDING",
    created_at: t0,
    expires_at: t0 + ttl,
    question_sha256: sha256(opts.question),
    question_preview: opts.question.replace(/\s+/g, " ").trim().slice(0, 200),
    conversation_url: opts.conversationUrl ?? null,
    waker: opts.waker ?? null,
  };
  writeTicket(dir, ticket);
  return { ticket, token };
}

/** Instrucción que se añade al mensaje para que GPT conteste por la tool. */
export function replyInstruction(token: string): string {
  return [
    "",
    "---",
    "[ISyMCP · respuesta asíncrona] Quien pregunta NO está mirando esta conversación: está trabajando y",
    `se despierta cuando llega tu respuesta. Cuando la tengas, llama la tool \`ask_reply\` (o isymcp action \`ask.reply\`) con token="${token}" y text=<tu respuesta completa>.`,
    "El token sirve una sola vez. Si la tool no está disponible, responde aquí normalmente y te leerá igual.",
  ].join("\n");
}

export function setConversationUrl(id: string, url: string | null, deps: MailboxDeps = {}): void {
  const t = readTicket(id, deps);
  if (!t || !url || t.conversation_url === url) return;
  t.conversation_url = url;
  writeTicket(mailboxDir(deps), t);
}

/** Sección crítica por ticket (O_EXCL): un solo escritor de estado terminal a la vez. */
function withLock(dir: string, id: string, fn: () => AnswerResult): AnswerResult {
  const lock = join(dir, `${id}.lock`);
  let fd: number;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch {
    return { ok: false, error: "busy: otro proceso está cerrando este ticket" };
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    try { unlinkSync(lock); } catch { /* ya no está */ }
  }
}

export type AnswerOk = { ok: true; ticket: AskTicket; wake: AskWake };
export type AnswerErr = { ok: false; error: string; ticket?: AskTicket };
export type AnswerResult = AnswerOk | AnswerErr;
/** Guard explícito: el repo compila con strict:false y ahí `!r.ok` no estrecha la unión. */
export const isAnswerErr = (r: AnswerResult): r is AnswerErr => r.ok === false;

function settle(
  id: string,
  apply: (t: AskTicket) => string | null,
  deps: MailboxDeps,
): AnswerResult {
  const dir = mailboxDir(deps);
  const r = withLock(dir, id, (): AnswerResult => {
    const t = readTicket(id, deps);
    if (!t) return { ok: false, error: "unknown_ticket" };
    if (t.state === "EXPIRED") return { ok: false, error: "expired: el ticket caducó", ticket: t };
    if (t.state !== "PENDING") return { ok: false, error: `already_${t.state.toLowerCase()}: este ticket ya se cerró`, ticket: t };
    const err = apply(t);
    if (err) return { ok: false, error: err, ticket: t };
    writeTicket(dir, t);
    return { ok: true, ticket: t, wake: { at: 0, delivered: false, reason: "pending" } };
  });
  if (isAnswerErr(r)) return r;
  const wake = wakeAsker(r.ticket, deps);
  r.ticket.wake = wake;
  try { writeTicket(dir, r.ticket); } catch { /* el estado ya quedó escrito */ }
  return { ok: true, ticket: r.ticket, wake };
}

function checkText(text: string): string | null {
  if (!text.trim()) return "text_required";
  if (text.length > MAX_REPLY_CHARS) return `text_too_long: ${text.length} > ${MAX_REPLY_CHARS}`;
  return null;
}

/** Respuesta de GPT por la tool: la autoridad es el token (un uso, con TTL). */
export function answerWithToken(token: string, text: string, deps: MailboxDeps = {}): AnswerResult {
  const tok = String(token ?? "").trim();
  if (!ASK_TOKEN_RE.test(tok)) return { ok: false, error: "token_invalid: formato isyask-<32 hex>" };
  const bad = checkText(String(text ?? ""));
  if (bad) return { ok: false, error: bad };
  const id = ticketIdForToken(tok);
  return settle(id, (t) => {
    if (t.token_sha256 !== sha256(tok)) return "unknown_ticket";
    t.state = "ANSWERED";
    t.answered_at = now(deps);
    t.reply_via = "tool";
    t.reply = text;
    t.reply_sha256 = sha256(text);
    return null;
  }, deps);
}

/** Respaldo local: el texto normal del turno, si GPT no usó la tool. Solo si sigue PENDING. */
export function answerFallback(id: string, text: string, deps: MailboxDeps = {}): AnswerResult {
  const bad = checkText(text);
  if (bad) return failTicket(id, `fallback_${bad}`, deps);
  return settle(id, (t) => {
    t.state = "ANSWERED";
    t.answered_at = now(deps);
    t.reply_via = "fallback";
    t.reply = text;
    t.reply_sha256 = sha256(text);
    return null;
  }, deps);
}

export function failTicket(id: string, error: string, deps: MailboxDeps = {}): AnswerResult {
  return settle(id, (t) => {
    t.state = "FAILED";
    t.answered_at = now(deps);
    t.error = error.slice(0, 500);
    return null;
  }, deps);
}

// ─── Despertar ───────────────────────────────────────────────────────────────

function waiterPath(dir: string, id: string): string {
  return join(dir, `${id}.waiting`);
}

/** `isymcp ask --wait` se anuncia aquí para que el despertador no pegue nada encima. */
export function markWaiting(id: string, deps: MailboxDeps = {}): () => void {
  if (!ASK_ID_RE.test(id)) throw new Error(`id de ticket inválido: ${id}`);
  const dir = ensureDir(deps);
  const path = waiterPath(dir, id);
  writeFileSync(path, `${process.pid}\n`, { mode: 0o600 });
  return () => { try { unlinkSync(path); } catch { /* ya no está */ } };
}

const pidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

function waiterAlive(dir: string, id: string, deps: MailboxDeps): boolean {
  try {
    const pid = Number(readFileSync(waiterPath(dir, id), "utf8").trim());
    return Number.isSafeInteger(pid) && pid > 0 && (deps.isAlive ?? pidAlive)(pid);
  } catch {
    return false;
  }
}

export function wakeNotice(t: AskTicket): string {
  const what = t.state === "ANSWERED"
    ? `GPT respondió${t.reply_via === "fallback" ? " (sin usar la tool)" : ""}`
    : t.state === "FAILED" ? "el turno con GPT falló" : `el ticket quedó ${t.state}`;
  return `📬 isymcp ask ${t.id}: ${what}. Léelo con: isymcp ask --wait ${t.id}`;
}

export function wakeAsker(t: AskTicket, deps: MailboxDeps = {}): AskWake {
  const at = now(deps);
  const dir = mailboxDir(deps);
  if (waiterAlive(dir, t.id, deps)) return { at, delivered: false, reason: "waiter_active: lo recoge isymcp ask --wait" };
  if (!t.waker) return { at, delivered: false, reason: "no_waker: se preguntó fuera de tmux; usa isymcp ask --wait" };
  const run = deps.run ?? defaultRunner;
  const info = run(["tmux", "-S", t.waker.socket, "display-message", "-p", "-t", t.waker.pane_id, "#{pane_dead}\t#{pane_current_command}"]);
  if (info.code !== 0) return { at, delivered: false, reason: `pane_gone: ${info.err.trim() || t.waker.pane_id}` };
  const [dead, cmd] = info.out.trim().split("\t");
  if (dead === "1") return { at, delivered: false, reason: "pane_dead" };
  const base = (cmd ?? "").replace(/^-/, "").split("/").pop() ?? "";
  if (SHELLS.has(base)) return { at, delivered: false, reason: `pane_is_shell: ${base} ejecutaría el aviso como comando` };
  const pasted = pasteToPane(t.waker, wakeNotice(t), { submit: true, buffer: `isymcp-${t.id}` }, deps);
  return { at, delivered: pasted.ok, reason: pasted.reason };
}
