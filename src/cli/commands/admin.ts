import { spawnSync } from "node:child_process";
import { adminEnabled, adminMarker, ADMIN_DIR } from "../../admin/state";
import { restoreLegacyPermissions, syncLegacyPermissions } from "../../admin/legacy";
import { appendAudit } from "../../permissions";
import { isExpired, listUserSessions, mintSession, revokeSession } from "../../codex-sessions";
import { CONNECTOR_NAME, MENTION } from "../../mcp/identity";
import { serverUp, startServer, tunnel, tunnelState } from "../services";
import type { CliModule } from "../module";

const LABEL = "isymcp-admin";

function sudo(args: string[]): void {
  const result = spawnSync("sudo", args, { stdio: "inherit" });
  if (result.error || result.status !== 0) throw new Error(`sudo falló (${result.error?.message ?? result.status}); no se concedió acceso`);
}

export const adminModule: CliModule = {
  names: ["admin"],
  async run(sub, rest) {
    if (!sub || sub === "status") {
      console.log(`isymcp admin: ${adminEnabled() ? "ENCENDIDO" : "apagado"}`);
      return;
    }
    if (sub === "sync" && !rest.length) {
      if (!adminEnabled()) throw new Error("admin está apagado; activa primero con isymcp admin on");
      syncLegacyPermissions();
      appendAudit({ action: "admin sync", decision: "operator", source: "admin-active" });
      console.log("  ✓ permisos permanentes sincronizados con instancias anteriores");
      return;
    }
    if (sub === "help" || sub === "--help" || sub === "-h") {
      console.log("uso: isymcp admin on | off | status | sync\n  on y off requieren sudo en una terminal local interactiva; sync requiere admin encendido");
      return;
    }
    if ((sub !== "on" && sub !== "off") || rest.length) throw new Error("uso: isymcp admin on | off | status");
    if (process.platform !== "linux" || typeof process.getuid !== "function") throw new Error("admin requiere Linux y sudo");
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("admin requiere una terminal local interactiva para sudo");
    const uid = process.getuid();
    if (uid === 0) throw new Error("ejecuta isymcp como tu usuario normal, sin sudo; el comando pedirá sudo");
    console.log(sub === "on"
      ? "Se habilitarán shell, consolas, GitHub y memoria sin caducidad para los clientes conectados, incluidas sus operaciones de escritura y archivo."
      : "Se revocará el modo admin y sus sesiones; los procesos ya iniciados pueden seguir vivos.");
    // Do not accept a cached sudo credential as the operator's activation.
    sudo(["-k"]);
    try {
      sudo(["-v"]);
      if (sub === "on") {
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
    appendAudit({ action: `admin ${sub}`, decision: "operator", source: "sudo-cli" });
    if (sub === "off") {
      restoreLegacyPermissions();
      let n = 0;
      for (const session of listUserSessions()) if (session.label === LABEL && !isExpired(session)) n += revokeSession(session.fp);
      console.log(`  ○ admin apagado; ${n} sesión(es) admin revocadas`);
      return;
    }
    syncLegacyPermissions();
    const session = mintSession(process.cwd(), { label: LABEL, writable: true, ttlHours: 0 });
    console.log(`  ✓ admin encendido sin caducidad; sesión ${session.fp}`);
    console.log(`  Copia en ${CONNECTOR_NAME}:\n${MENTION}\nturn_token: ${session.token}\nUsa shell_exec para ejecutar en el host; para trabajos largos usa isymcp(action='shell.start') y consulta con shell.read.\nPara revocar: isymcp admin off`);
    if (!(await serverUp().catch(() => false))) startServer();
    // An already-running tunnel keeps its old MCP child even after source
    // updates. Reload this alias on explicit activation, never start a second
    // runtime when its status cannot be established.
    const before = tunnelState();
    if (before.running === null && before.state !== "stopped" && !before.ready) {
      throw new Error("admin quedó encendido, pero no se pudo determinar el estado del túnel; revisa isymcp tunnel status antes de reconectar");
    }
    if (before.running || before.ready) {
      console.log("  ↻ recargando el túnel de ISyMCP para cargar el modo admin");
      tunnel("stop");
      const stopped = tunnelState();
      if (stopped.running !== false && !(stopped.running === null && stopped.state === "stopped" && !stopped.ready)) {
        throw new Error("admin quedó encendido, pero el túnel anterior no confirmó su cierre; revisa isymcp tunnel status");
      }
    }
    tunnel("connect");
    if (process.exitCode) throw new Error("admin quedó encendido, pero falló la conexión del túnel; revisa isymcp tunnel status");
  },
};
