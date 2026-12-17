// src/cli/commands/duet.ts — `isymcp duet on [2h] | off | status | stop`
//
// Atajo para integrations/claude-duet: abre el permiso temporal de Duet (`approve.py grant <h> --open`)
// y, si hace falta, levanta el servidor (loopback) y el túnel rápido de Cloudflare.
// El túnel no se toca si ya está vivo: así la URL del conector de claude.ai no cambia.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
  "     isymcp duet stop                revoca permisos y para servidor y túnel (la próxima URL será otra)",
].join("\n");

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
  const state = process.env.ISYMCP_DUET_STATE || join(homedir(), ".local", "state", "isymcp-duet");
  const port = Number(process.env.ISYMCP_DUET_PORT || 8733);
  return {
    dir, state, port,
    serverPid: join(state, "server.pid"), serverLog: join(state, "server.log"),
    tunnelPid: join(state, "cloudflared.pid"), tunnelLog: join(state, "cloudflared.log"),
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
  const tail = logText.slice(-4096);
  return tail.includes("Unauthorized: Tunnel not found");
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

async function ensureTunnel(p: Paths): Promise<{ url: string; fresh: boolean }> {
  const live = pidAlive(p.tunnelPid, "cloudflared");
  const old = tunnelUrl(p);
  if (live && old && !tunnelExpired(p)) return { url: old, fresh: false };
  if (live) stopPid(p.tunnelPid, "cloudflared", "túnel caducado");
  detached("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${p.port}`], p.tunnelLog, p.tunnelPid);
  for (let i = 0; i < 60; i++) {
    const url = tunnelUrl(p);
    if (url) return { url, fresh: true };
    await Bun.sleep(500);
  }
  throw new Error(`cloudflared no dio URL en 30 s (¿rate limit 429?); revisa ${p.tunnelLog}`);
}

function approve(p: Paths, args: string[]): number {
  const r = spawnSync("python3", [join(p.dir, "approve.py"), ...args], { stdio: "inherit", env: process.env });
  return r.status ?? 1;
}

function stopPid(pidFile: string, needle: string, label: string): void {
  const pid = pidAlive(pidFile, needle);
  if (!pid) { console.log(`  ${label}: no estaba corriendo`); return; }
  process.kill(pid, "SIGTERM");
  console.log(`  ✓ ${label} parado (pid ${pid})`);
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
    mkdirSync(p.state, { recursive: true });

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
      console.log(`\n  URL del conector: ${t.url}/mcp`);
      if (t.fresh) console.log("  ⚠ el túnel es NUEVO: pega esta URL en el conector de claude.ai (··· → editar)");
      else console.log("  (mismo túnel de antes: no hay que tocar el conector)");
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
        console.log(`\n  URL del conector: ${t.url}/mcp`);
        if (t.fresh) console.log("  ⚠ el túnel es NUEVO: pega esta URL en el conector de claude.ai (··· → editar)");
        else console.log("  (mismo túnel de antes: no hay que tocar el conector)");
        return;
      }
      if (action === "off" || action === "status") {
        process.exitCode = approve(p, ["yolo", action]);
        return;
      }
      throw new Error(`uso: subcomando yolo desconocido '${action}' (usa on | off | status)\n${USAGE}`);
    }
    if (sub === "reload") {
      stopPid(p.serverPid, "server.py", "servidor");
      for (let i = 0; i < 20; i++) {
        if (!(await serverUp(p))) break;
        await Bun.sleep(150);
      }
      await ensureServer(p);
      const tpid = pidAlive(p.tunnelPid, "cloudflared");
      const url = tunnelUrl(p);
      if (tpid && url) {
        console.log(`  túnel intacto: ${url}/mcp (pid ${tpid})`);
        console.log("  (si añadiste herramientas nuevas, refresca el conector en claude.ai para recargar tools/list)");
      } else {
        console.log("  túnel: caído (usa `isymcp duet on` para levantarlo)");
      }
      return;
    }
    if (sub === "status") {
      const up = await serverUp(p);
      const tpid = pidAlive(p.tunnelPid, "cloudflared");
      const url = tunnelUrl(p);
      const expired = tpid ? tunnelExpired(p) : false;
      console.log(`  servidor: ${up ? `arriba en 127.0.0.1:${p.port}` : "caído"}`);
      console.log(`  túnel:    ${tpid && url ? `${url}/mcp (pid ${tpid}${expired ? ", CADUCADO en Cloudflare: usa 'isymcp duet on' para renovar" : ""})` : "caído"}`);
      process.stdout.write("  ");
      approve(p, ["yolo", "status"]);
      process.stdout.write("  ");
      approve(p, ["grant", "status"]);
      return;
    }
    if (sub === "stop") {
      approve(p, ["yolo", "off"]);
      approve(p, ["grant", "off"]);
      stopPid(p.tunnelPid, "cloudflared", "túnel");
      stopPid(p.serverPid, "server.py", "servidor");
      return;
    }
    throw new Error(`uso: subcomando desconocido '${sub}'\n${USAGE}`);
  },
};
