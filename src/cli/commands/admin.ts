import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { ADMIN_DIR, ADMIN_DOT_LABEL, ADMIN_LABEL, adminEnabled, adminMarker, isAdminLabel } from "../../admin/state";
import { restoreLegacyPermissions, syncLegacyPermissions } from "../../admin/legacy";
import { appendAudit, permissionsPath } from "../../permissions";
import { bridgeHome, isExpired, listUserSessions, mintSession, revokeSession, type CodexSession } from "../../codex-sessions";
import { CONNECTOR_NAME, MENTION } from "../../mcp/identity";
import { configuredTunnelAlias, liveTunnelProcesses, type TunnelProcess } from "../../tunnel-routing";
import { serverUp, startServer, tunnel, tunnelState } from "../services";
import type { CliModule } from "../module";

const DOT_UNIT = "isymcp-dot.service";
const USAGE = `uso: isymcp admin on | off | status | sync | token
       isymcp admin dot [on] | off | status
  on/off      requieren sudo en una terminal local interactiva
  token       muestra los tokens admin vivos (on y dot)
  dot on      admin sin caducidad que sobrevive reinicios: token fijo para ChatGPT Dot y un
              servicio systemd de usuario que levanta server + túnel al arrancar la PC
  dot off     quita el servicio y revoca el token de dot (admin sigue como esté)
  off         apaga TODO: marca root, sesiones admin y dot, y el servicio de dot`;

function sudo(args: string[]): void {
  const result = spawnSync("sudo", args, { stdio: "inherit" });
  if (result.error || result.status !== 0) throw new Error(`sudo falló (${result.error?.message ?? result.status}); no se concedió acceso`);
}

function requireInteractiveLinux(): number {
  if (process.platform !== "linux" || typeof process.getuid !== "function") throw new Error("admin requiere Linux y sudo");
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("admin requiere una terminal local interactiva para sudo");
  const uid = process.getuid();
  if (uid === 0) throw new Error("ejecuta isymcp como tu usuario normal, sin sudo; el comando pedirá sudo");
  return uid;
}

/** The root-owned marker is the authority. It is only ever created or removed with a fresh sudo. */
function setMarker(on: boolean): void {
  const uid = requireInteractiveLinux();
  // Do not accept a cached sudo credential as the operator's activation.
  sudo(["-k"]);
  try {
    sudo(["-v"]);
    if (on) {
      sudo(["/usr/bin/install", "-d", "-m", "0755", ADMIN_DIR]);
      sudo(["/usr/bin/install", "-m", "0644", "/dev/null", adminMarker(uid)]);
      if (!adminEnabled()) throw new Error("la marca de admin no pasó la validación de propietario/permisos");
    } else if (adminEnabled()) {
      sudo(["/usr/bin/unlink", adminMarker(uid)]);
      if (adminEnabled()) throw new Error("no se pudo revocar la marca admin");
    }
  } finally {
    spawnSync("sudo", ["-k"], { stdio: "inherit" });
  }
}

function liveAdmin(label?: string): CodexSession[] {
  return listUserSessions().filter((s) => (label ? s.label === label : isAdminLabel(s.label)) && !isExpired(s));
}

function handoff(token: string): string {
  return `${MENTION}\nturn_token: ${token}\nUsa shell_exec para ejecutar en el host; para trabajos largos usa isymcp(action='shell.start') y consulta con shell.read.`;
}

// ---------- túnel ----------

function tunnelAlias(): string {
  return configuredTunnelAlias(bridgeHome(), process.env.CODEX_WEB_HTTP_TUNNEL_ALIAS);
}

function tunnelsFor(alias: string): TunnelProcess[] {
  return liveTunnelProcesses().filter((p) => !p.profile || p.profile === alias);
}

function describe(p: TunnelProcess): string {
  return `pid ${p.pid} · ${(p.ageSeconds / 3600).toFixed(1)} h · sirve ${p.backendRoot ?? "?"}`;
}

/** Re-read /proc right before signalling: the PID must still be that tunnel-client. */
function stillSameTunnel(p: TunnelProcess): boolean {
  try {
    const argv0 = readFileSync(`/proc/${p.pid}/cmdline`, "utf8").split("\0")[0] ?? "";
    return /(^|\/)tunnel-client$/.test(argv0);
  } catch { return false; }
}

