// src/cli/commands/chat.ts — `isymcp ask`: turno real con ChatGPT desde la terminal.
//
// El ask va DIRECTO a .com: se dirige por la URL de la conversación
// (https://chatgpt.com/c/<id>), sin chat local de por medio. El pool fijo de 3
// conversaciones vive en run/cli-chat-pool.json como URLs de .com: la misma
// mientras se pueda, 2 en paralelo como máximo cuando dos agentes preguntan
// a la vez (la tercera es reserva), y solo se crea una conversación nueva
// cuando el pool está vacío (el servidor captura su /c/ y se guarda en el pool).
// `--new` rota a la siguiente URL del pool.
import { bridgeAuthHeaders } from "../../local-guard";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BRIDGE, RUN, serverUp } from "../services";
import { status } from "./status";
import type { CliModule } from "../module";
import { parseBrowserOption, rejectUnavailableBrowser } from "../../visible/native-browser";

export const CLI_CHAT_POOL = join(RUN, "cli-chat-pool.json");
export const CLI_CHAT_POOL_SIZE = 3;

interface CliChatPool {
  conversations: string[];
  current?: string | null;
}

/** Misma forma canónica que canonicalConversationUrl en web-turn.ts. */
export function canonicalConversationUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.hostname !== "chatgpt.com") return null;
    const m = /^\/c\/([0-9a-f][0-9a-f-]{7,})\/?$/i.exec(url.pathname);
    return m ? `https://chatgpt.com/c/${m[1].toLowerCase()}` : null;
  } catch {
    return null;
  }
}

function loadPool(path = CLI_CHAT_POOL): CliChatPool {
  try {
    if (!existsSync(path)) return { conversations: [] };
    const data = JSON.parse(readFileSync(path, "utf8")) as CliChatPool;
    if (!Array.isArray(data.conversations)) return { conversations: [] };
    const conversations = [...new Set(data.conversations.map((u) => canonicalConversationUrl(u)).filter((u): u is string => !!u))].slice(0, CLI_CHAT_POOL_SIZE);
    const current = canonicalConversationUrl(data.current ?? null);
    return { conversations, current: current && conversations.includes(current) ? current : null };
  } catch {
    return { conversations: [] };
  }
}

