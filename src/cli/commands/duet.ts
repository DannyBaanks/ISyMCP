// src/cli/commands/duet.ts — `isymcp duet on [2h] | off | status | stop`
//
// Atajo para integrations/claude-duet: abre el permiso temporal de Duet (`approve.py grant <h> --open`)
// y, si hace falta, levanta el servidor (loopback) y el túnel: Cloudflare rápido (por defecto) o ngrok
// (`isymcp duet tunnel ngrok`), que conserva la misma URL entre arranques.
// El túnel no se toca si ya está vivo: así la URL del conector de claude.ai no cambia.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { CliModule } from "../module";
import { flag } from "../args";
import { parseDuration } from "../../permissions";

const MAX_HOURS = 24; // igual que GRANT_MAX_HOURS en server.py

const USAGE = [
  "uso: isymcp duet on [2h] [--uses N]  permiso temporal abierto para Duet (por defecto 2h, máx 24h, 1000 usos);",
  "                                     levanta servidor y túnel si están caídos y muestra la URL del conector",
  "     isymcp duet yolo on|off|status  modo YOLO persistente (sin caducidad, sin límite de usos, cualquier ruta local)",
  "     isymcp duet off                 revoca permiso temporal y modo YOLO (servidor y túnel siguen, la URL no cambia)",
  "     isymcp duet reload              reinicia solo el servidor MCP para cargar cambios (la URL del túnel NO cambia)",
  "     isymcp duet status              permiso, modo YOLO, servidor y URL del túnel",
  "     isymcp duet tunnel [ngrok|cloudflare]  proveedor del túnel; ngrok da una URL fija (requiere su authtoken)",
  "     isymcp duet stop                revoca permisos y para servidor y túnel (con cloudflare la próxima URL será otra)",
  "     isymcp duet key [new|list|show|revoke|status]  apikeys de Duet (guardar/ver requiere sudo)",
  "                                     key (sin args) = muestra la key activa, creando una si no hay",
].join("\n");

/** HOME del usuario real aunque el CLI corra bajo sudo (donde homedir() sería /root). */
export function realHome(): string {
  const sudoUser = process.env.SUDO_USER;
  if (process.getuid?.() === 0 && sudoUser && sudoUser !== "root") {
    try {
      const line = readFileSync("/etc/passwd", "utf8").split("\n").find((l) => l.startsWith(`${sudoUser}:`));
      const home = line?.split(":")[5];
      if (home) return home;
    } catch {
      /* cae a homedir() */
    }
  }
  return homedir();
}

/** uid/gid del usuario que invocó sudo (los ficheros del usuario deben quedar suyos, no de root). */
export function invokingIds(): { uid: number; gid: number } | null {
  const uid = Number(process.env.SUDO_UID);
  const gid = Number(process.env.SUDO_GID);
  if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(gid) || gid < 0) return null;
  return { uid, gid };
}


/** Horas del permiso a partir de `2h`, `90m`, `1.5` (horas) o `--for 2h`. null si no se entiende. */
export function parseDuetHours(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return 2;
  const plain = Number(raw);
  const ms = Number.isFinite(plain) && raw.trim() !== "" ? plain * 3_600_000 : parseDuration(raw);
  if (ms === null || !(ms > 0)) return null;
  return ms / 3_600_000;
}

function paths(root: string) {
  const dir = join(root, "integrations", "claude-duet");
  const state = process.env.ISYMCP_DUET_STATE || join(realHome(), ".local", "state", "isymcp-duet");
  const port = Number(process.env.ISYMCP_DUET_PORT || 8733);
  return {
    dir, state, port,
    serverPid: join(state, "server.pid"), serverLog: join(state, "server.log"),
    tunnelPid: join(state, "cloudflared.pid"), tunnelLog: join(state, "cloudflared.log"),
    ngrokPid: join(state, "ngrok.pid"), ngrokLog: join(state, "ngrok.log"), tunnelConf: join(state, "tunnel.json"),
    keyHashes: join(state, "keys.hashes.json"),
  };
}
type Paths = ReturnType<typeof paths>;

