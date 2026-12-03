// Integración real: dos TUIs desechables A/B en un socket tmux PROPIO del test (nunca el de las
// consolas vivas), registradas en un home temporal. Recorre la ruta viva del gateway
// (isymcp(action='tui.message')) con el gate agent_spawn real.
import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Hermético frente al modo admin del HOST: con la marca root /var/lib/isymcp-admin/uid-<uid>
// encendida, checkGate abre todo (source "admin") y el test de permisos fallaba en esta máquina.
// Se conservan todos los exports reales (los mocks de bun son de proceso; ver admin-gateway.test.ts).
let admin = false;
const realAdminState = { ...(await import("../src/admin/state")) };
mock.module("../src/admin/state", () => ({ ...realAdminState, adminEnabled: () => admin }));
const { openMonitorDatabase } = await import("../src/remote-monitor");
const { createConsole, setLaunchInfo } = await import("../src/console-registry");
const { dispatchIsyMcpAction } = await import("../src/mcp/gateway");

const HAS_TMUX = Boolean(Bun.which("tmux"));
const SOCK = `isymcp-test-msg-${process.pid}`;
const FAKE = join(import.meta.dir, "fixtures", "fake-claude-tui.ts");
let home: string;
const saved: Record<string, string | undefined> = {};
const ids: Record<string, string> = {};
const logs: Record<string, string> = {};

