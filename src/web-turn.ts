// web-turn.ts — M7: transporte Web reutilizable (browser persistente).
//
// Extrae la logica probada en scripts/e2e-web.ts (M4-B) a un modulo con una
// sesion LAZY y reutilizada: se lanza el browser la primera vez y la misma
// pestana atiende todos los turnos siguientes. Eso es lo que hace comparables
// los turnos del e2e con los de un servidor.
//
// Sin sesion/cookies no inventa nada: devuelve error nombrado.
import { waitForChatGPTComposer } from "./web-ready";
import { AsyncLocalStorage } from "node:async_hooks";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { defaultBrowserExecutable } from "./platform/browser";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { sanitizeEvidenceText } from "./sanitize";
import { domToMarkdown, markdownMatchesText } from "./dom-markdown";
import { homedir } from "node:os";
import { join } from "node:path";

export interface WebTurnProgressInfo {
  thought?: string;
  markdown?: string;
}

export interface WebTurnResult {
  text: string;
  ms: number;
  submitted: boolean;
  reused: boolean;
  url: string;
  /**
   * Markdown reconstruido del DOM de la respuesta (solo si coincide con
   * `text`). Presentacion para el chat local; `text` no cambia.
   */
  markdown?: string;
  /**
   * Razonamiento o cadena de pensamiento capturada del bloque colapsable (o1, o3, Sol High).
   */
  thought?: string;
}

export interface WebTurnOptions {
  statePath?: string;
  browser?: "chrome" | "shell";
  headed?: boolean;
  settleMs?: number;
  deadlineMs?: number;
  /** Tope de espera mientras ChatGPT sigue generando (boton Detener visible). */
  busyCapMs?: number;
  /** Si ya hay un chat /c/, no abre otro. */
  conversationUrl?: string;
  /**
   * Nombre EXACTO del connector a seleccionar en el composer antes de enviar
   * (p. ej. "Codex ISyMCP"). Si no se pasa, cae a CODEX_WEB_HTTP_CONNECTOR.
   */
  connector?: string;
  /** Responses preflight inside the lock, after navigation and settle. */
  beforeSubmit?: (page: Page) => Promise<void>;
  /** Durable uncertainty marker, before the first click/Enter. */
  onSubmitAttempt?: () => void;
  submitOnce?: boolean;
  /**
   * Navegacion explicita ANTES del turno (dentro del candado): "new" abre una
   * conversacion nueva; "conversation" va a un /c/ concreto. Sin esto, el
   * turno usa la pestana tal como este (comportamiento historico).
   */
  navigate?: WebNavigation;
  /** Avisos de fase para la UI local (navegando / pensando). */
  onPhase?: (phase: "navigating" | "thinking") => void;
  /**
   * Texto parcial MIENTRAS ChatGPT escribe (cada ~400 ms, solo si cambio).
   * Cada llamada trae la respuesta completa hasta ese momento (reemplaza, no
   * concatena): no hay fragmentos que duplicar. Solo lo usa el chat local.
   */
  onProgress?: (partial: string, info?: WebTurnProgressInfo) => void;
}

export type WebNavigation = { to: "new" } | { to: "conversation"; url: string };

export const CHATGPT_HOME = "https://chatgpt.com/";

/** URL canonica de una conversacion (https://chatgpt.com/c/<id>) o null. */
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

/**
 * Never Guess: ¿la respuesta capturada pertenece a un turno NUEVO?
 *   - no habia turno previo (identidad y texto vacios)        -> si;
 *   - el ultimo turno cambio de identidad            -> si (aunque el texto se
 *     repita, p. ej. "OK" dos veces seguidas);
 *   - misma identidad pero texto distinto            -> si (el turno previo no
 *     cambia de texto: es la nueva respuesta renderizandose);
 *   - misma identidad Y mismo texto                  -> NO: es la respuesta
 *     anterior, no se devuelve.
 */
export function isNewAssistantTurn(beforeId: string, beforeText: string, idNow: string, current: string): boolean {
  if (!current) return false;
  if (!beforeId) return !beforeText || current !== beforeText;
  return (Boolean(idNow) && idNow !== beforeId) || current !== beforeText;
}

