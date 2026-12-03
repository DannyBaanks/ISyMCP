// src/cli/commands/allow.ts — `isymcp allow [status|log] | allow shell|agents on|off | allow once shell|agents`
// `isymcp allow mission --session <fp> --cwd <dir> [--ops r,e,t] [--for 2h] [--uses N] [--name "..."]`
// `isymcp allow mission revoke [<id>]`
// `isymcp allow mission list`
// y `isymcp taint [status|clear [--scope <s>]]` (permisos del operador y contaminación por contenido externo).
import type { CliModule } from "../module";
import { flag } from "../args";

export const allowModule: CliModule = {
  names: ["allow"],
  async run(sub, rest) {
    // Permisos del operador (src/permissions.ts). Se leen en cada llamada: no hace falta reiniciar nada.
    const P = await import("../../permissions");
    const T = await import("../../taint");
    const alias: Record<string, "host_shell" | "agent_spawn"> = { shell: "host_shell", host_shell: "host_shell", agents: "agent_spawn", agent_spawn: "agent_spawn", consoles: "agent_spawn" };
    const left = (iso: string) => {
      const total = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60_000));
      const h = Math.floor(total / 60), m = total % 60;
      return h > 0 ? `${h} h ${m} min` : `${m} min`;
    };
    const show = () => {
      for (const cap of P.CAPABILITIES) {
        const src = P.permissionSource(cap);
        const fg = P.fileGrant(cap);
        const label = cap === "host_shell" ? "shell  " : "agents ";
        const what = cap === "host_shell" ? "shell_exec en el host (sin sandbox)" : "abrir consolas de agentes y pegarles tareas";
        const by = src === "env" ? `por ${P.capabilityEnvVar(cap)}` : src === "file" ? (fg.until ? `caduca en ${left(fg.until)} (${new Date(fg.until).toLocaleTimeString()})` : "sin caducidad (--forever)") : src ? "por OperatorGrant" : fg.expired ? "caducó" : "";
        const once = P.pendingOnceGrants(cap).reduce((n, g) => n + g.uses, 0);
        const missions = P.listMissionGrants().filter((m) => m.cap === cap);
        const missionStr = missions.length > 0 ? ` · ${missions.length} misión(es) activa(s)` : "";
        console.log(`  ${src ? "● ENCENDIDO" : "○ apagado  "} ${label} ${what}${by ? ` · ${by}` : ""}${once ? ` · ${once} uso(s) de un solo uso pendiente(s)` : ""}${missionStr}`);
      }
      showTaint(T, P.CAPABILITIES.some((c) => { const s = P.permissionSource(c); return s === "env" || s === "file"; }));
    };
    if (sub === "--help" || sub === "-h" || sub === "help") {
      console.log("uso: isymcp allow [status|log] | isymcp allow shell|agents on [--for 2h|--forever] | isymcp allow shell|agents off | isymcp allow once shell|agents [--for 10m] [--uses N]\n     isymcp allow mission --session <fp|*> --cwd <dir> [--name <n>] [--ops read,edit,test] [--for 12h] [--uses N]\n     isymcp allow mission list | isymcp allow mission revoke [<id>]\n     isymcp allow pending [--all] [--json] | isymcp allow confirm <oc-id> | isymcp allow deny <oc-id>");
      return;
    }
    if (!sub || sub === "status") {
      show();
    } else if (sub === "pending" || sub === "confirm" || sub === "deny") {
      // Canal del operador para las confirmaciones del Control Center: el panel
      // solo crea solicitudes; aprobar exige esta terminal interactiva.
      const C = await import("../../control-center/operator-confirm");
      const { openBridgeMonitorStack } = await import("../../remote-monitor");
      const stack = openBridgeMonitorStack();
      try {
        if (sub === "pending") {
          const rows = C.listOperatorConfirmations(stack, { all: rest.includes("--all") });
          if (rest.includes("--json")) { console.log(JSON.stringify(rows, null, 2)); return; }
          if (rows.length === 0) { console.log("  (sin confirmaciones pendientes)"); return; }
          for (const r of rows) {
            console.log(`  ${r.confirmation_id}  ${r.state.padEnd(9)} ${r.kind}:${r.action}  caduca ${new Date(r.expires_at).toLocaleTimeString()}  sha256=${r.payload_sha256.slice(0, 12)}`);
            console.log(`      ${r.payload_preview.slice(0, 160)}`);
          }
          return;
        }
        const id = rest[0] ?? "";
        const row = C.getOperatorConfirmation(stack, id);
        if (!row) { console.error(`✗ no existe la confirmación '${id}'`); process.exit(2); }
        if (sub === "deny") {
          C.decideOperatorConfirmation(stack, id, "deny", "cli");
          P.appendAudit({ action: `operator_confirm:${row.action}`, decision: "operator", source: "cli", id, result: "denied" });
          console.log(`  ✗ ${id} denegada`);
          return;
        }
        // Aprobar: solo desde una terminal interactiva. Un agente sin TTY no puede.
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          console.error("✗ aprobar exige una terminal interactiva del operador (stdin y stdout TTY). Nada aprobado.");
          process.exit(3);
        }
        console.log(`  Solicitud ${row.confirmation_id} (${row.kind}:${row.action})`);
        console.log(`  Aviso:    ${row.warning}`);
        console.log(`  Payload:  ${row.payload_preview}`);
        console.log(`  sha256:   ${row.payload_sha256}`);
        console.log(`  Caduca:   ${new Date(row.expires_at).toLocaleString()}`);
        const readline = await import("node:readline/promises");
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = (await rl.question("  Escribe 'aprobar' para autorizar ESTA acción una sola vez: ")).trim().toLowerCase();
        rl.close();
        if (answer !== "aprobar") { console.log("  (no aprobada)"); return; }
        C.decideOperatorConfirmation(stack, id, "approve", "cli-tty");
        P.appendAudit({ action: `operator_confirm:${row.action}`, decision: "operator", source: "cli-tty", id, result: "approved" });
        console.log(`  ✓ ${id} aprobada (un solo uso, solo este payload). Reenvía la acción desde el panel.`);
      } catch (err) {
        console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      } finally {
        stack.db.close();
      }
    } else if (sub === "log") {
      const n = Number(flag("--last", rest) ?? "20");
      const rows = P.readAudit(Number.isFinite(n) ? n : 20);
      if (rest.includes("--json")) console.log(JSON.stringify(rows, null, 2));
      else if (rows.length === 0) console.log(`  (bitácora vacía: ${P.auditLogPath()})`);
      else for (const r of rows) {
        const extra = ["agent", "console_id", "task_id", "command", "mission_id"].filter((k) => r[k] !== undefined).map((k) => `${k}=${String(r[k])}`).join(" ");
        const mark = r.decision === "allow" ? "✓" : r.decision === "deny" ? "✗" : "•";
        const cap = r.cap === "host_shell" ? "shell " : r.cap === "agent_spawn" ? "agents" : "      ";
        console.log(`  ${String(r.ts).slice(0, 19).replace("T", " ")}  ${mark} ${cap} ${String(r.action).padEnd(24)} ${r.source ?? (r.reason ?? "-")}${r.ttl ? ` ${r.ttl}` : ""}  ${extra}`.slice(0, 220));
      }
    } else if (sub === "mission") {
      const msub = rest[0];
      const mrest = rest.slice(1);
      if (msub === "list") {
        const grants = P.listMissionGrants();
        if (grants.length === 0) { console.log("  (sin misiones activas)"); return; }
        for (const m of grants) {
          const usesStr = m.uses_remaining !== undefined ? ` · ${m.uses_remaining} usos restantes` : "";
          console.log(`  ${m.id}  ${m.name.padEnd(24)} owner=${m.owner_fp.slice(0, 12)} ws=${m.workspace}  hasta=${new Date(m.until).toLocaleTimeString()}${usesStr}`);
        }
        return;
      }
      if (msub === "revoke") {
        const idPrefix = mrest[0];
        const removed = P.revokeMissionGrant(idPrefix ?? "");
        P.appendAudit({ action: "mission revoke", decision: "operator", source: "cli", id: idPrefix });
        console.log(removed > 0 ? `  ✓ ${removed} misión(es) revocada(s)` : "  (ninguna misión coincide)");
        return;
      }
      // create
      const ownerFp = flag("--session", [msub ?? "", ...mrest]) ?? "*";
      const cwd = flag("--cwd", [msub ?? "", ...mrest]);
      if (!cwd) { console.error("✗ --cwd requerido para crear una misión"); process.exit(2); }
      const name = flag("--name", [msub ?? "", ...mrest]) ?? "local-mission";
      const opsRaw = flag("--ops", [msub ?? "", ...mrest]);
      const ops = opsRaw ? opsRaw.split(/[,\s]+/).filter(Boolean) : undefined;
      const forRaw = flag("--for", [msub ?? "", ...mrest]);
      const ms = forRaw !== undefined ? P.parseDuration(forRaw) : undefined;
      if (forRaw !== undefined && ms === null) { console.error(`✗ --for no se entiende: '${forRaw}'`); process.exit(2); }
      const usesRaw = flag("--uses", [msub ?? "", ...mrest]);
      const uses = usesRaw !== undefined ? Number(usesRaw) : undefined;
      const grant = P.createMissionGrant({ name, ownerFp, workspace: cwd, ops, ttlMs: ms, uses });
      P.appendAudit({ action: "mission create", decision: "operator", source: "cli", mission_id: grant.id, mission_name: grant.name, workspace: grant.workspace, owner_fp: grant.owner_fp });
      console.log(`  ✓ misión ${grant.id} "${grant.name}" — workspace=${grant.workspace} · caduca ${new Date(grant.until).toLocaleTimeString()}${uses !== undefined ? ` · ${uses} usos` : ""}`);
      return;
    } else {
      const cap = alias[sub];
      const state = rest[0];
      const usage = (msg: string): never => {
        console.error(`✗ ${msg}`);
        process.exit(2);
      };
      if (sub === "once") {
        // isymcp allow once shell|agents [--for 10m] [--uses N]
        const onceCap = alias[state ?? ""];
        if (!onceCap) usage("uso: isymcp allow once shell|agents [--for 10m (máx 1h)] [--uses N (máx 10)]");
        const forRaw = flag("--for", rest);
        const ms = forRaw !== undefined ? P.parseDuration(forRaw) : P.ONCE_DEFAULT_TTL_MS;
        if (ms === null) usage(`--for no se entiende: '${forRaw}' (usa 5m, 30m, 1h)`);
        if (ms! > P.ONCE_MAX_TTL_MS) usage("--for máximo 1h para un permiso de un solo uso");
        const usesRaw = flag("--uses", rest);
        const uses = usesRaw === undefined ? 1 : Number(usesRaw);
        if (!Number.isInteger(uses) || uses < 1 || uses > P.ONCE_MAX_USES) usage(`--uses debe ser un entero de 1 a ${P.ONCE_MAX_USES}`);
        const g = P.grantOnce(onceCap!, process.env, { ttlMs: ms!, uses });
        P.appendAudit({ cap: onceCap, action: "allow once", decision: "operator", source: "cli", uses, ttl: `${Math.round(ms! / 60_000)}m` });
        console.log(`  ✓ ${uses} uso(s) de ${onceCap === "host_shell" ? "shell" : "agents"}; si no se usa, caduca a las ${new Date(g.until).toLocaleTimeString()}`);
        return;
      }
      if (!cap || (state !== "on" && state !== "off")) {
        usage("uso: isymcp allow [status|log] | isymcp allow shell|agents on [--for 2h|--forever] | isymcp allow shell|agents off | isymcp allow once shell|agents [--for 10m] [--uses N]");
      }
      let ttl: number | null | undefined;
      if (state === "on") {
        const forRaw = flag("--for", rest);
        if (rest.includes("--forever")) ttl = null;
        else if (forRaw !== undefined) {
          const ms = P.parseDuration(forRaw);
          if (ms === null) usage(`--for no se entiende: '${forRaw}' (usa 30m, 2h, 1d)`);
          if (ms! > P.MAX_TTL_MS) usage("--for máximo 24h; para dejarlo sin caducidad usa --forever a propósito");
          ttl = ms;
        }
      }
      P.setPermission(cap, state === "on", process.env, ttl);
      P.appendAudit({ cap, action: `allow ${state}`, decision: "operator", source: "cli", ...(ttl !== undefined ? { ttl: ttl === null ? "forever" : `${Math.round(ttl / 60_000)}m` } : {}) });
      show();
      if (state === "off" && process.env[P.capabilityEnvVar(cap)] === "1") {
        console.log(`  ojo: ${P.capabilityEnvVar(cap)}=1 en el entorno lo sigue encendiendo`);
      }
    }
  },
};