/**
 * `tunnel stop` only closes the runtime it manages. A tunnel-client started by hand (another tmux,
 * another checkout) survives and then competes for the same tunnel_id with the new admin backend:
 * ChatGPT's calls land on either one, and the old one has no admin code.
 */
async function closeSurvivors(alias: string, interactive: boolean): Promise<boolean> {
  const survivors = tunnelsFor(alias);
  if (!survivors.length) return true;
  console.log(`  ⚠ ${survivors.length} tunnel-client de ${alias} siguen vivos tras cerrar el túnel gestionado:`);
  for (const p of survivors) console.log(`    ${describe(p)}`);
  if (!interactive) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("  Si no se cierran, ChatGPT repartirá las llamadas entre backends. ¿Cerrarlos? [s/N] ")).trim().toLowerCase();
  rl.close();
  if (answer !== "s" && answer !== "si" && answer !== "sí") return false;
  for (const p of survivors) {
    if (!stillSameTunnel(p)) continue;
    try { process.kill(p.pid, "SIGTERM"); console.log(`    cerrado pid ${p.pid}`); } catch (e) { console.log(`    no se pudo cerrar pid ${p.pid}: ${String(e)}`); }
  }
  await Bun.sleep(1500);
  return tunnelsFor(alias).length === 0;
}

/** Reload the tunnel so its MCP child runs this checkout with admin support. */
async function reloadTunnel(interactive: boolean): Promise<void> {
  if (!(await serverUp().catch(() => false))) startServer();
  const alias = tunnelAlias();
  const before = tunnelState();
  if (before.running === null && before.state !== "stopped" && !before.ready) {
    throw new Error("no se pudo determinar el estado del túnel; revisa isymcp tunnel status antes de reconectar");
  }
  if (before.running || before.ready) {
    console.log("  ↻ recargando el túnel de ISyMCP para cargar el modo admin");
    tunnel("stop");
    const stopped = tunnelState();
    if (stopped.running !== false && !(stopped.running === null && stopped.state === "stopped" && !stopped.ready)) {
      throw new Error("el túnel anterior no confirmó su cierre; revisa isymcp tunnel status");
    }
  }
  if (!(await closeSurvivors(alias, interactive))) {
    throw new Error("quedan tunnel-client vivos con el mismo perfil; no se abre un duplicado. Revisa: isymcp tunnel doctor");
  }
  tunnel("connect");
  if (process.exitCode) throw new Error("falló la conexión del túnel; revisa isymcp tunnel status");
}

// ---------- dot (persistente) ----------

function unitPath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", DOT_UNIT);
}

export function dotUnit(launcher: string, home = homedir()): string {
  return `# generado por: isymcp admin dot — no editar a mano; quitar con: isymcp admin dot off
[Unit]
Description=ISyMCP admin dot: mantiene server + túnel de ISyMCP para ChatGPT Dot
After=default.target

[Service]
Type=simple
ExecStart=${launcher} admin dot watch
Restart=always
RestartSec=30
# Solo el vigilante muere al parar o reiniciar la unidad: el server y el túnel que levantó siguen vivos.
KillMode=process
Environment=PATH=${home}/.bun/bin:${home}/.local/bin:/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
`;
}

