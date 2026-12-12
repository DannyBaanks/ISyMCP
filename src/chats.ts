// chats.ts — registro local de chats del panel (Fase 1 del chat UI).
//
//   ~/.codex-web-http/chats/<chat_id>.json   (dir 0700, archivos 0600)
//
// Un chat local = UNA conversacion real de chatgpt.com (/c/). El navegador
// solo conoce chat_id; la URL /c/ la resuelve el backend desde aqui (la URL
// nunca es input de autoridad del API local).
//
// `messages` es una PROYECCION para la UI, no la fuente de verdad: ChatGPT
// guarda la conversacion. Hace falta porque al recargar localhost o cambiar de
// chat la UI tiene que mostrar el historial sin navegar Chrome (que esta
// serializado y tarda segundos). Se limita a los ultimos MAX_MESSAGES.
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bridgeHome } from "./codex-sessions";
import { publicToolCard, type ToolCard } from "./tool-trace";
import { securePrivatePath } from "./platform/private-path";

export const CHAT_ID_RE = /^c_[0-9a-f]{16}$/;
export const MAX_MESSAGES = 200;
export const MAX_DRAFT_LENGTH = 10_000;
const SCHEMA = "isymcp.chat/1";

export type ChatErrorKind = "provider_blocked" | "session" | "browser" | "bridge" | "unavailable" | "capture" | "tools_session" | "conversation_full";

export interface ChatMessage {
  role: "user" | "assistant" | "error";
  text: string;
  ts: string;
  /** Solo respuestas/errores. */
  meta?: {
    ms?: number; url?: string | null; kind?: ChatErrorKind; detail?: string;
    thought?: string;
    /** Turno con tools: tarjetas sacadas de mcp-trace (evidencia), no del modelo. */
    tools_enabled?: boolean;
    tools?: ToolCard[];
  };
}

export interface ChatRecord {
  schema: string;
  id: string;
  title: string;
  conversation_url: string | null;
  created_at: string;
  updated_at: string;
  /** Siempre false al crear: las tools se encienden a mano, chat por chat. */
  tools_enabled: boolean;
  /** fp de la sesion elegida (referencia; el token nunca se guarda aqui). */
  session_fp: string | null;
  /** Borrador privado del compositor; registros anteriores se normalizan a vacio. */
  draft?: string;
  /** Revision monotona para descartar escrituras obsoletas del borrador. */
  draft_revision?: number;
  messages: ChatMessage[];
}

export function chatsDir(): string {
  return join(bridgeHome(), "chats");
}

/** Path del chat SOLO si el id es valido: nada de ../ ni ids arbitrarios. */
export function chatPath(id: string): string | null {
  return CHAT_ID_RE.test(id) ? join(chatsDir(), `${id}.json`) : null;
}

function withChatWriteLock<T>(write: () => T): T {
  const dir = chatsDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  securePrivatePath(dir, true);
  // Keep chats in JSON. SQLite serializes writers across processes and releases
  // the lock if the panel or bridge exits unexpectedly.
  const mutex = new Database(join(dir, ".write-lock.sqlite"));
  try {
    mutex.exec("PRAGMA busy_timeout = 5000");
    return mutex.transaction(write).immediate();
  } finally {
    mutex.close();
  }
}

