// src/cli/commands/memory.ts — `isymcp memory [status|on|off|readonly|allow <perm>|revoke <perm>|log|spaces]`
// Control revocable en vivo y auditoría de ISyMem × ISyMCP desde la terminal del operador.
import type { CliModule } from "../module";
import { flag } from "../args";
import {
  appendMemoryAudit,
  memoryAuditLogPath,
  policyPath,
  readMemoryAudit,
  readMemoryPolicy,
  writeMemoryPolicy,
  type MemoryPolicy,
} from "../../memory/policy";
import {
  listKnownAgentSpaces,
  resolveAgentsBaseDir,
  resolveIsymemBin,
  resolveSharedBankEnv,
} from "../../memory/service";

const PERM_MAP: Record<string, keyof Pick<MemoryPolicy, "read_shared" | "read_agent" | "write_agent" | "write_shared" | "forget_shared">> = {
  "read-shared": "read_shared",
  read_shared: "read_shared",
  "read-agent": "read_agent",
  read_agent: "read_agent",
  "write-agent": "write_agent",
  write_agent: "write_agent",
  "write-shared": "write_shared",
  write_shared: "write_shared",
  "forget-shared": "forget_shared",
  forget_shared: "forget_shared",
};

const USAGE = [
  "uso: isymcp memory [status|on|off|readonly|spaces|log [--last N] [--json]]",
  "     isymcp memory allow|revoke <read-shared|read-agent|write-agent|write-shared|forget-shared>",
].join("\n");

function printStatus(): void {
  const p = readMemoryPolicy();
  const shared = resolveSharedBankEnv(process.env, p);
  const agentsBase = resolveAgentsBaseDir(process.env, p);
  const spaces = listKnownAgentSpaces(process.env, p);
  let bin = "(no encontrado)";
  try {
    bin = resolveIsymemBin(process.env);
  } catch {
    /* mostrar no encontrado */
  }
  const dot = (on: boolean) => (on ? "● ON " : "○ off");
  console.log(`ISyMem × ISyMCP (${policyPath()})`);
  console.log(`  estado       : ${p.enabled ? "● ENCENDIDO" : "○ APAGADO"} (default_agent=${p.default_agent})`);
  console.log(`  permisos     : read_shared ${dot(p.read_shared)} · read_agent ${dot(p.read_agent)} · write_agent ${dot(p.write_agent)} · write_shared ${dot(p.write_shared)} · forget_shared ${dot(p.forget_shared)}`);
  console.log(`  isymem bin   : ${bin}`);
  console.log(`  banco shared : ${shared.label}`);
  console.log(`  dir agentes  : ${agentsBase}`);
  if (spaces.length === 0) {
    console.log("  espacios     : (ningún espacio personal inicializado aún)");
  } else {
    console.log(`  espacios     : ${spaces.map((s) => `${s.agent} (${s.notes} notas)`).join(", ")}`);
  }
  console.log(`  auditoría    : ${memoryAuditLogPath()}`);
}

export const memoryModule: CliModule = {
  names: ["memory", "mem"],
  async run(sub, rest) {
    if (sub === "--help" || sub === "-h" || sub === "help") {
      console.log(USAGE);
      return;
    }
    if (!sub || sub === "status") {
      if (rest.includes("--json")) {
        const p = readMemoryPolicy();
        console.log(
          JSON.stringify(
            {
              policy: p,
              policy_path: policyPath(),
              audit_path: memoryAuditLogPath(),
              shared_bank: resolveSharedBankEnv(process.env, p).label,
              agents_dir: resolveAgentsBaseDir(process.env, p),
              agent_spaces: listKnownAgentSpaces(process.env, p),
            },
            null,
            2,
          ),
        );
        return;
      }
      printStatus();
      return;
    }
    if (sub === "on") {
      writeMemoryPolicy({ enabled: true });
      appendMemoryAudit({ tool: "cli", op: "write", decision: "operator", reason: "memory_on" });
      console.log("  ✓ ISyMem × ISyMCP ENCENDIDO (efecto inmediato sin reiniciar el túnel)");
      printStatus();
      return;
    }
    if (sub === "off") {
      writeMemoryPolicy({ enabled: false });
      appendMemoryAudit({ tool: "cli", op: "write", decision: "operator", reason: "memory_off" });
      console.log("  ✓ ISyMem × ISyMCP APAGADO (todas las tools memory_* quedan bloqueadas al instante)");
      return;
    }
    if (sub === "readonly") {
      writeMemoryPolicy({ enabled: true, write_agent: false, write_shared: false, forget_shared: false });
      appendMemoryAudit({ tool: "cli", op: "write", decision: "operator", reason: "memory_readonly" });
      console.log("  ✓ ISyMem × ISyMCP en modo SOLO LECTURA (write_agent/write_shared/forget_shared apagados)");
      return;
    }
    if (sub === "allow" || sub === "revoke") {
      const target = rest[0]?.trim().toLowerCase() ?? "";
      const key = PERM_MAP[target];
      if (!key) {
        throw new Error(`permiso desconocido '${target}'.\n${USAGE}`);
      }
      const nextVal = sub === "allow";
      writeMemoryPolicy({ [key]: nextVal });
      appendMemoryAudit({ tool: "cli", op: "write", decision: "operator", reason: `${sub}:${key}` });
      console.log(`  ✓ ${key} = ${nextVal ? "ON" : "off"} (efecto inmediato)`);
      return;
    }
    if (sub === "spaces") {
      const p = readMemoryPolicy();
      const spaces = listKnownAgentSpaces(process.env, p);
      if (rest.includes("--json")) {
        console.log(JSON.stringify({ shared: resolveSharedBankEnv(process.env, p).label, agent_spaces: spaces }, null, 2));
        return;
      }
      console.log(`  shared : ${resolveSharedBankEnv(process.env, p).label}`);
      if (spaces.length === 0) console.log("  agents : (ninguno inicializado aún)");
      else for (const s of spaces) console.log(`  agent:${s.agent.padEnd(14)} ${s.notes} notas`);
      return;
    }
    if (sub === "log") {
      const n = Number(flag("--last", rest) ?? "30");
      const rows = readMemoryAudit(Number.isFinite(n) ? n : 30);
      if (rest.includes("--json")) {
        console.log(JSON.stringify(rows, null, 2));
        return;
      }
      if (rows.length === 0) {
        console.log(`  (auditoría de memoria vacía: ${memoryAuditLogPath()})`);
        return;
      }
      for (const r of rows) {
        const ts = String(r.ts).slice(0, 19).replace("T", " ");
        const mark = r.decision === "allow" ? "✓" : r.decision === "deny" ? "✗" : "•";
        const extra = [
          r.agent ? `agent=${r.agent}` : "",
          r.space ? `space=${r.space}` : "",
          r.project ? `project=${r.project}` : "",
          r.slug ? `slug=${r.slug}` : "",
          r.anchor_id ? `anchor=#${r.anchor_id}` : "",
          r.query ? `q="${r.query}"` : "",
          r.hits !== undefined ? `hits=${r.hits}` : "",
          r.evidence ? `ev=${r.evidence}` : "",
          r.reason ? `reason=${r.reason}` : "",
        ]
          .filter(Boolean)
          .join(" ");
        console.log(`  ${ts}  ${mark} ${String(r.op ?? "").padEnd(7)} ${String(r.tool ?? "").padEnd(16)} ${extra}`.slice(0, 220));
      }
      return;
    }
    throw new Error(`subcomando desconocido '${sub}'.\n${USAGE}`);
  },
};