function savePool(pool: CliChatPool, path = CLI_CHAT_POOL): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(pool, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** URL de la conversación actual del pool, si la hay (para el menú interactivo). */
export function poolCurrentUrl(): string | null {
  const pool = loadPool();
  return pool.current ?? pool.conversations[0] ?? null;
}

/** Conversación de .com con un turno en curso, si la hay; null si no se sabe. */
async function busyConversationUrl(): Promise<string | null> {
  try {
    const st = (await (await fetch(`${BRIDGE}/isymcp/chat/status`, { headers: bridgeAuthHeaders(), signal: AbortSignal.timeout(1_500) })).json()) as { conversation_url?: string | null };
    return canonicalConversationUrl(st.conversation_url ?? null);
  } catch {
    return null;
  }
}

/**
 * Elige la conversación de .com del turno. null = pool vacío: el servidor
 * crea una conversación nueva y su /c/ se guarda en el pool al responder.
 */
async function pickConversationUrl(fresh: boolean): Promise<string | null> {
  const pool = loadPool();
  if (pool.conversations.length === 0) return null;
  const busy = await busyConversationUrl();
  const current = pool.current ?? pool.conversations[0] ?? null;
  if (!current) return null;
  if (fresh) {
    // --new rota a la siguiente URL del pool (no crea una conversación nueva).
    const start = Math.max(0, pool.conversations.indexOf(current));
    const order = [...pool.conversations.slice(start + 1), ...pool.conversations.slice(0, start + 1)];
    for (const url of order) {
      if (url !== busy) {
        savePool({ conversations: pool.conversations, current: url });
        return url;
      }
    }
    const next = order[0] ?? current;
    savePool({ conversations: pool.conversations, current: next });
    return next;
  }
  // Sin --new: primera URL libre; si todas están ocupadas, la actual (el servidor encola).
  for (const url of pool.conversations) {
    if (url !== busy) {
      savePool({ conversations: pool.conversations, current: url });
      return url;
    }
  }
  savePool({ conversations: pool.conversations, current });
  return current;
}

function rememberConversationUrl(url: string | null | undefined): void {
  const canonical = canonicalConversationUrl(url ?? null);
  if (!canonical) return;
  const pool = loadPool();
  if (pool.conversations.includes(canonical)) {
    if (pool.current !== canonical) savePool({ conversations: pool.conversations, current: canonical });
    return;
  }
  const conversations = [...pool.conversations, canonical].slice(-CLI_CHAT_POOL_SIZE);
  savePool({ conversations, current: canonical });
}

/** Saca del pool una conversación que ya no acepta turnos (longitud máxima). */
export function forgetConversationUrl(url: string | null | undefined, poolPath = CLI_CHAT_POOL): void {
  const canonical = canonicalConversationUrl(url ?? null);
  if (!canonical) return;
  const pool = loadPool(poolPath);
  if (!pool.conversations.includes(canonical)) return;
  const conversations = pool.conversations.filter((u) => u !== canonical);
  savePool({ conversations, ...(pool.current && pool.current !== canonical ? { current: pool.current } : {}) }, poolPath);
}

export interface AskTurnResult {
  ok: boolean;
  text: string;
  conversationUrl: string | null;
  error?: string;
}

/** `quiet`: sin progreso ni salida (proceso de fondo de --async); `onResult` recibe el turno. */
export interface AskOptions {
  quiet?: boolean;
  onResult?: (r: AskTurnResult) => void;
  /** Interno: ya se reintentó tras una conversación llena. */
  retriedFull?: boolean;
}

export async function askChatGPT(message: string, fresh = false, opts: AskOptions = {}): Promise<boolean> {
  if (!message.trim()) {
    console.error("mensaje vacio");
    return false;
  }
  if (!(await serverUp())) {
    const error = `el server no responde en ${BRIDGE}. Levantalo con: isymcp up`;
    opts.onResult?.({ ok: false, text: "", conversationUrl: null, error });
    if (!opts.quiet) console.error(error);
    return false;
  }
  // Tras una conversación llena se va directo a una nueva, sin otra URL del pool.
  const url = opts.retriedFull ? null : await pickConversationUrl(fresh);
  const started = Date.now();
  const tty = !opts.quiet && !!process.stderr.isTTY;
  const paint = (code: string, text: string) => (tty && !process.env.NO_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text);
  let shown = "";
  let phase = "";
  // Progreso en vivo (stderr): fase y texto parcial, como en el panel.
  const poll = setInterval(async () => {
    try {
      const st = (await (await fetch(`${BRIDGE}/isymcp/chat/status`, { headers: bridgeAuthHeaders(), signal: AbortSignal.timeout(1_500) })).json()) as {
        phase: string; chat_id: string | null; conversation_url?: string | null; queued: number; partial?: string;
      };
      if (!tty) return;
      const mine = !!url && st.conversation_url === url;
      const label = mine ? st.phase : st.queued > 0 ? "en cola (otro turno en curso)" : st.phase;
      if (label !== phase) {
        phase = label;
        process.stderr.write(`${paint("2", `· ${label} (${Math.round((Date.now() - started) / 1000)} s)`)}\n`);
      }
      if (mine && st.partial && st.partial.startsWith(shown) && st.partial.length > shown.length) {
        process.stderr.write(paint("2", st.partial.slice(shown.length)));
        shown = st.partial;
      }
    } catch { /* el poll es cosmetico */ }
  }, 700);
  try {
    const res = await fetch(`${BRIDGE}/isymcp/chat/turn`, {
      method: "POST",
      headers: bridgeAuthHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(url ? { conversation_url: url, message } : { message }),
      signal: AbortSignal.timeout(15 * 60_000),
    });
    const body = (await res.json().catch(() => null)) as
      | { ok?: boolean; reply?: { text?: string; meta?: { kind?: string; detail?: string } }; chat?: { conversation_url?: string | null }; error?: { type?: string; message?: string } }
      | null;
    clearInterval(poll);
    if (shown && tty) process.stderr.write(`\n${paint("2", "── respuesta final ──")}\n`);
    if (!res.ok || !body) {
      const error = `error ${res.status}: ${body?.error?.type ?? ""} ${body?.error?.message ?? "respuesta ilegible"}`;
      opts.onResult?.({ ok: false, text: "", conversationUrl: url, error });
      if (!opts.quiet) console.error(error);
      return false;
    }
    if (!body.ok && body.reply?.meta?.kind === "conversation_full" && url && !opts.retriedFull) {
      // El hilo del pool llegó a su longitud máxima: fuera del pool y un solo
      // reintento en una conversación nueva (pool sin URL libre => el servidor la crea).
      clearInterval(poll);
      forgetConversationUrl(url);
      if (!opts.quiet) console.error(paint("33", `· ${url} llegó a su longitud máxima; se quita del pool y se abre una conversación nueva`));
      return askChatGPT(message, false, { ...opts, retriedFull: true });
    }
    rememberConversationUrl(body.chat?.conversation_url ?? url);
    opts.onResult?.({
      ok: body.ok === true,
      text: body.reply?.text ?? "",
      conversationUrl: canonicalConversationUrl(body.chat?.conversation_url ?? url),
      error: body.ok ? undefined : `${body.reply?.meta?.kind ?? "error"}: ${body.reply?.meta?.detail ?? ""}`,
    });
    if (opts.quiet) return body.ok === true;
    console.log(body.reply?.text ?? "");
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    if (!body.ok) console.error(paint("31", `✗ ${body.reply?.meta?.kind ?? "error"} · ${body.reply?.meta?.detail ?? ""}`));
    console.error(paint("2", `${body.ok ? "✓" : "✗"} ${secs} s · ${body.chat?.conversation_url ?? url ?? "sin /c/"} · sigue en el panel`));
    return body.ok === true;
  } catch (error) {
    const msg = `error: ${error instanceof Error ? error.message : String(error)}`;
    opts.onResult?.({ ok: false, text: "", conversationUrl: url, error: msg });
    if (!opts.quiet) console.error(msg);
    return false;
  } finally {
    clearInterval(poll);
  }
}

export const askModule: CliModule = {
  names: ["ask"],
  async run(sub, rest) {
    if (sub === "--async" || sub === "--wait" || sub === "--status" || sub === "--_turn") {
      const m = await import("./ask-async");
      const args = [...rest];
      process.exitCode = sub === "--async" ? await m.askAsync(args)
        : sub === "--wait" ? await m.askWait(args)
        : sub === "--status" ? m.askStatus(args)
        : await m.askTurn(args);
      return;
    }
    if (sub === "--help" || sub === "-h") {
      console.log('uso: isymcp ask "texto" [--new] [--browser native]   (o por stdin: echo hola | isymcp ask)');
      console.log('     isymcp ask --async "texto" [--new] [--ttl 2h] [--no-wake]   → id; GPT responde con ask_reply y te despierta en tmux');
      console.log('     isymcp ask --wait <id> [--timeout 30m] [--json]  ·  isymcp ask --status [<id>] [--json]');
      console.log('directo a .com: el pool guarda URLs de chatgpt.com (run/cli-chat-pool.json); --new rota a la siguiente');
      return;
    }
    let selected: ReturnType<typeof parseBrowserOption>;
    try { selected = parseBrowserOption([sub, ...rest].filter((a): a is string => Boolean(a))); }
    catch (error) { console.error(error instanceof Error ? error.message : "browser_selection_invalid"); process.exit(2); }
    const denied = rejectUnavailableBrowser(selected.browser);
    if (denied) {
      const body = await denied.json();
      console.error(`${body.error.type}: ${body.error.message}`);
      process.exit(2);
    }
    const args = selected.args;
    const fresh = args.includes("--new");
    let text = args.filter((a) => a !== "--new").join(" ");
    if (!text && !process.stdin.isTTY) text = await Bun.stdin.text();
    if (!text.trim()) {
      console.error('uso: isymcp ask "texto" [--new]   (o por stdin: echo hola | isymcp ask)');
      process.exit(2);
    }
    if (!(await askChatGPT(text, fresh))) process.exitCode = 1;
  },
};