/** ¿Vive el pid del archivo y su línea de comandos contiene `needle`? (Linux: /proc; si no, kill 0). */
function pidAlive(pidFile: string, needle: string): number | null {
  if (!existsSync(pidFile)) return null;
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    return cmdline.includes(needle) ? pid : null;
  } catch {
    try { process.kill(pid, 0); return process.platform === "linux" ? null : pid; } catch { return null; }
  }
}

async function serverUp(p: Paths): Promise<boolean> {
  try {
    // Sin token responde 401: basta con que conteste.
    const r = await fetch(`http://127.0.0.1:${p.port}/mcp`, { method: "POST", body: "{}", signal: AbortSignal.timeout(2000) });
    return r.status > 0;
  } catch {
    return false;
  }
}

function tunnelUrl(p: Paths): string | null {
  if (!existsSync(p.tunnelLog)) return null;
  const all = readFileSync(p.tunnelLog, "utf8").match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g);
  return all ? all[all.length - 1]! : null;
}

/** Detecta túnel rápido expirado en Cloudflare (proceso vivo pero en bucle "Tunnel not found"). */
export function tunnelLogExpired(logText: string): boolean {
  // Ignora huecos NUL (\0) si un proceso anterior escribió al cierre tras truncar el log.
  const tail = logText.replace(/\0+/g, "").slice(-8192);
  const errIdx = tail.lastIndexOf("Unauthorized: Tunnel not found");
  if (errIdx === -1) return false;
  return errIdx > tail.lastIndexOf("Registered tunnel connection");
}

function tunnelExpired(p: Paths): boolean {
  if (!existsSync(p.tunnelLog)) return false;
  try {
    return tunnelLogExpired(readFileSync(p.tunnelLog, "utf8"));
  } catch {
    return false;
  }
}

function detached(cmd: string, args: string[], log: string, pidFile: string, cwd?: string): number {
  const fd = openSync(log, "w");
  const child = spawn(cmd, args, { cwd, detached: true, stdio: ["ignore", fd, fd] });
  child.unref();
  writeFileSync(pidFile, `${child.pid}\n`);
  return child.pid!;
}

async function ensureServer(p: Paths): Promise<void> {
  if (await serverUp(p)) return;
  const pid = detached("python3", [join(p.dir, "server.py"), "--port", String(p.port)], p.serverLog, p.serverPid, p.dir);
  for (let i = 0; i < 20; i++) {
    if (await serverUp(p)) { console.log(`  ✓ servidor Duet arriba en 127.0.0.1:${p.port} (pid ${pid})`); return; }
    await Bun.sleep(250);
  }
  throw new Error(`el servidor Duet no respondió en :${p.port}; revisa ${p.serverLog}`);
}

type Tunnel = { url: string; fresh: boolean };
type Provider = "cloudflare" | "ngrok";
/** Proveedor elegido y última URL pública de ngrok (el log solo muestra la interna si hay Cloud Endpoint). */
type TunnelConf = { provider: Provider; ngrokUrl?: string };

function tunnelConf(p: Paths): TunnelConf {
  if (!existsSync(p.tunnelConf)) return { provider: "cloudflare" };
  let data: Partial<TunnelConf> | null = null;
  try { data = JSON.parse(readFileSync(p.tunnelConf, "utf8")) as Partial<TunnelConf>; } catch { /* se informa abajo */ }
  if (data?.provider !== "cloudflare" && data?.provider !== "ngrok") {
    throw new Error(`configuración de túnel inválida: ${p.tunnelConf} (arréglala con 'isymcp duet tunnel ngrok|cloudflare')`);
  }
  return { provider: data.provider, ngrokUrl: typeof data.ngrokUrl === "string" ? data.ngrokUrl : undefined };
}

function saveTunnelConf(p: Paths, conf: TunnelConf): void {
  writePrivate(p.tunnelConf, `${JSON.stringify(conf, null, 2)}\n`, invokingIds());
}