/** A donde hay que ir (o null si la pestana ya esta donde debe). */
export function navigationTarget(currentUrl: string, nav: WebNavigation | undefined): string | null {
  if (!nav) return null;
  // openSession already loads the homepage. Repeating that navigation tears
  // down its hydrated composer before the first turn can use it.
  if (nav.to === "new") return currentUrl === CHATGPT_HOME ? null : CHATGPT_HOME;
  const target = canonicalConversationUrl(nav.url);
  if (!target) throw new Error(`web_bad_conversation_url: ${nav.url}`);
  return canonicalConversationUrl(currentUrl) === target ? null : target;
}

const CONNECTOR_MENTION_QUERY = "@codex";
const CONNECTOR_MENU_SELECTOR =
  '.__menu-item[tabindex="0"], [data-mention-list-scroll-area] button[data-list-navigation-item="true"]';

function connectorPill(page: Page, appName: string) {
  const quoted = JSON.stringify(appName);
  return page.locator(
    `[data-id^="plugin:"][data-keyword=${quoted}], `
    + `[app-mention-path^="app://"][app-mention-display-name=${quoted}][contenteditable="false"]`,
  );
}

async function connectorSelected(page: Page, appName: string): Promise<boolean> {
  const pill = connectorPill(page, appName).filter({ visible: true });
  return (await pill.count().catch(() => 0)) >= 1;
}

/**
 * Selecciona el connector en el composer (mecanica portada del launcher
 * codex-chatgpt-web: query @codex -> fila exacta del menu (resaltada por
 * teclado) -> Enter -> pill visible). Limpia el composer antes de escribir la
 * mention. Lanza error nombrado si no puede demostrar la seleccion.
 */
async function selectConnector(page: Page, appName: string): Promise<void> {
  if (await connectorSelected(page, appName)) return;
  const composer = page.locator('#prompt-textarea, div[contenteditable="true"]').filter({ visible: true }).first();
  const menuRows = page.locator(CONNECTOR_MENU_SELECTOR);
  const appResult = menuRows.filter({ has: page.getByText(appName, { exact: true }) });
  let lastError = "sin intentos";
  for (let attempt = 1; attempt <= 3; attempt++) {
    await composer.click();
    await page.keyboard.press("Control+a").catch(() => {});
    await page.keyboard.press("Backspace").catch(() => {});
    await page.waitForTimeout(150);
    await composer.click();
    await composer.pressSequentially(CONNECTOR_MENTION_QUERY, { delay: 25 });
    try {
      // 8s: cuentas con throttling tardan varios segundos en poblar el menu
      // (medido 2026-10-06: la fila aparecio ~9 s despues de tipear @codex).
      await appResult.waitFor({ state: "visible", timeout: 8_000 });
    } catch {
      lastError = `intento ${attempt}: el menu no mostro "${appName}"`;
      continue;
    }
    const exact = await appResult.count().catch(() => 0);
    if (exact !== 1) {
      lastError = `intento ${attempt}: filas exactas=${exact}`;
      continue;
    }
    const highlighted = async () =>
      (await appResult.getAttribute("data-highlighted").catch(() => null)) !== null
      || (await appResult.getAttribute("aria-current").catch(() => null)) === "true";
    if (!(await highlighted())) {
      const visibleRows = await menuRows.filter({ visible: true }).count().catch(() => 0);
      for (let step = 0; step < visibleRows && !(await highlighted()); step++) {
        await composer.press("ArrowDown").catch(() => {});
      }
    }
    if (!(await highlighted())) {
      lastError = `intento ${attempt}: la fila no se pudo resaltar`;
      continue;
    }
    await composer.press("Enter");
    try {
      await connectorPill(page, appName).first().waitFor({ state: "visible", timeout: 15_000 });
      return;
    } catch {
      lastError = `intento ${attempt}: sin pill tras Enter`;
    }
  }
  throw new Error(`web_connector_unavailable: ${appName} (${lastError})`);
}

function shellBinary(): string {
  if (process.platform === "win32") return CHROME_BINARY;
  const base = join(homedir(), ".cache", "ms-playwright");
  const dirs = readdirSync(base)
    .filter((name) => name.startsWith("chromium_headless_shell-"))
    .sort()
    .reverse();
  for (const dir of dirs) {
    const bin = join(base, dir, "chrome-headless-shell-linux64", "chrome-headless-shell");
    if (existsSync(bin)) return bin;
  }
  throw new Error("no encontre chrome-headless-shell en ~/.cache/ms-playwright");
}

/**
 * Cloudflare rechaza HeadlessChrome + navigator.webdriver. Este combo pasa:
 * UA del Chrome real (cf_clearance esta atado a ese UA), sin --enable-automation
 * y con la feature AutomationControlled apagada.
 */