type TaintModule = typeof import("../../taint");

/** Línea de estado de la contaminación; `broad` = hay un permiso general que ahora no basta. */
function showTaint(T: TaintModule, broad: boolean): void {
  const all = T.listActiveTaints();
  if (all.length === 0) {
    console.log("  ○ limpio     el modelo no ha leído contenido externo por ISyMCP (en las últimas 2 h)");
    return;
  }
  for (const { scope, state } of all) {
    const until = new Date(state.until).toLocaleTimeString();
    const gate = T.taintGateEnabled() ? " · gate ENCENDIDO" : " · solo registro (ISYMCP_TAINT_GATE=1 lo enciende)";
    const label = scope === "global" ? T.describeTaint(state) : `[${scope}] ${T.describeTaint(state)}`;
    console.log(`  ⚠ contaminado ${label} · hasta las ${until}${gate}`);
  }
  if (broad && T.taintGateEnabled()) console.log("               el permiso general no basta: cada uso pide `isymcp allow once shell|agents`");
}

export const taintModule: CliModule = {
  names: ["taint"],
  async run(sub, rest) {
    const T = await import("../../taint");
    const P = await import("../../permissions");
    if (sub === "--help" || sub === "-h" || sub === "help") {
      console.log("uso: isymcp taint [status [--json]|clear]");
      return;
    }
    if (!sub || sub === "status") {
      const t = T.activeTaint();
      if (rest.includes("--json")) { console.log(JSON.stringify(t, null, 2)); return; }
      showTaint(T, false);
      if (t) for (const s of t.sources) console.log(`      ${s.at.slice(0, 19).replace("T", " ")}  ${s.tool}${s.detail ? `  ${s.detail}` : ""}`);
    } else if (sub === "clear") {
      const had = T.clearTaint();
      P.appendAudit({ action: "taint clear", decision: "operator", source: "cli" });
      console.log(had ? "  ✓ contaminación limpiada; la próxima lectura externa la vuelve a marcar" : "  (no había contaminación)");
    } else {
      console.error("✗ uso: isymcp taint [status [--json]|clear]");
      process.exit(2);
    }
  },
};