/** Lee el log de `ngrok http`: URL publicada, dirección ya ocupada (ERR_NGROK_334) u otro error. */
export function parseNgrokLog(text: string): { url?: string; busy?: string; error?: string } {
  const url = text.match(/msg="started tunnel".*\burl=(https?:\/\/[^\s"]+)/)?.[1];
  if (url) return { url };
  const busy = text.match(/The endpoint '(https?:\/\/[^']+)' is already online/)?.[1];
  if (busy) return { busy };
  const code = text.match(/ERR_NGROK_\d+/)?.[0];
  if (!code) return {};
  const detail = text.split("\n").find((l) => /^ERROR:\s+\S/.test(l))?.replace(/^ERROR:\s+/, "").trim();
  return { error: detail && !detail.includes(code) ? `${detail} (${code})` : code };
}

/** ¿Contesta Duet en la URL pública? Sin token responde 401 con su propio JSON. */
async function publicUp(url: string): Promise<boolean> {
  try {
    const r = await fetch(`${url}/mcp`, { method: "POST", body: "{}", signal: AbortSignal.timeout(5000) });
    return r.status === 401 && (await r.text()).includes('"unauthorized"');
  } catch {
    return false;
  }
}

async function startNgrok(p: Paths, extra: string[]): Promise<ReturnType<typeof parseNgrokLog>> {
  // --inspect=false: el inspector local guardaría las peticiones, con el Bearer en claro.
  detached("ngrok", ["http", String(p.port), ...extra, "--inspect=false", "--log=stdout", "--log-format=logfmt"], p.ngrokLog, p.ngrokPid);
  for (let i = 0; i < 80; i++) {
    const seen = parseNgrokLog(readFileSync(p.ngrokLog, "utf8"));
    if (seen.url || seen.busy || seen.error) return seen;
    if (i > 4 && !pidAlive(p.ngrokPid, "ngrok")) break;
    await Bun.sleep(250);
  }
  return {};
}

/** URL viva de ngrok, o null si el proceso no corre. */
function ngrokUrl(p: Paths): string | null {
  return pidAlive(p.ngrokPid, "ngrok") ? tunnelConfOrNull(p)?.ngrokUrl ?? null : null;
}

async function ensureNgrok(p: Paths): Promise<Tunnel> {
  const live = ngrokUrl(p);
  if (live) return { url: live, fresh: false };
  if (pidAlive(p.ngrokPid, "ngrok")) await stopAndWait(p.ngrokPid, "ngrok", "ngrok sin URL");
  if (!Bun.which("ngrok")) throw new Error("no encuentro ngrok en el PATH (instálalo y ejecuta: ngrok config add-authtoken <token>)");
  const before = tunnelConfOrNull(p)?.ngrokUrl;

  let seen = await startNgrok(p, []);
  let url = seen.url;
  if (seen.busy) {
    // La cuenta trae un Cloud Endpoint en su dominio: el agente se conecta por el endpoint interno.
    url = seen.busy;
    if (pidAlive(p.ngrokPid, "ngrok")) await stopAndWait(p.ngrokPid, "ngrok", "primer intento de ngrok");
    seen = await startNgrok(p, ["--url", "https://default.internal"]);
  }
  const fail = async (why: string): Promise<never> => {
    if (pidAlive(p.ngrokPid, "ngrok")) await stopAndWait(p.ngrokPid, "ngrok", "ngrok");
    throw new Error(`${why}; revisa ${p.ngrokLog}`);
  };
  if (!url || !seen.url) return fail(`ngrok no abrió el túnel: ${seen.error ?? (seen.busy ? `${seen.busy} ya está en uso` : "sin respuesta en 20 s")}`);
  for (let i = 0; i < 10; i++) {
    if (await publicUp(url)) {
      saveTunnelConf(p, { provider: "ngrok", ngrokUrl: url });
      return { url, fresh: url !== before };
    }
    await Bun.sleep(1000);
  }
  return fail(`ngrok arrancó, pero Duet no responde en ${url} (¿otra máquina usa esa dirección, o el Cloud Endpoint no reenvía a https://default.internal?)`);
}

function tunnelConfOrNull(p: Paths): TunnelConf | null {
  try { return tunnelConf(p); } catch { return null; }
}

async function ensureCloudflare(p: Paths): Promise<Tunnel> {
  const live = pidAlive(p.tunnelPid, "cloudflared");
  const old = tunnelUrl(p);
  if (live && old && !tunnelExpired(p)) return { url: old, fresh: false };
  if (live) await stopAndWait(p.tunnelPid, "cloudflared", "túnel caducado");
  detached("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${p.port}`], p.tunnelLog, p.tunnelPid);
  for (let i = 0; i < 60; i++) {
    const url = tunnelUrl(p);
    if (url) return { url, fresh: true };
    await Bun.sleep(500);
  }
  throw new Error(`cloudflared no dio URL en 30 s (¿rate limit 429?); revisa ${p.tunnelLog}`);
}

function tunnelState(p: Paths): { provider: Provider; tpid: number | null; url: string | null; expired: boolean } {
  const { provider } = tunnelConf(p);
  if (provider === "ngrok") return { provider, tpid: pidAlive(p.ngrokPid, "ngrok"), url: ngrokUrl(p), expired: false };
  const tpid = pidAlive(p.tunnelPid, "cloudflared");
  return { provider, tpid, url: tunnelUrl(p), expired: tpid ? tunnelExpired(p) : false };
}

function ensureTunnel(p: Paths): Promise<Tunnel> {
  return tunnelConf(p).provider === "ngrok" ? ensureNgrok(p) : ensureCloudflare(p);
}

function printConnector(t: Tunnel): void {
  console.log(`\n  URL del conector: ${t.url}/mcp`);
  if (t.fresh) console.log("  ⚠ la URL es NUEVA: pégala en el conector de claude.ai (··· → editar)");
  else console.log("  (misma URL de antes: no hay que tocar el conector)");
}

/** Muestra o cambia el proveedor. Si había un túnel abierto, abre el nuevo antes de cerrar el anterior. */
async function tunnelCmd(p: Paths, target: string | undefined): Promise<void> {
  if (target === undefined || target === "status") {
    const conf = tunnelConf(p);
    console.log(`  proveedor: ${conf.provider}${conf.provider === "ngrok" && conf.ngrokUrl ? ` · ${conf.ngrokUrl}/mcp` : ""}`);
    return;
  }
  if (target !== "ngrok" && target !== "cloudflare") throw new Error(`uso: proveedor desconocido '${target}' (ngrok | cloudflare)\n${USAGE}`);
  const wasOpen = pidAlive(p.tunnelPid, "cloudflared") || pidAlive(p.ngrokPid, "ngrok");
  if (!wasOpen) {
    saveTunnelConf(p, { provider: target, ngrokUrl: tunnelConfOrNull(p)?.ngrokUrl });
    console.log(`  ✓ proveedor: ${target} (se abrirá con 'isymcp duet on' o 'isymcp duet yolo on')`);
    return;
  }
  await ensureServer(p);
  const t = target === "ngrok" ? await ensureNgrok(p) : await ensureCloudflare(p);
  saveTunnelConf(p, { provider: target, ngrokUrl: target === "ngrok" ? t.url : tunnelConfOrNull(p)?.ngrokUrl });
  if (target === "ngrok") await stopAndWait(p.tunnelPid, "cloudflared", "túnel de cloudflare");
  else await stopAndWait(p.ngrokPid, "ngrok", "túnel de ngrok");
  console.log(`  ✓ proveedor: ${target}`);
  printConnector(t);
}

function approve(p: Paths, args: string[]): number {
  const r = spawnSync("python3", [join(p.dir, "approve.py"), ...args], { stdio: "inherit", env: process.env });
  return r.status ?? 1;
}

/** Envía SIGTERM y espera a que el proceso salga antes de reutilizar su archivo de log. */
async function stopAndWait(pidFile: string, needle: string, label: string, waitMs = 3000): Promise<void> {
  const pid = pidAlive(pidFile, needle);
  if (!pid) { console.log(`  ${label}: no estaba corriendo`); return; }
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && pidAlive(pidFile, needle)) {
    await Bun.sleep(100);
  }
  if (pidAlive(pidFile, needle)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* ya salió */ }
    await Bun.sleep(100);
  }
  console.log(`  ✓ ${label} parado (pid ${pid})`);
}

// ---------- apikeys de Duet ----------
// Las keys en claro viven bajo root (/etc/isymcp-duet/keys.json, 0600): verlas o crearlas exige sudo.
// El servidor corre como el usuario y nunca ve la key: recibe solo su sha256 en el índice
// keys.hashes.json del STATE (0600 del usuario), que este CLI reescribe en cada cambio.
export type DuetKey = {
  id: string;
  name: string;
  key: string;
  hash: string;
  prefix: string;
  created: number;
  revoked: number | null;
};
export type KeyStore = { version: 1; keys: DuetKey[] };

export function keyStorePath(): string {
  return process.env.ISYMCP_DUET_KEYSTORE || "/etc/isymcp-duet/keys.json";
}

export function sha256hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function loadKeyStore(path: string): KeyStore {
  if (!existsSync(path)) return { version: 1, keys: [] };
  const data = JSON.parse(readFileSync(path, "utf8")) as Partial<KeyStore>;
  if (!data || !Array.isArray(data.keys)) throw new Error(`keystore inválido (no lo sobrescribo): ${path}`);
  return { version: 1, keys: data.keys as DuetKey[] };
}

/** Índice que consume el servidor: id -> {name, prefix, hash, created, active}. Sin secretos en claro. */
export function hashIndex(store: KeyStore): string {
  const keys: Record<string, unknown> = {};
  for (const k of store.keys) {
    keys[k.id] = { name: k.name, prefix: k.prefix, hash: k.hash, created: k.created, active: k.revoked === null };
  }
  return `${JSON.stringify({ version: 1, updated: new Date().toISOString(), keys }, null, 2)}\n`;
}

export function newDuetKey(name: string): DuetKey {
  const key = `duet_${randomBytes(24).toString("base64url")}`;
  return {
    id: randomBytes(4).toString("hex"),
    name,
    key,
    hash: sha256hex(key),
    prefix: key.slice(0, 12),
    created: Math.floor(Date.now() / 1000),
    revoked: null,
  };
}

function ownerOf(path: string): { uid: number; gid: number } | null {
  try { const st = statSync(path); return { uid: st.uid, gid: st.gid }; } catch { return null; }
}

/** Escribe 0600 (tmp + rename) y deja el fichero al usuario indicado si se puede. */
function writePrivate(path: string, body: string, owner: { uid: number; gid: number } | null): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, body, { mode: 0o600 });
  if (owner) {
    try { chownSync(tmp, owner.uid, owner.gid); } catch { /* sin CAP_CHOWN: queda como esté */ }
  }
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export function saveKeyStore(path: string, store: KeyStore): void {
  writePrivate(path, `${JSON.stringify(store, null, 2)}\n`, null);
}