export function formatChromeUserAgent(version: string | null | undefined): string {
  const chromeVersion = version?.match(/(\d+\.\d+\.\d+\.\d+)/)?.[1] ?? "153.0.0.0";
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}
/** Chrome completo; CODEX_WEB_HTTP_CHROME para rutas fuera de Ubuntu/Debian. */
const CHROME_BINARY = process.env.CODEX_WEB_HTTP_CHROME?.trim() || defaultBrowserExecutable();

/** Extrae la ultima respuesta del asistente a partir de las marcas de la UI. */
export function extractResponse(main: string): string {
  const markers = ["ChatGPT dijo:", "ChatGPT said:"];
  const idx = Math.max(...markers.map((m) => main.lastIndexOf(m)));
  if (idx < 0) return "";
  let rest = main.slice(idx + markers[0].length);
  const cut = rest.search(
    new RegExp(
      String.raw`(ChatGPT puede cometer errores|ChatGPT can make mistakes|Última respuesta|Tú dijiste:|You said:` +
        String.raw`|(?:^|\n)\s*¿?Te gusta esta personalidad\?|(?:^|\n)\s*Do you like this personality\?)`,
      "i",
    ),
  );
  if (cut >= 0) rest = rest.slice(0, cut);
  return rest.trim();
}

interface OwnedBrowser { close(): Promise<void> }