function writeChat(path: string, chat: ChatRecord): void {
  const trimmed = {
    ...chat,
    draft: typeof chat.draft === "string" ? chat.draft.slice(0, MAX_DRAFT_LENGTH) : "",
    messages: chat.messages.slice(-MAX_MESSAGES),
  };
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(trimmed, null, 2)}\n`, { mode: 0o600 });
    securePrivatePath(tmp, false);
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Windows readers can temporarily hold the destination open.
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EEXIST"].includes(code ?? "") || attempt >= 20) throw error;
        Bun.sleepSync(1 + attempt);
      }
    }
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* Preserve the failed write error. */ }
    throw error;
  }
}

export function saveChat(chat: ChatRecord): void {
  const path = chatPath(chat.id);
  if (!path) throw new Error(`chat_id invalido: ${chat.id}`);
  withChatWriteLock(() => writeChat(path, chat));
}

/** Read the latest record and conditionally save it under the same cross-process lock. */
export function editChat<T>(id: string, edit: (chat: ChatRecord, save: () => void) => T): T | null {
  const path = chatPath(id);
  if (!path || !existsSync(path)) return null;
  return withChatWriteLock(() => {
    const chat = loadChat(id);
    return chat ? edit(chat, () => writeChat(path, chat)) : null;
  });
}

export function createChat(title = "Nuevo chat", conversationUrl: string | null = null): ChatRecord {
  const now = new Date().toISOString();
  const chat: ChatRecord = {
    schema: SCHEMA,
    id: `c_${randomBytes(8).toString("hex")}`,
    title: title.trim().slice(0, 80) || "Nuevo chat",
    conversation_url: conversationUrl,
    created_at: now,
    updated_at: now,
    tools_enabled: false,
    session_fp: null,
    draft: "",
    draft_revision: 0,
    messages: [],
  };
  saveChat(chat);
  return chat;
}

export function loadChat(id: string): ChatRecord | null {
  const path = chatPath(id);
  if (!path || !existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as ChatRecord;
    if (data.id !== id) return null;
    return {
      ...data,
      tools_enabled: data.tools_enabled === true,
      session_fp: typeof data.session_fp === "string" ? data.session_fp : null,
      draft: typeof data.draft === "string" ? data.draft.slice(0, MAX_DRAFT_LENGTH) : "",
      draft_revision: Number.isSafeInteger(data.draft_revision) && (data.draft_revision ?? 0) >= 0 ? data.draft_revision : 0,
      messages: Array.isArray(data.messages) ? data.messages : [],
    };
  } catch {
    return null;
  }
}

export function listChats(): ChatRecord[] {
  if (!existsSync(chatsDir())) return [];
  return readdirSync(chatsDir())
    .filter((name) => name.endsWith(".json"))
    .map((name) => loadChat(name.slice(0, -5)))
    .filter((chat): chat is ChatRecord => chat !== null)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/** Vista para el navegador: sin nada que no deba ver (hoy no hay secretos
 * en el registro, pero el contrato es explicito). */
export function publicChat(chat: ChatRecord, withMessages: boolean) {
  const messages = withMessages ? chat.messages.map((message) => {
    if (!message.meta || !Object.hasOwn(message.meta, "tools")) return message;
    return {
      ...message,
      meta: {
        ...message.meta,
        tools: Array.isArray(message.meta.tools)
          ? message.meta.tools.map(publicToolCard).filter((card): card is ToolCard => card !== null)
          : [],
      },
    };
  }) : undefined;
  return {
    id: chat.id,
    title: chat.title,
    conversation_url: chat.conversation_url,
    created_at: chat.created_at,
    updated_at: chat.updated_at,
    tools_enabled: chat.tools_enabled,
    message_count: chat.messages.length,
    ...(withMessages ? { session_fp: chat.session_fp } : {}),
    ...(withMessages ? { draft: chat.draft ?? "" } : {}),
    ...(withMessages ? { draft_revision: chat.draft_revision ?? 0 } : {}),
    ...(messages ? { messages } : {}),
  };
}

/** Poda y compacta el historial de mensajes de un chat para mantener la eficiencia de contexto. */
export function pruneMessages(messages: ChatMessage[], maxMessages = 40): ChatMessage[] {
  if (messages.length <= maxMessages) return [...messages];
  const initial = messages[0];
  const tailCount = Math.max(1, maxMessages - 2);
  const tail = messages.slice(-tailCount);
  const prunedCount = messages.length - 1 - tail.length;

  const note: ChatMessage = {
    role: "assistant",
    text: `[Contexto compactado: se podaron ${prunedCount} mensajes intermedios para optimizar la ventana de contexto]`,
    ts: new Date().toISOString(),
  };

  return initial ? [initial, note, ...tail] : [note, ...tail];
}

/** Compacta un ChatRecord persistido o en memoria. */
export function compactChat(chat: ChatRecord, maxMessages = 40): { compacted: boolean; prunedCount: number; chat: ChatRecord } {
  if (chat.messages.length <= maxMessages) {
    return { compacted: false, prunedCount: 0, chat };
  }
  const originalCount = chat.messages.length;
  const compactedMessages = pruneMessages(chat.messages, maxMessages);
  const prunedCount = originalCount - compactedMessages.length;

  const updatedChat: ChatRecord = {
    ...chat,
    messages: compactedMessages,
    updated_at: new Date().toISOString(),
  };

  return {
    compacted: true,
    prunedCount,
    chat: updatedChat,
  };
}