function requireRoot(hint: string): boolean {
  if (process.getuid?.() === 0) return true;
  const cmd = `sudo isymcp duet key${hint ? ` ${hint}` : ""}`;
  console.error(`✗ esto necesita root: ${cmd}`);
  console.error(`  (si sudo no encuentra isymcp: ${cmd.replace("sudo isymcp", 'sudo "$(command -v isymcp)"')})`);
  process.exitCode = 2;
  return false;
}

export function countKeys(p: Paths): { active: number; total: number } {
  if (!existsSync(p.keyHashes)) return { active: 0, total: 0 };
  try {
    const idx = JSON.parse(readFileSync(p.keyHashes, "utf8")) as { keys?: Record<string, { active?: boolean }> };
    const all = Object.values(idx.keys ?? {});
    return { active: all.filter((v) => v.active !== false).length, total: all.length };
  } catch {
    return { active: 0, total: 0 };
  }
}

function fmtDate(epoch: number): string {
  return new Date(epoch * 1000).toISOString().slice(0, 16).replace("T", " ");
}

function syncKeyHashes(p: Paths): void {
  mkdirSync(p.state, { recursive: true, mode: 0o700 });
  const owner = invokingIds() ?? ownerOf(p.state);
  writePrivate(p.keyHashes, hashIndex(loadKeyStore(keyStorePath())), owner);
}