/** Initialization transfers ownership only when all required steps succeed. */
export async function initializeOwnedBrowser<T>(browser: OwnedBrowser, initialize: () => Promise<T>): Promise<T> {
  try { return await initialize(); }
  catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

/** A detached or failed resource can never be returned as the cached session. */
export class BrowserSessionOwner<T extends { browser: OwnedBrowser; key: string }> {
  private active: T | undefined;
  constructor(private readonly valid: (session: T) => boolean = () => true) {}
  get current(): T | undefined { return this.active && this.valid(this.active) ? this.active : undefined; }
  async close(): Promise<void> {
    const previous = this.active;
    this.active = undefined;
    if (previous) await previous.browser.close().catch(() => {});
  }
  async open(key: string, create: () => Promise<T>): Promise<T> {
    const current = this.current;
    if (current?.key === key) return current;
    await this.close();
    const created = await create();
    this.active = created;
    return created;
  }
}

const sessionOwner = new BrowserSessionOwner<{ browser: Browser; page: Page; key: string }>(
  current => current.browser.isConnected() && !current.page.isClosed(),
);

function isCrashError(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return /Target crashed|Page crashed|Target closed|has been closed|browser has been closed/i.test(m);
}

/** M13c: cierra la sesion rota para que openSession relance el browser. */
async function reviveSession(): Promise<void> {
  await sessionOwner.close();
}

/** Lanza Chrome con la sesion de ChatGPT (mismo perfil para headless y visible). */
export async function launchChatGPTBrowser(
  executablePath: string,
  statePath: string,
  opts: { headless: boolean; sandbox: boolean; viewport?: { width: number; height: number } | null },
): Promise<{ browser: Browser; context: BrowserContext; page: Page }> {
  const browser = await chromium.launch({
    executablePath,
    headless: opts.headless,
    // El headless shell no soporta el sandbox de Chrome; el Chrome completo si.
    chromiumSandbox: opts.sandbox,
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--disable-blink-features=AutomationControlled"],
  });
  return initializeOwnedBrowser(browser, async () => {
    const context = await browser.newContext({
      storageState: statePath,
      locale: "es-ES",
      userAgent: formatChromeUserAgent(browser.version()),
      viewport: opts.viewport === undefined ? { width: 1280, height: 800 } : opts.viewport,
    });
    const page = await context.newPage();
    return { browser, context, page };
  });
}

async function openSession(options: WebTurnOptions): Promise<{ browser: Browser; page: Page }> {
  const which = options.browser ?? "chrome";
  const statePath = options.statePath ?? join(homedir(), ".codex-web-http", "storage-state.json");
  if (!existsSync(statePath)) {
    throw new Error(`web_session_missing: no existe ${statePath}; corre scripts/import-cookies.ts`);
  }
  const key = `${which}|${statePath}|${options.headed ? "headed" : "headless"}`;
  const current = sessionOwner.current;
  if (current?.key === key) return current;

  const executablePath = which === "shell" ? shellBinary() : CHROME_BINARY;
  if (!existsSync(executablePath)) {
    throw new Error(`web_browser_missing: binario no encontrado: ${executablePath}`);
  }
  return sessionOwner.open(key, async () => {
    const { browser, page } = await launchChatGPTBrowser(executablePath, statePath, {
      headless: !options.headed,
      sandbox: which !== "shell",
    });
    return initializeOwnedBrowser(browser, async () => {
      const startUrl = options.conversationUrl?.includes("/c/") ? options.conversationUrl : "https://chatgpt.com/";
      await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await waitForChatGPTComposer(page);
      return { browser, page, key };
    });
  });
}

/**
 * Envia UN prompt y espera la respuesta completa del asistente. Reutiliza la
 * pestana existente (no la cierra entre turnos).
 */
const ASSISTANT_PRIMARY_SELECTOR = [
  // UI 2026-11-27 (medida en vivo): el turno [data-turn-key] ahora envuelve el mensaje del
  // usuario Y la respuesta, y ya no trae "ChatGPT dijo:". La respuesta vive sola en
  // [data-response-body] (su valor es el id del mensaje de la respuesta) o en la unidad ":assistant".
  // Primero esos contenedores limpios; despues los de las UI anteriores.
  '[data-response-body], [data-chatgpt-search-unit-key$=":assistant"]',
  '[data-testid^="conversation-turn-"][data-turn="assistant"]:not([data-turn-key] *)',
  '[data-testid^="conversation-turn-"][data-message-author-role="assistant"]:not([data-turn-key] *)',
  '[data-testid^="conversation-turn-"]:has([data-message-author-role="assistant"]):not([data-turn-key] *)',
  '[data-turn-key]:has([data-conversation-role="assistant"], [data-chatgpt-agent-turn-start])',
].join(",");
// Fallback solo si el primario no matchea NADA: en union con el primario puede
// capturar contenedores que incluyen el turno del usuario (visto 2026-10-06:
// la respuesta HTTP devolvio el eco del mensaje del usuario).
const ASSISTANT_FALLBACK_SELECTOR = '[data-message-author-role="assistant"]';

/** Texto e identidad del MISMO ultimo contenedor en una sola lectura DOM.
 * Un turno nuevo vacio nunca hereda el markdown del turno anterior. */
async function readLastAssistantSnapshot(page: Page): Promise<{ id: string; text: string; thought?: string }> {
  const snapshot = await page.evaluate(([primary, fallback]) => {
    const primaryTurns = Array.from(document.querySelectorAll(primary));
    const turns = (primaryTurns.length > 0 ? primaryTurns : Array.from(document.querySelectorAll(fallback))) as HTMLElement[];
    const last = turns[turns.length - 1];
    if (!last) return { id: "", text: "", thought: "" };

    // Captura de razonamiento / pensamiento colapsable (resumen/trazas visibles en la UI de ChatGPT Web,
    // NO la cadena latente interna completa de tokens CoT del modelo).
    let thought = "";
    if (typeof last.querySelectorAll === "function") {
      const isAssistantMessage = (el: HTMLElement) => {
        const attr = typeof el.getAttribute === "function" ? el.getAttribute("data-markdown-text-style") : null;
        if (attr === "assistant-message") return true;
        if (el.classList && typeof el.classList.contains === "function" && el.classList.contains("markdown")) return true;
        if (typeof el.className === "string" && el.className.split(/\s+/).includes("markdown")) return true;
        return false;
      };

      const thoughtEls = Array.from(last.querySelectorAll(
        '[data-testid="thought-content"], [data-testid="reasoning-content"], details.thought, .thought-content')) as HTMLElement[];
      for (const el of thoughtEls) {
        if (!isAssistantMessage(el)) {
          thought = (el.innerText ?? "").trim();
          if (thought) break;
        }
      }
      if (!thought) {
        const details = Array.from(last.querySelectorAll("details, [data-testid*='thought']")) as HTMLElement[];
        for (const d of details) {
          const t = (d.innerText ?? "").trim();
          if (/pensó|thought|reasoning|thinking/i.test(t) && !isAssistantMessage(d)) {
            thought = t;
            break;
          }
        }
      }
    }

    const marks = last.querySelectorAll('[data-markdown-text-style="assistant-message"], .markdown');
    const text = (marks.length ? (marks[marks.length - 1] as HTMLElement).innerText : last.innerText) ?? "";
    const id = (typeof last.getAttribute === "function" ? (last.getAttribute("data-response-body")
      ?? last.getAttribute("data-turn-id")
      ?? last.getAttribute("data-message-id")
      ?? last.getAttribute("data-turn-key")
      ?? last.getAttribute("data-testid")) : null)
      ?? "";
    if (thought === text.trim()) thought = "";
    return { id, text: text.trim(), thought: thought.trim() };
  }, [ASSISTANT_PRIMARY_SELECTOR, ASSISTANT_FALLBACK_SELECTOR] as const);
  const extracted = extractResponse(snapshot.text);
  return {
    id: snapshot.id,
    // A marked legacy container can have no answer yet. Do not restore its
    // surrounding UI after extractResponse deliberately returned empty.
    text: /ChatGPT (dijo|said):/.test(snapshot.text)
      ? extracted
      : (/^(Tú dijiste|You said):/.test(snapshot.text) ? "" : snapshot.text),
    thought: snapshot.thought || undefined,
  };
}

async function lastAssistantIdentity(page: Page): Promise<string> {
  return (await readLastAssistantSnapshot(page).catch(() => ({ id: "", text: "" }))).id;
}

async function readLastAssistant(page: Page): Promise<string> {
  return (await readLastAssistantSnapshot(page)).text;
}

/** Markdown de la ultima respuesta (mismo elemento que readLastAssistant). */
async function readLastAssistantMarkdown(page: Page, text: string): Promise<string | undefined> {
  const script = `(() => {
    const toMd = ${domToMarkdown.toString()};
    const primary = Array.from(document.querySelectorAll(${JSON.stringify(ASSISTANT_PRIMARY_SELECTOR)}));
    const turns = primary.length > 0 ? primary : Array.from(document.querySelectorAll(${JSON.stringify(ASSISTANT_FALLBACK_SELECTOR)}));
    for (let i = turns.length - 1; i >= 0; i--) {
      // UI 2026-10: data-markdown-text-style; UI anterior: .markdown.
      const marks = turns[i].querySelectorAll('[data-markdown-text-style="assistant-message"], .markdown');
      if (marks.length > 0) return toMd(marks[marks.length - 1]);
    }
    return "";
  })()`;
  try {
    const markdown = String(await page.evaluate(script));
    return markdown && markdownMatchesText(markdown, text) ? markdown : undefined;
  } catch {
    return undefined;
  }
}

async function assistantTurnCount(page: Page): Promise<number> {
  // Mismo orden que ASSISTANT_PRIMARY_SELECTOR: primero los contenedores que solo
  // traen la respuesta (UI 2026-11-27), despues los de las UI anteriores.
  return page
    .locator(ASSISTANT_PRIMARY_SELECTOR)
    .count()
    .catch(() => 0);
}

/**
 * Espera a que la conversacion deje de renderizar antes de capturar la
 * identidad "antes" del turno: si se captura mientras la pagina carga, la
 * virtualizacion cambia identidades y el bridge confunde el ultimo mensaje
 * viejo con una respuesta nueva (carrera observada en la conversacion
 * persistente, 2026-10-06).
 */
async function waitConversationSettle(page: Page, maxMs = 8_000): Promise<void> {
  const deadline = Date.now() + maxMs;
  let last = "";
  let stable = 0;
  while (Date.now() < deadline) {
    // Conteo + identidad del ultimo assistant: en una conversacion recargada la
    // virtualizacion re-keyea turnos y "solo conteo" estabiliza a mitad del
    // render (carrera vista 2026-10-06: se devolvio el turno anterior).
    const signature = `${await assistantTurnCount(page)}|${await lastAssistantIdentity(page)}`;
    stable = signature === last ? stable + 1 : 0;
    if (stable >= 2) return;
    last = signature;
    await page.waitForTimeout(500);
  }
}

/**
 * Envia UN prompt y espera la respuesta completa del asistente. Reutiliza la
 * pestana existente (no la cierra entre turnos).
 *
 * Interaccion con la UI actual (ProseMirror): el draft se siembra con
 * document.execCommand("insertText") — locator.fill() deja el composer vacio —
 * y la respuesta se lee del turno del asistente por DOM, no por el texto
 * localizado "ChatGPT dijo:".
 */
/**
 * ChatGPT deja de aceptar turnos cuando una conversacion llega a su longitud
 * maxima y lo dice con un aviso en lugar de responder (visto 2026-12-11:
 * "Has alcanzado la longitud maxima para esta conversacion"). Sin detectarlo,
 * el turno parecia un fallo de envio o de captura.
 */
export const CONVERSATION_FULL_RE =
  /longitud m[aá]xima (?:para|de) esta conversaci[oó]n|maximum (?:conversation )?length for this conversation|reached the maximum length/i;

async function conversationFull(page: Page): Promise<boolean> {
  const text = await page
    .evaluate(() => (document.querySelector("main") as HTMLElement | null)?.innerText ?? "")
    .catch(() => "");
  return CONVERSATION_FULL_RE.test(text);
}

function conversationFullError(): Error {
  return new Error("web_conversation_full: la conversacion de ChatGPT llego a su longitud maxima; usa otra conversacion");
}

/** Dump decisivo cuando la captura termina vacia (Fase 1 del COMPOSE). */
async function dumpCaptureFailure(page: Page): Promise<void> {
  try {
    const dir = join(homedir(), ".codex-web-http", "run", `capture-fail-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: join(dir, "page.png"), fullPage: false }).catch(() => {});
    const info = await page.evaluate(() => {
      const sel = (s: string) => {
        try {
          const els = Array.from(document.querySelectorAll(s)) as HTMLElement[];
          return { count: els.length, lastText: els.length ? (els[els.length - 1].innerText ?? "").slice(0, 400) : "" };
        } catch {
          return { count: 0, lastText: "" };
        }
      };
      return {
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        selectors: {
          // UI 2026-11-27: la respuesta vive en [data-response-body]; el turno
          // [data-turn-key] envuelve usuario + respuesta (por eso se ve aparte).
          responseBody: sel('[data-response-body]'),
          assistantUnit: sel('[data-chatgpt-search-unit-key$=":assistant"]'),
          markdownAssistant: sel('[data-markdown-text-style="assistant-message"]'),
          conversationTurn: sel('[data-testid^="conversation-turn-"]'),
          authorRole: sel('[data-message-author-role]'),
          markdown: sel(".markdown"),
          assistantPrimary: sel(
            '[data-testid^="conversation-turn-"][data-message-author-role="assistant"], [data-turn-key]:has([data-conversation-role="assistant"])'),
          stopButton: sel('button[data-testid="stop-button"], button[aria-label*="Detener"], button[aria-label*="Stop"]'),
        },
      };
    });
    const dump = sanitizeEvidenceText(JSON.stringify({ ts: new Date().toISOString(), ...info }, null, 2));
    writeFileSync(join(dir, "dump.json"), dump);
  } catch {
    /* el dump nunca debe romper el turno */
  }
}

// Una sola pagina de ChatGPT para todo el proceso: dos turnos a la vez
// escribirian en el mismo composer (y dos primeros turnos lanzarian dos
// Chrome). Todo pasa por este candado, en orden de llegada. Es reentrante
// para que un flujo de varias rondas (context pull/push) lo tome una vez en
// la request y sus sendWebTurn internos no se bloqueen a si mismos.
const webLockContext = new AsyncLocalStorage<true>();
let webLockTail: Promise<unknown> = Promise.resolve();

export function withWebLock<T>(run: () => Promise<T>): Promise<T> {
  if (webLockContext.getStore()) return run();
  const result = webLockTail.then(() => webLockContext.run(true, run));
  webLockTail = result.catch(() => undefined);
  return result;
}

export function sendWebTurn(prompt: string, options: WebTurnOptions = {}): Promise<WebTurnResult> {
  return withWebLock(() => sendWebTurnUnlocked(prompt, options));
}

async function sendWebTurnUnlocked(prompt: string, options: WebTurnOptions = {}): Promise<WebTurnResult> {
  if (!prompt.trim()) throw new Error("web_empty_prompt: prompt vacio");
  const reused = Boolean(sessionOwner.current);
  const { page } = await openSession(options);
  const target = navigationTarget(page.url(), options.navigate);
  if (target) {
    options.onPhase?.("navigating");
    await page.goto(target, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await waitForChatGPTComposer(page);
  }
  options.onPhase?.("thinking");
  const settleMs = options.settleMs ?? 1_000;
  const deadlineMs = options.deadlineMs ?? 120_000;
  const composer = page.locator('#prompt-textarea, div[contenteditable="true"]').filter({ visible: true }).first();
  const t0 = performance.now();
  const composerText = () => composer.innerText().catch(() => "");
  await waitConversationSettle(page);
  await options.beforeSubmit?.(page);

  const connector = options.connector ?? (process.env.CODEX_WEB_HTTP_CONNECTOR?.trim() || undefined);
  if (connector) {
    // La seleccion deja el pill en el composer; el texto se siembra despues
    // (el caret queda al final, el pill se conserva).
    await selectConnector(page, connector);
  } else {
    await composer.click();
    await page.keyboard.press("Control+a").catch(() => {});
    await page.keyboard.press("Backspace").catch(() => {});
    await page.waitForTimeout(150);
  }
  // Model preflight and connector selection can finish hydrating old turns.
  // Compare against the final pre-submit snapshot, never an earlier shell.
  await waitConversationSettle(page);
  const before = await readLastAssistantSnapshot(page);
  const beforeId = before.id;
  const beforeText = before.text;

  await composer.evaluate((el, text) => {
    const element = el as HTMLElement;
    element.focus();
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    document.execCommand("insertText", false, text);
  }, prompt);
  await page.waitForTimeout(400);

  const normalize = (value: string): string => value.replace(/\s+/g, " ").trim();
  const probe = normalize(prompt).slice(0, 24);
  const seeded = normalize(await composerText());
  if (!seeded || !seeded.includes(probe)) {
    // Segundo intento: CDP Input.insertText (como un IME real) por si el
    // execCommand no sembro el texto multi-linea en ProseMirror.
    const cdp = await page.context().newCDPSession(page);
    try {
      await composer.click();
      await page.keyboard.press("Control+a").catch(() => {});
      await page.keyboard.press("Backspace").catch(() => {});
      await cdp.send("Input.insertText", { text: prompt });
    } finally {
      await cdp.detach().catch(() => {});
    }
    await page.waitForTimeout(300);
    const retry = normalize(await composerText());
    if (!retry || !retry.includes(probe)) {
      return { text: "", ms: Math.round(performance.now() - t0), submitted: false, reused, url: page.url() };
    }
  }

  try {
  // Enviar: boton Enviar (ES/EN) o Enter. Se confirma por composer vacio.
  let submitted = false;
  for (let attempt = 1; attempt <= (options.submitOnce ? 1 : 3) && !submitted; attempt++) {
    const send = page
      .locator('button[data-testid="send-button"], #composer-submit-button, button[aria-label*="Enviar"], button[aria-label*="Send"]')
      .first();
    // ChatGPT deshabilita Enviar mientras genera el turno anterior; esperar
    // (visto 2026-10-06: submitted=false en requests consecutivos rapidos).
    for (let wait = 0; wait < 40; wait++) {
      if ((await send.count()) === 0) break;
      if (await send.isEnabled().catch(() => false)) break;
      await page.waitForTimeout(500);
    }
    options.onSubmitAttempt?.();
    if ((await send.count()) > 0 && (await send.isEnabled().catch(() => false))) {
      await send.click().catch(() => {});
    } else {
      await composer.press("Enter").catch(() => {});
    }
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(250);
      if (!(await composerText()).trim()) { submitted = true; break; }
    }
  }
  if (!submitted) {
    if (await conversationFull(page)) throw conversationFullError();
    return { text: "", ms: Math.round(performance.now() - t0), submitted: false, reused, url: page.url() };
  }

  // Esperar el turno del asistente. Fase 1: fin real de la generacion via el
  // indicador "Detener" (evita cortar durante "Ha pensado durante N s", que
  // deja texto intermedio estable). Fase 2: lectura estable del ultimo markdown.
  let deadline = Date.now() + deadlineMs;
  // Modelos con razonamiento largo (modo "Alta", busqueda en memoria) pasan de
  // 90 s con el boton Detener visible. Mientras ChatGPT siga generando se
  // espera hasta este tope; despues de que termina, un margen para leer.
  const busyCap = Date.now() + Math.max(deadlineMs, options.busyCapMs ?? 15 * 60_000);
  const stopButton = page
    .locator('button[data-testid="stop-button"], button[aria-label*="Detener"], button[aria-label*="Stop"]')
    .filter({ visible: true }).first();
  let sawBusy = false;
  let lastProgress = "";
  let lastProgressThought: string | undefined = undefined;
  const graceUntil = Date.now() + 10_000;
  while (Date.now() < (sawBusy ? busyCap : deadline)) {
    const busy = await stopButton.isVisible().catch(() => false);
    if (busy) sawBusy = true;
    if (sawBusy && !busy) break;
    if (!sawBusy && Date.now() > graceUntil) break;
    if (busy && options.onProgress) {
      const snap = await readLastAssistantSnapshot(page).catch(() => ({ id: "", text: "", thought: undefined }));
      const current = snap.text;
      const thought = snap.thought;
      // El turno viejo sigue siendo "el ultimo" hasta que aparece el nuevo o emite pensamiento.
      if ((current && current !== beforeText && current !== lastProgress) || (thought && thought !== lastProgressThought)) {
        lastProgress = current;
        lastProgressThought = thought;
        const md = current ? await readLastAssistantMarkdown(page, current) : undefined;
        try { options.onProgress(md ?? current, { thought, markdown: md }); } catch { /* la UI nunca rompe el turno */ }
      }
    }
    await page.waitForTimeout(400);
  }
  if (sawBusy) deadline = Math.min(busyCap, Math.max(deadline, Date.now() + Math.max(15_000, 10 * settleMs)));
  let text = "";
  let stableSince = 0;
  let proven = false;
  let textId = "";
  while (Date.now() < deadline) {
    // Reasoning/tool transitions can briefly hide Stop, then resume streaming.
    // A stable prefix during that resumed generation is never a complete reply.
    if (await stopButton.isVisible().catch(() => false)) {
      stableSince = 0;
      await page.waitForTimeout(settleMs);
      continue;
    }
    const snapshot = await readLastAssistantSnapshot(page);
    const current = snapshot.text;
    // Never Guess: solo vale si se PRUEBA que es un turno nuevo (identidad o
    // texto distintos del ultimo turno previo). Antes, sin ver "Detener", se
    // podia devolver la respuesta anterior como si fuera la nueva.
    const acceptable = Boolean(current) && isNewAssistantTurn(beforeId, beforeText, snapshot.id, current);
    if (acceptable && current === text && snapshot.id === textId) {
      if (stableSince === 0) stableSince = Date.now();
      if (Date.now() - stableSince >= Math.max(1_500, settleMs)) { proven = true; break; }
    } else {
      stableSince = 0;
      text = acceptable ? current : "";
      textId = snapshot.id;
    }
    await page.waitForTimeout(settleMs);
  }
  // Se agoto el tiempo sin un turno nuevo estable y demostrado: captura vacia
  // (error nombrado aguas arriba), nunca "lo que mas se parezca".
  if (!proven) text = "";
  if (!text.trim()) await dumpCaptureFailure(page);
  // Despues del dump (evidencia) y fuera del bucle que el canario ejecuta.
  if (!text.trim() && await conversationFull(page)) throw conversationFullError();
  const markdown = text.trim() ? await readLastAssistantMarkdown(page, text) : undefined;
  const finalSnapshot = await readLastAssistantSnapshot(page).catch(() => ({ id: "", text: "", thought: undefined }));
  return {
    text: text.trim(),
    ms: Math.round(performance.now() - t0),
    submitted: true,
    reused,
    url: page.url(),
    ...(markdown ? { markdown } : {}),
    ...(finalSnapshot.thought ? { thought: finalSnapshot.thought } : {}),
  };
  } catch (err) {
    if (options.submitOnce || !isCrashError(err)) throw err;
    // M13c: la pagina crasheo. Reviver: relanzar y RECAPTURAR la respuesta ya
    // generada (jamas reenviar el turno). Si no se puede probar, error nombrado.
    await reviveSession();
    const revived = await openSession(options).catch(() => undefined);
    if (revived) {
      await waitConversationSettle(revived.page).catch(() => {});
      const recaptured = (await readLastAssistant(revived.page).catch(() => "")).trim();
      if (recaptured && recaptured !== beforeText) {
        return { text: recaptured, ms: Math.round(performance.now() - t0), submitted: true, reused, url: revived.page.url() };
      }
    }
    throw new Error(`web_page_crashed: la pagina crasheo y no se pudo recapturar (${String(err).slice(0, 120)})`);
  }
}

/** Binario de Chrome segun el modo (para lanzar ventanas fuera de la sesion). */
export function chromeExecutable(which: "chrome" | "shell" = "chrome"): string {
  return which === "shell" ? shellBinary() : CHROME_BINARY;
}

/**
 * Corre fn con la pestana headless (lanzandola si hace falta). El llamador
 * debe estar dentro de withWebLock: la pestana es compartida.
 */
export async function withSessionPage<T>(options: WebTurnOptions, fn: (page: Page) => Promise<T>): Promise<T> {
  const { page } = await openSession(options);
  return fn(page);
}

/** Cierra la sesion perezosa (tests, scripts, apagado). */
export async function closeWebSession(): Promise<void> {
  await sessionOwner.close();
}
