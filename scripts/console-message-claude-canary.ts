// scripts/console-message-claude-canary.ts — Prueba real de tui.message contra una Claude Code DESECHABLE.
//
//   bun run scripts/console-message-claude-canary.ts [--cwd <dir confiable>] [--model claude-haiku-5-5]
//
// - Socket tmux PROPIO (isymcp-canary-<pid>), nunca el de las consolas vivas; home ISyMCP temporal.
// - El permiso agent_spawn se concede SOLO a este proceso dentro del home temporal (no toca el real).
// - Espera a que el editor esté vacío. Si Claude muestra un diálogo (trust, login...) NO lo acepta:
//   lo reporta como REFUSED y termina (aceptar prompts de Claude no se automatiza).
// - Envía un canario inocuo multilínea y espera a ver la respuesta en pantalla. Imprime el recibo
//   redactado (sin texto) y si la respuesta apareció. Mata la sesión al terminar.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : d;
};
const cwd = arg("--cwd", process.cwd());
const model = arg("--model", "claude-haiku-5-5");
const SOCK = `isymcp-canary-${process.pid}`;
const home = mkdtempSync(join(tmpdir(), "isymcp-canary-"));
process.env.CODEX_WEB_HTTP_HOME = home;
process.env.CODEX_WEB_HTTP_MONITOR_DB = join(home, "m.sqlite");
process.env.ISYMCP_ALLOW_AGENT_SPAWN = "1";
process.env.ISYMCP_NOTIFY = "0";

const { openMonitorDatabase } = await import("../src/remote-monitor");
const { createConsole, setLaunchInfo } = await import("../src/console-registry");
const { dispatchIsyMcpAction } = await import("../src/mcp/gateway");
const { claudeAdapter } = await import("../src/console-message");

const tmux = (...a: string[]) => {
  const r = Bun.spawnSync(["tmux", "-L", SOCK, ...a], { stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString() };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const claudeBin = Bun.which("claude");
if (!claudeBin) throw new Error("claude no está en PATH");

const db = openMonitorDatabase(join(home, "m.sqlite"));
const now = Date.now();
db.query(
  `INSERT INTO tasks (task_id, operation_id, idempotency_key, goal_id, conversation_ref, lease_id, workspace_id, kind, description,
    requested_actions_json, idempotent, state, reason, attempt_count, created_at, updated_at)
   VALUES ('canary', 'op-canary', 'i-canary', 'g', 'console:x', 'l', 'ws', 'interactive_agent', 'd', '[]', 1, 'RUNNING', 'spawned', 1, ?, ?)`,
).run(now, now);
const c = createConsole(db, { taskId: "canary", operationId: "op-canary", title: "canary", cwd, workspaceId: "ws", agent: "claude" });
const session = `claude-${c.console_id.slice(4)}`;
const report: Record<string, unknown> = { console_id: c.console_id, tmux_socket: SOCK, model, cwd };
try {
  const r = tmux("new-session", "-d", "-s", session, "-x", "140", "-y", "45", "-c", cwd, claudeBin, "--model", model);
  if (r.code !== 0) throw new Error("tmux new-session falló");
  const panePid = Number(tmux("display-message", "-p", "-t", `=${session}:`, "#{pane_pid}").out.trim());
  setLaunchInfo(db, c.console_id, { terminal: "tmux", tmuxSession: session, tmuxSocket: SOCK });
  db.query("UPDATE console_sessions SET agent_pid = ? WHERE console_id = ?").run(panePid, c.console_id);
  db.close();

  // Esperar al editor vacío (sin aceptar nada).
  let state = "unknown";
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    state = claudeAdapter.classify(tmux("capture-pane", "-p", "-e", "-t", `=${session}:`).out).state;
    if (state === "editor_empty" || state === "confirmation") break;
  }
  report.startup_screen_state = state;
  const canary = `CANARIO-${randomBytes(3).toString("hex").toUpperCase()}`;
  const text = `Prueba inocua de ISyMCP (no uses herramientas).\nResponde solo con esta palabra: ${canary}`;
  const res = await dispatchIsyMcpAction("tui.message", { console_id: c.console_id, text, message_id: `canary-${canary.toLowerCase()}` });
  const receipt = res.result as Record<string, any> | null;
  report.send_ok = res.ok;
  report.send_error = res.error ?? null;
  report.receipt = receipt ? { ...receipt, timeline: receipt.timeline?.map((x: any) => x.state) } : null;
  if (res.ok) {
    // La respuesta del agente es evidencia aparte: el recibo NO la demuestra.
    let replied = false;
    for (let i = 0; i < 90 && !replied; i++) {
      await sleep(1000);
      const screen = tmux("capture-pane", "-p", "-t", `=${session}:`, "-S", "-60").out;
      const occurrences = screen.split(canary).length - 1;
      replied = occurrences >= 2; // una en el mensaje, otra en la respuesta
    }
    report.agent_replied_with_canary = replied;
  }
} finally {
  tmux("kill-server");
  rmSync(join(`/tmp/tmux-${process.getuid?.() ?? 1000}`, SOCK), { force: true });
  try { db.close(); } catch { /* ya cerrada */ }
  rmSync(home, { recursive: true, force: true });
}
console.log(JSON.stringify(report, null, 2));