function systemctl(args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function lingerOn(): boolean {
  const r = spawnSync("loginctl", ["show-user", String(process.getuid?.() ?? ""), "-p", "Linger", "--value"], { encoding: "utf8" });
  return (r.stdout ?? "").trim() === "yes";
}

function legacyDrift(): boolean {
  try {
    const d = JSON.parse(readFileSync(permissionsPath(), "utf8")) as Record<string, unknown>;
    return d.host_shell !== true || d.agent_spawn !== true || "host_shell_until" in d || "agent_spawn_until" in d;
  } catch { return true; }
}

/** One pass of what the boot service guarantees. Never escalates: without the root marker it does nothing. */
async function ensureOnce(log: (line: string) => void): Promise<void> {
  if (!adminEnabled()) { log("admin apagado (sin marca root): no se levanta nada"); return; }
  if (!liveAdmin(ADMIN_DOT_LABEL).length) log("aviso: no hay token de dot vivo; corre isymcp admin dot");
  // Older backends only read permissions.json; keep their grants open, but rewrite only on drift.
  if (legacyDrift()) { log("permisos heredados con caducidad o cerrados: sincronizando"); syncLegacyPermissions(); }
  if (!(await serverUp().catch(() => false))) { log("server caído: arrancando"); startServer(); }
  const alias = tunnelAlias();
  const live = tunnelsFor(alias);
  if (live.length > 1) log(`aviso: ${live.length} tunnel-client sobre ${alias}; ChatGPT reparte llamadas. Revisa: isymcp tunnel doctor`);
  if (live.length === 0) {
    log("túnel caído: conectando");
    process.exitCode = 0;
    tunnel("connect");
    if (process.exitCode) { log("la conexión del túnel falló; se reintenta en el siguiente ciclo"); process.exitCode = 0; }
  }
}

async function dot(action: string | undefined, rest: string[]): Promise<void> {
  if (rest.length) throw new Error(USAGE);
  const launcher = join(homedir(), ".local", "bin", "isymcp");
  if (action === "watch") {
    const log = (line: string) => console.log(`[isymcp-dot ${new Date().toISOString()}] ${line}`);
    log("vigilante iniciado");
    for (;;) {
      try { await ensureOnce(log); } catch (e) { log(`error: ${e instanceof Error ? e.message : String(e)}`); }
      await Bun.sleep(60_000);
    }
  }
  if (action === "ensure") { await ensureOnce((l) => console.log(`  ${l}`)); return; }
  if (action === "status") {
    const sessions = liveAdmin(ADMIN_DOT_LABEL);
    console.log(`isymcp admin dot`);
    console.log(`  marca admin:   ${adminEnabled() ? "ENCENDIDA" : "apagada"}`);
    console.log(`  token dot:     ${sessions.length ? sessions.map((s) => s.fp).join(", ") : "ninguno"}`);
    console.log(`  servicio:      ${systemctl(["is-enabled", DOT_UNIT]).out || "?"} / ${systemctl(["is-active", DOT_UNIT]).out || "?"}`);
    console.log(`  linger:        ${lingerOn() ? "sí (arranca sin iniciar sesión)" : "no (arranca al iniciar sesión)"}`);
    console.log(`  túneles:       ${tunnelsFor(tunnelAlias()).map(describe).join(" | ") || "ninguno"}`);
    return;
  }
  if (action === "off") {
    systemctl(["disable", "--now", DOT_UNIT]);
    let n = 0;
    for (const s of liveAdmin(ADMIN_DOT_LABEL)) n += revokeSession(s.fp);
    appendAudit({ action: "admin dot off", decision: "operator", source: "cli" });
    console.log(`  ○ dot apagado: servicio deshabilitado y ${n} token(s) de dot revocados. Admin: ${adminEnabled() ? "sigue ENCENDIDO (isymcp admin off para apagarlo)" : "apagado"}`);
    return;
  }
  if (action !== undefined && action !== "on") throw new Error(USAGE);

  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
  if (!adminEnabled()) {
    console.log("Se habilitará admin sin caducidad y persistente: shell, consolas, GitHub y memoria abiertos para los clientes conectados, también tras reiniciar.");
    setMarker(true);
    appendAudit({ action: "admin on", decision: "operator", source: "sudo-cli dot" });
  }
  syncLegacyPermissions();
  const existing = liveAdmin(ADMIN_DOT_LABEL)[0];
  const session = existing ?? mintSession(homedir(), { label: ADMIN_DOT_LABEL, writable: true, ttlHours: 0, admin: true });
  if (!existing) appendAudit({ action: "admin dot token", decision: "operator", source: "cli", session: session.fp });

  if (!existsSync(launcher)) throw new Error(`no existe el lanzador ${launcher}; instala isymcp antes de dot`);
  mkdirSync(join(unitPath(), ".."), { recursive: true });
  writeFileSync(unitPath(), dotUnit(launcher));
  const reload = systemctl(["daemon-reload"]);
  const enable = systemctl(["enable", DOT_UNIT]);
  if (!reload.ok || !enable.ok) throw new Error(`systemd --user no aceptó ${DOT_UNIT}: ${enable.out || reload.out}`);
  if (!lingerOn()) {
    const r = spawnSync("loginctl", ["enable-linger"], { stdio: "inherit" });
    if (r.status !== 0) console.log("  aviso: sin linger el servicio arranca al iniciar sesión, no al encender. Corre: sudo loginctl enable-linger $USER");
  }
  // Load this checkout's admin MCP into the tunnel now; the service keeps it up from here on.
  await reloadTunnel(interactive);
  const start = systemctl(["restart", DOT_UNIT]);
  if (!start.ok) throw new Error(`no arrancó ${DOT_UNIT}: ${start.out}`);

  console.log(`  ✓ admin dot ${existing ? "ya existía; mismo token" : "creado"} · sesión ${session.fp} · servicio ${DOT_UNIT} habilitado`);
  console.log(`  Pega esto en ChatGPT Dot (instrucciones o memoria; no caduca y sobrevive reinicios):\n${handoff(session.token)}`);
  console.log(`  Ver de nuevo: isymcp admin token · Quitar: isymcp admin dot off · Apagar todo: isymcp admin off`);
}

// ---------- módulo ----------

export const adminModule: CliModule = {
  names: ["admin"],
  async run(sub, rest) {
    if (!sub || sub === "status") {
      console.log(`isymcp admin: ${adminEnabled() ? "ENCENDIDO" : "apagado"}`);
      const live = liveAdmin();
      if (live.length) console.log(`  tokens admin vivos: ${live.map((s) => `${s.label} ${s.fp}`).join(", ")}`);
      return;
    }
    if (sub === "help" || sub === "--help" || sub === "-h") { console.log(USAGE); return; }
    if (sub === "dot") { await dot(rest[0], rest.slice(1)); return; }
    if (sub === "token" && !rest.length) {
      const live = liveAdmin();
      if (!adminEnabled()) console.log("  aviso: admin está apagado; estos tokens no dan acceso hasta isymcp admin on");
      if (!live.length) { console.log("  no hay tokens admin vivos; crea uno con isymcp admin on o isymcp admin dot"); return; }
      for (const s of live) {
        console.log(`\n# ${s.label} · ${s.fp} · creado ${s.createdAt} · cwd ${s.cwd} · sin caducidad`);
        console.log(handoff(s.token));
      }
      appendAudit({ action: "admin token shown", decision: "operator", source: "cli" });
      return;
    }
    if (sub === "sync" && !rest.length) {
      if (!adminEnabled()) throw new Error("admin está apagado; activa primero con isymcp admin on");
      syncLegacyPermissions();
      appendAudit({ action: "admin sync", decision: "operator", source: "admin-active" });
      console.log("  ✓ permisos permanentes sincronizados con instancias anteriores");
      return;
    }
    if ((sub !== "on" && sub !== "off") || rest.length) throw new Error(USAGE);
    console.log(sub === "on"
      ? "Se habilitarán shell, consolas, GitHub y memoria sin caducidad para los clientes conectados, incluidas sus operaciones de escritura y archivo."
      : "Se revocará el modo admin, sus sesiones (incluida la de dot) y el servicio de dot; los procesos ya iniciados pueden seguir vivos.");
    setMarker(sub === "on");
    appendAudit({ action: `admin ${sub}`, decision: "operator", source: "sudo-cli" });
    if (sub === "off") {
      restoreLegacyPermissions();
      // With the marker gone the watcher idles anyway; disabling it keeps "off" meaning off after a reboot.
      systemctl(["disable", "--now", DOT_UNIT]);
      let n = 0;
      for (const session of liveAdmin()) n += revokeSession(session.fp);
      console.log(`  ○ admin apagado; ${n} sesión(es) admin revocadas`);
      return;
    }
    syncLegacyPermissions();
    // Reuse a live interactive admin token instead of piling up never-expiring ones.
    const existing = liveAdmin(ADMIN_LABEL)[0];
    const session = existing ?? mintSession(process.cwd(), { label: ADMIN_LABEL, writable: true, ttlHours: 0, admin: true });
    console.log(`  ✓ admin encendido sin caducidad; sesión ${session.fp}${existing ? " (reutilizada)" : ""}`);
    console.log(`  Copia en ${CONNECTOR_NAME}:\n${handoff(session.token)}\nPara revocar: isymcp admin off`);
    await reloadTunnel(true);
  },
};