function keyCmd(p: Paths, rest: string[]): void {
  const action = rest[0] && !rest[0].startsWith("--") ? rest[0]! : "";
  const tail = action ? rest.slice(1) : rest;
  const store = (): KeyStore => loadKeyStore(keyStorePath());
  const match = (s: KeyStore, ref: string): DuetKey | undefined => {
    const hits = s.keys.filter((k) => k.id === ref || k.name === ref || k.prefix === ref || k.key === ref);
    if (hits.length > 1) throw new Error(`'${ref}' coincide con ${hits.length} keys: usa el id`);
    return hits[0];
  };

  if (action === "status") {
    const n = countKeys(p);
    console.log(`  keys: ${n.active} activa(s) de ${n.total} · índice ${p.keyHashes}`);
    if (!existsSync(keyStorePath())) console.log("  (sin keystore todavía: sudo isymcp duet key new)");
    return;
  }
  if (!requireRoot(action === "new" ? "new" : action === "revoke" ? "revoke" : "")) return;

  if (action === "list") {
    const s = store();
    if (!s.keys.length) { console.log("  sin apikeys todavía · sudo isymcp duet key new"); return; }
    console.log("  id        nombre              prefijo       creada            estado");
    for (const k of s.keys) {
      const estado = k.revoked === null ? "activa" : "revocada";
      console.log(`  ${k.id.padEnd(9)} ${k.name.slice(0, 18).padEnd(19)} ${k.prefix.padEnd(13)} ${fmtDate(k.created)}  ${estado}`);
    }
    console.log(`  keystore: ${keyStorePath()} (0600, root)`);
    return;
  }

  if (action === "revoke") {
    const ref = tail.find((a) => !a.startsWith("--"));
    if (!ref) throw new Error("uso: sudo isymcp duet key revoke <id|nombre>");
    const s = store();
    const k = match(s, ref);
    if (!k) throw new Error(`no existe la key '${ref}' (mira: sudo isymcp duet key list)`);
    if (k.revoked !== null) throw new Error(`la key '${k.id}' ya estaba revocada`);
    k.revoked = Math.floor(Date.now() / 1000);
    saveKeyStore(keyStorePath(), s);
    syncKeyHashes(p);
    console.log(`  ✓ revocada '${k.name}' (id ${k.id}); el servidor deja de aceptar esa key al instante`);
    return;
  }

  if (action === "" || action === "show" || action === "new") {
    const s = store();
    if (action === "new") {
      const name = flag("--name", tail) ?? `key-${s.keys.length + 1}`;
      const k = newDuetKey(name);
      s.keys.push(k);
      saveKeyStore(keyStorePath(), s);
      syncKeyHashes(p);
      console.log(k.key);
      console.log(`  nueva apikey '${name}' (id ${k.id}) guardada en ${keyStorePath()} (0600 root)`);
      console.log("  úsala como header Authorization: Bearer <key>");
      return;
    }
    const ref = tail.find((a) => !a.startsWith("--"));
    let k: DuetKey | undefined;
    if (ref) {
      k = match(s, ref);
      if (!k) throw new Error(`no existe la key '${ref}' (mira: sudo isymcp duet key list)`);
    } else {
      k = s.keys.filter((x) => x.revoked === null).at(-1);
      if (!k) {
        const fresh = newDuetKey("default");
        s.keys.push(fresh);
        saveKeyStore(keyStorePath(), s);
        syncKeyHashes(p);
        console.log(fresh.key);
        console.log(`  creada la apikey 'default' (id ${fresh.id}) · ${keyStorePath()}`);
        return;
      }
    }
    console.log(k.key);
    console.log(`  '${k.name}' (id ${k.id}) · creada ${fmtDate(k.created)}${k.revoked === null ? "" : " · REVOCADA"}`);
    console.log("  trátala como contraseña: va en el header Authorization: Bearer <key>");
    return;
  }

  throw new Error("uso: isymcp duet key [new|list|show|revoke|status]");
}