const tmux = (...a: string[]) => {
  const r = Bun.spawnSync(["tmux", "-L", SOCK, ...a], { stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString() };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const capture = (name: string) => tmux("capture-pane", "-p", "-t", `=${name}:`).out;
const logLines = (name: string) => (existsSync(logs[name]) ? readFileSync(logs[name], "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function launch(name: string, mode = "normal") {
  const db = openMonitorDatabase(join(home, "m.sqlite"));
  try {
    const now = Date.now();
    db.query(
      `INSERT INTO tasks (task_id, operation_id, idempotency_key, goal_id, conversation_ref, lease_id, workspace_id, kind, description,
        requested_actions_json, idempotent, state, reason, attempt_count, created_at, updated_at)
       VALUES (?, ?, ?, 'g', 'console:x', 'l', 'ws', 'interactive_agent', 'd', '[]', 1, 'RUNNING', 'spawned', 1, ?, ?)`,
    ).run(`t-${name}`, `op-${name}`, `i-${name}`, now, now);
    const c = createConsole(db, { taskId: `t-${name}`, operationId: `op-${name}`, title: name, cwd: home, workspaceId: "ws", agent: "claude" });
    logs[name] = join(home, `${name}.jsonl`);
    const session = `claude-${c.console_id.slice(4)}`;
    const r = tmux("new-session", "-d", "-s", session, "-x", "120", "-y", "40", "-e", `FAKE_LOG=${logs[name]}`, "-e", `FAKE_MODE=${mode}`,
      "-e", `FAKE_NAME=${name}`, "-e", "FAKE_TTL_MS=90000", process.execPath, FAKE);
    expect(r.code).toBe(0);
    const panePid = Number(tmux("display-message", "-p", "-t", `=${session}:`, "#{pane_pid}").out.trim());
    setLaunchInfo(db, c.console_id, { terminal: "tmux", tmuxSession: session, tmuxSocket: SOCK });
    db.query("UPDATE console_sessions SET agent_pid = ? WHERE console_id = ?").run(panePid, c.console_id);
    ids[name] = c.console_id;
    return session;
  } finally {
    db.close();
  }
}

const session = (name: string) => `claude-${ids[name].slice(4)}`;
const message = (console_id: string, text: string, extra: Record<string, unknown> = {}) =>
  dispatchIsyMcpAction("tui.message", { console_id, text, ...extra });

describe.skipIf(!HAS_TMUX)("tui.message over real tmux (disposable TUIs A/B)", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "console-msg-tmux-"));
    for (const k of ["CODEX_WEB_HTTP_HOME", "CODEX_WEB_HTTP_MONITOR_DB", "ISYMCP_ALLOW_AGENT_SPAWN", "ISYMCP_CONSOLE_TMUX_SOCKET"]) saved[k] = process.env[k];
    process.env.CODEX_WEB_HTTP_HOME = home;
    process.env.CODEX_WEB_HTTP_MONITOR_DB = join(home, "m.sqlite");
    process.env.ISYMCP_ALLOW_AGENT_SPAWN = "1";
    launch("A");
    launch("B");
    launch("D", "dialog");
    await sleep(800); // arranque de bun + primer render
  });
  afterAll(() => {
    tmux("kill-server");
    rmSync(join(`/tmp/tmux-${process.getuid?.() ?? 1000}`, SOCK), { force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("a multiline message reaches ONLY B; A's screen, log and sessions are untouched", async () => {
    const beforeA = capture(session("A"));
    const sessionsBefore = tmux("list-sessions", "-F", "#{session_name} #{session_attached} #{session_windows}").out;
    const text = "Hola B: canario-7f3a\nsegunda línea\n\tcon tab";
    const res = await message(ids.B, text, { message_id: "ab-test-0001" });
    expect(res.error).toBeUndefined();
    expect(res.ok).toBe(true);
    const receipt = res.result as any;
    expect(receipt.state).toBe("SUBMITTED");
    expect(receipt.timeline.map((x: any) => x.state)).toEqual(["PREPARED", "DELIVERED_TO_EDITOR", "SUBMITTED"]);
    expect(receipt.acknowledged).toBe(false);
    expect(JSON.stringify(receipt)).not.toContain("canario-7f3a");
    const b = logLines("B");
    expect(b.length).toBe(1);
    expect(b[0].text).toBe(text); // literal y UN solo mensaje (bracketed paste)
    expect(logLines("A")).toEqual([]);
    expect(capture(session("A"))).toBe(beforeA);
    expect(tmux("list-sessions", "-F", "#{session_name} #{session_attached} #{session_windows}").out).toBe(sessionsBefore);
    console.log(`[tui.message A/B] receipt=${JSON.stringify({ ...receipt, timeline: receipt.timeline.map((x: any) => x.state) })}`);
  }, 20_000);

  it("duplicate message_id returns the receipt without re-injecting", async () => {
    const res = await message(ids.B, "Hola B: canario-7f3a\nsegunda línea\n\tcon tab", { message_id: "ab-test-0001" });
    expect((res.result as any).duplicate).toBe(true);
    expect(logLines("B").length).toBe(1);
  });

  it("refuses a target showing a confirmation dialog", async () => {
    const res = await message(ids.D, "no debería llegar");
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/target_not_ready:confirmation/);
    expect(logLines("D")).toEqual([]);
  });

  it("refuses when the user has half-typed text in the editor (and leaves it intact)", async () => {
    tmux("send-keys", "-t", `=${session("A")}:`, "-l", "borrador de Danny");
    await sleep(300);
    const res = await message(ids.A, "mensaje");
    expect(res.error).toMatch(/target_not_ready:editor_not_empty/);
    expect(capture(session("A"))).toContain("borrador de Danny");
    expect(logLines("A")).toEqual([]);
  });

  it("refuses a shell/other process in the foreground of the target terminal", async () => {
    // Un proceso hijo toma el primer plano del TTY de B (como un `!` shell o un editor abierto).
    const name = "F";
    launch(name);
    await sleep(500);
    const s = session(name);
    // Reemplaza el fake por un shell que lanza `sleep` en primer plano: el pane sigue siendo el
    // mismo PID (bash) pero tpgid ≠ pgrp del agente registrado.
    tmux("respawn-pane", "-k", "-t", `=${s}:`, "bash", "--norc", "-i");
    await sleep(300);
    const panePid = Number(tmux("display-message", "-p", "-t", `=${s}:`, "#{pane_pid}").out.trim());
    const db = openMonitorDatabase(join(home, "m.sqlite"));
    db.query("UPDATE console_sessions SET agent_pid = ? WHERE console_id = ?").run(panePid, ids[name]);
    db.close();
    tmux("send-keys", "-t", `=${s}:`, "sleep 30", "Enter");
    await sleep(400);
    const res = await message(ids[name], "no debería llegar");
    expect(res.ok).toBe(false);
    // starttime del bash nuevo cae dentro de la ventana; lo que falla es el primer plano.
    expect(res.error).toMatch(/target_foreground_mismatch/);
  }, 15_000);

  it("refuses a closed target and a target whose pane was reused", async () => {
    tmux("kill-session", "-t", `=${session("D")}`);
    const closed = await message(ids.D, "hola");
    expect(closed.error).toMatch(/target_closed/);
    // A: el pane se reinicia con otro proceso (mismo nombre de sesión, otro PID)
    tmux("respawn-pane", "-k", "-t", `=${session("A")}:`, process.execPath, FAKE);
    await sleep(500);
    const reused = await message(ids.A, "hola");
    expect(reused.error).toMatch(/target_reused/);
  }, 15_000);

  it("without operator permission nothing is sent", async () => {
    delete process.env.ISYMCP_ALLOW_AGENT_SPAWN;
    try {
      const before = logLines("B").length;
      const res = await message(ids.B, "sin permiso");
      expect(res.ok).toBe(false);
      expect(String(res.error)).toMatch(/DENIED|agent_spawn|permiso/i);
      expect(logLines("B").length).toBe(before);
    } finally {
      process.env.ISYMCP_ALLOW_AGENT_SPAWN = "1";
    }
  });

  it("admin mode opens the gate on purpose (source admin)", async () => {
    delete process.env.ISYMCP_ALLOW_AGENT_SPAWN;
    admin = true;
    try {
      const before = logLines("B").length;
      const res = await message(ids.B, "con admin");
      expect(res.ok).toBe(true);
      await sleep(400);
      expect(logLines("B").length).toBeGreaterThan(before);
    } finally {
      admin = false;
      process.env.ISYMCP_ALLOW_AGENT_SPAWN = "1";
    }
  }, 15_000);

  it("read-only discovery works without the send permission", async () => {
    delete process.env.ISYMCP_ALLOW_AGENT_SPAWN;
    try {
      const res = await dispatchIsyMcpAction("tui.consoles", {});
      expect(res.ok).toBe(true);
      expect((res.result as any[]).some((c) => c.console_id === ids.B)).toBe(true);
      const st = await dispatchIsyMcpAction("tui.message_status", { message_id: "ab-test-0001" });
      expect((st.result as any).state).toBe("SUBMITTED");
    } finally {
      process.env.ISYMCP_ALLOW_AGENT_SPAWN = "1";
    }
  });
});