export const duetModule: CliModule = {
  names: ["duet"],
  async run(sub, rest, ctx) {
    const p = paths(ctx.root);
    if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
      console.log(USAGE);
      return;
    }
    if (!existsSync(join(p.dir, "server.py"))) throw new Error(`no encuentro ${p.dir}/server.py`);
    const stateExisted = existsSync(p.state);
    mkdirSync(p.state, { recursive: true });
    // Bajo sudo: si creamos el STATE nosotros, que quede del usuario (el servidor corre como él).
    if (!stateExisted && process.getuid?.() === 0) {
      const owner = invokingIds();
      if (owner) { try { chownSync(p.state, owner.uid, owner.gid); } catch { /* best effort */ } }
    }

    if (sub === "key") {
      keyCmd(p, rest);
      return;
    }

    if (sub === "on") {
      const uses = flag("--uses", rest);
      const raw = flag("--for", rest) ?? rest.find((a, idx) => !a.startsWith("--") && rest[idx - 1] !== "--uses" && rest[idx - 1] !== "--for");
      const hours = parseDuetHours(raw);
      if (hours === null) throw new Error(`uso: duración no válida '${raw}' (usa 30m, 2h, 1.5)\n${USAGE}`);
      if (hours > MAX_HOURS) throw new Error(`uso: máximo ${MAX_HOURS}h\n${USAGE}`);
      await ensureServer(p);
      const t = await ensureTunnel(p);
      const grantArgs = ["grant", String(Number(hours.toFixed(4))), "--open"];
      if (uses !== undefined) grantArgs.push("--uses", uses);
      const rc = approve(p, grantArgs);
      if (rc !== 0) throw new Error(`approve.py grant falló (rc=${rc})`);
      printConnector(t);
      return;
    }
    if (sub === "tunnel") {
      await tunnelCmd(p, rest[0]);
      return;
    }
    if (sub === "off") {
      approve(p, ["yolo", "off"]);
      process.exitCode = approve(p, ["grant", "off"]);
      return;
    }
    if (sub === "yolo") {
      const action = rest[0] ?? "status";
      if (action === "on") {
        await ensureServer(p);
        const t = await ensureTunnel(p);
        const rc = approve(p, ["yolo", "on"]);
        if (rc !== 0) throw new Error(`approve.py yolo on falló (rc=${rc})`);
        printConnector(t);
        return;
      }
      if (action === "off" || action === "status") {
        process.exitCode = approve(p, ["yolo", action]);
        return;
      }
      throw new Error(`uso: subcomando yolo desconocido '${action}' (usa on | off | status)\n${USAGE}`);
    }
    if (sub === "reload") {
      await stopAndWait(p.serverPid, "server.py", "servidor");
      for (let i = 0; i < 20; i++) {
        if (!(await serverUp(p))) break;
        await Bun.sleep(150);
      }
      await ensureServer(p);
      const { tpid, url, expired } = tunnelState(p);
      if (tpid && url && !expired) {
        console.log(`  túnel intacto: ${url}/mcp (pid ${tpid})`);
        console.log("  (si añadiste herramientas nuevas, refresca el conector en claude.ai para recargar tools/list)");
      } else if (tpid && url) {
        console.log(`  túnel CADUCADO en Cloudflare: ${url}/mcp (pid ${tpid}; usa \`isymcp duet on\` para renovar)`);
      } else {
        console.log("  túnel: caído (usa `isymcp duet on` para levantarlo)");
      }
      return;
    }
    if (sub === "status") {
      const up = await serverUp(p);
      const { provider, tpid, url, expired } = tunnelState(p);
      console.log(`  servidor: ${up ? `arriba en 127.0.0.1:${p.port}` : "caído"}`);
      console.log(`  túnel:    ${tpid && url ? `${url}/mcp (${provider}, pid ${tpid}${expired ? ", CADUCADO en Cloudflare: usa 'isymcp duet on' para renovar" : ""})` : `caído (${provider})`}`);
      const keys = countKeys(p);
      if (keys.total) console.log(`  keys:     ${keys.active} activa(s) de ${keys.total} (sudo isymcp duet key list)`);
      process.stdout.write("  ");
      approve(p, ["yolo", "status"]);
      process.stdout.write("  ");
      approve(p, ["grant", "status"]);
      return;
    }
    if (sub === "stop") {
      approve(p, ["yolo", "off"]);
      approve(p, ["grant", "off"]);
      await stopAndWait(p.tunnelPid, "cloudflared", "túnel de cloudflare");
      await stopAndWait(p.ngrokPid, "ngrok", "túnel de ngrok");
      await stopAndWait(p.serverPid, "server.py", "servidor");
      return;
    }
    throw new Error(`uso: subcomando desconocido '${sub}'\n${USAGE}`);
  },
};
