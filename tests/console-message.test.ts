import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMonitorDatabase } from "../src/remote-monitor";
import { createConsole, setLaunchInfo } from "../src/console-registry";
import {
  claudeAdapter, getMessageReceipt, sendConsoleMessage, validateMessageText, type TargetOps,
} from "../src/console-message";

const SECRET = "s".repeat(32);
let home: string;
let env: Record<string, string | undefined>;
let db: ReturnType<typeof openMonitorDatabase>;

// Pantallas reales de Claude Code (capture-pane), recortadas.
const RULE = "─".repeat(60);
const screen = (editor: string, footer = "  ⏵⏵ auto mode on (shift+tab to cycle)") =>
  ["✻ Sautéed for 9m 41s", "", RULE, editor, RULE, "", footer].join("\n");
const EMPTY = screen("❯ ");
const TYPED = screen("❯ arregla lo del OperatorGrant de ISyMCP");
const BUSY_EMPTY = screen("❯ ", "  ⏵⏵ auto mode on · esc to interrupt");
const SHELL = screen("! ls");
const PERMISSION = [
  "● Bash(rm -rf build)", RULE, " Bash command", "   rm -rf build", "", " Do you want to proceed?",
  " ❯ 1. Yes", "   2. Yes, and don't ask again", "   3. No, and tell Claude what to do differently (esc)",
].join("\n");
const TRUST = ["Do you trust the files in this folder?", "", "❯ 1. Yes, proceed", "  2. No, exit", "", "Enter to confirm · Esc to exit"].join("\n");

function seedConsole(agent = "claude") {
  const now = Date.now();
  db.query(
    `INSERT INTO tasks (task_id, operation_id, idempotency_key, goal_id, conversation_ref, lease_id, workspace_id, kind, description,
      requested_actions_json, idempotent, state, reason, attempt_count, created_at, updated_at)
     VALUES ('t1', 'op-t1', 'i1', 'g', 'console:x', 'l', 'ws', 'interactive_agent', 'd', '[]', 1, 'RUNNING', 'spawned', 1, ?, ?)`,
  ).run(now, now);
  const c = createConsole(db, { taskId: "t1", operationId: "op-t1", title: "B", cwd: "/tmp", workspaceId: "ws", agent }, env);
  setLaunchInfo(db, c.console_id, { terminal: "tmux", tmuxSession: `claude-${c.console_id.slice(4)}`, tmuxSocket: "test-sock" });
  // PID vivo (el del test) para que el registro lo vea alive.
  db.query("UPDATE console_sessions SET agent_pid = ? WHERE console_id = ?").run(process.pid, c.console_id);
  return c.console_id;
}

interface FakeState {
  screens: string[]; // se consumen en cada capture; el último se repite
  pastes: string[];
  enters: number;
  panePid: number;
  dead: boolean;
  panes: number;
  pgrp: number;
  tpgid: number;
  startOffsetMs: number; // arranque del proceso relativo a created_at
  pasteOk: boolean;
}

function fakeOps(st: FakeState, createdAt: () => number): TargetOps {
  return {
    paneInfo: () => (st.panes === 0 ? null : { panePid: st.panePid, dead: st.dead, panes: st.panes }),
    capture: () => (st.screens.length > 1 ? st.screens.shift()! : st.screens[0]),
    paste: (_s, _n, text) => { st.pastes.push(text); return st.pasteOk; },
    enter: () => { st.enters++; return true; },
    procStat: () => ({ starttime: 1, pgrp: st.pgrp, tpgid: st.tpgid }),
    startMs: () => createdAt() + st.startOffsetMs,
    sleep: async () => {},
  };
}

function baseState(): FakeState {
  return { screens: [EMPTY], pastes: [], enters: 0, panePid: process.pid, dead: false, panes: 1, pgrp: 10, tpgid: 10, startOffsetMs: 500, pasteOk: true };
}

async function send(id: string, st: FakeState, extra: Record<string, unknown> = {}, gateOk = true) {
  const createdAt = () => Number((db.query("SELECT created_at FROM console_sessions WHERE console_id = ?").get(id) as any).created_at);
  let t = Date.now();
  return sendConsoleMessage(db, { console_id: id, text: "hola B\nsegunda línea", ...extra }, {
    ops: fakeOps(st, createdAt),
    hmacSecret: SECRET,
    env,
    now: () => (t += 50),
    gate: () => (gateOk ? { ok: true } : { ok: false, message: "DENIED: agent_spawn" }),
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "console-msg-"));
  env = { ...process.env, CODEX_WEB_HTTP_HOME: home, CODEX_WEB_HTTP_MONITOR_DB: join(home, "m.sqlite") };
  db = openMonitorDatabase(join(home, "m.sqlite"));
});
afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

describe("validateMessageText", () => {
  it("accepts multiline literal text and normalises CRLF", () => {
    const r = validateMessageText("uno\r\ndos\n\tsangría");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toBe("uno\ndos\n\tsangría");
  });
  it("rejects controls that change input mode or inject keys", () => {
    for (const bad of ["a\x1b[201~b", "a\rb", "a\x03", "a\x7f", "a\u009bb", "", "   "]) {
      expect(validateMessageText(bad).ok).toBe(false);
    }
    for (const prefix of ["/compact", "!rm -rf /", "#memo", "?", "  /clear"]) {
      const r = validateMessageText(prefix);
      expect(r.ok).toBe(false);
      if (!r.ok) expect((r as { reason: string }).reason).toMatch(/text_mode_prefix/);
    }
  });
  it("enforces size limits", () => {
    expect(validateMessageText("x".repeat(4001)).ok).toBe(false);
    expect(validateMessageText("x\n".repeat(201)).ok).toBe(false);
    expect(validateMessageText(42).ok).toBe(false);
  });
});

describe("claudeAdapter.classify (real capture shapes)", () => {
  it("distinguishes empty editor, typed text, shell mode, dialogs and unknown", () => {
    expect(claudeAdapter.classify(EMPTY).state).toBe("editor_empty");
    expect(claudeAdapter.classify(BUSY_EMPTY)).toMatchObject({ state: "editor_empty", busy: true });
    expect(claudeAdapter.classify(TYPED).state).toBe("editor_not_empty");
    expect(claudeAdapter.classify(SHELL).state).toBe("shell_mode");
    expect(claudeAdapter.classify(PERMISSION).state).toBe("confirmation");
    expect(claudeAdapter.classify(TRUST).state).toBe("confirmation");
    expect(claudeAdapter.classify("$ bash prompt\n$ ").state).toBe("unknown");
  });
  it("a dim placeholder is not typed text; non-dim text is (capture-pane -e)", () => {
    const placeholder = ["x", RULE, "\x1b[39m❯\u00a0\x1b[2mTry \"fix lint errors\"\x1b[0m", RULE, "\x1b[93m⏵⏵ auto\x1b[0m"].join("\n");
    expect(claudeAdapter.classify(placeholder).state).toBe("editor_empty");
    const typed = ["x", RULE, "\x1b[39m❯\u00a0hola\x1b[7m \x1b[0m", RULE].join("\n");
    expect(claudeAdapter.classify(typed)).toMatchObject({ state: "editor_not_empty", editor: "hola" });
  });
  it("transcript text that looks like a dialog does not block an editor that is visible", () => {
    const s = ["assistant: Do you want to proceed? (y/n) was the old prompt", "", RULE, "❯ ", RULE].join("\n");
    expect(claudeAdapter.classify(s).state).toBe("editor_empty");
  });
});

describe("sendConsoleMessage", () => {
  it("delivers to the exact console and returns an auditable receipt without the text", async () => {
    const id = seedConsole();
    const st = baseState();
    st.screens = [EMPTY, screen("❯ hola B\n  segunda línea"), screen("❯ hola B\n  segunda línea"), EMPTY];
    const r = await send(id, st, { message_id: "test-msg-0001" });
    expect(r.ok).toBe(true);
    expect(st.pastes).toEqual(["hola B\nsegunda línea"]);
    expect(st.enters).toBe(1);
    expect(r.receipt!.state).toBe("SUBMITTED");
    expect(r.receipt!.acknowledged).toBe(false);
    expect(r.receipt!.timeline.map((x) => x.state)).toEqual(["PREPARED", "DELIVERED_TO_EDITOR", "SUBMITTED"]);
    expect(JSON.stringify(getMessageReceipt(db, "test-msg-0001"))).not.toContain("hola B");
  });

  it("duplicate message_id never re-injects; conflicting reuse is denied", async () => {
    const id = seedConsole();
    const st = baseState();
    st.screens = [EMPTY, screen("❯ hola B\n  segunda línea"), screen("❯ hola B"), EMPTY];
    await send(id, st, { message_id: "dup-msg-0001" });
    const again = await send(id, st, { message_id: "dup-msg-0001" });
    expect(again.receipt!.duplicate).toBe(true);
    expect(st.pastes.length).toBe(1);
    const conflict = await send(id, st, { message_id: "dup-msg-0001", text: "otro" });
    expect(conflict.error).toMatch(/message_id_conflict/);
  });

  it("refuses without operator permission and never touches the target", async () => {
    const id = seedConsole();
    const st = baseState();
    const r = await send(id, st, {}, false);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/DENIED/);
    expect(st.pastes.length).toBe(0);
  });

  it("only accepts an exact console_id (no session, pid or task id)", async () => {
    seedConsole();
    const st = baseState();
    for (const bad of ["claude-1234abcd", "1899021", "t1", "con-XYZ", ""]) {
      const r = await send(bad, st);
      expect(r.error).toMatch(/invalid_console_id/);
    }
    expect(st.pastes.length).toBe(0);
  });

  it("refuses unsupported TUIs (no adapter)", async () => {
    const id = seedConsole("opencode");
    const r = await send(id, baseState());
    expect(r.error).toMatch(/tui_unsupported/);
  });

  const refusals: [string, (s: FakeState) => void, RegExp][] = [
    ["closed target", (s) => { s.panes = 0; }, /target_closed/],
    ["dead pane", (s) => { s.dead = true; }, /target_closed/],
    ["pane reused by another process", (s) => { s.panePid = 1; }, /target_reused/],
    ["recycled pid (starttime outside launch window)", (s) => { s.startOffsetMs = 3_600_000; }, /target_reused/],
    ["shell/other process in foreground", (s) => { s.tpgid = 99; }, /target_foreground_mismatch/],
    ["permission dialog", (s) => { s.screens = [PERMISSION]; }, /target_not_ready:confirmation/],
    ["shell mode", (s) => { s.screens = [SHELL]; }, /target_not_ready:shell_mode/],
    ["half-typed user text", (s) => { s.screens = [TYPED]; }, /target_not_ready:editor_not_empty/],
    ["unrecognised screen", (s) => { s.screens = ["$ "]; }, /target_not_ready:unknown/],
  ];
  for (const [name, mutate, re] of refusals) {
    it(`refuses: ${name}`, async () => {
      const id = seedConsole();
      const st = baseState();
      mutate(st);
      const r = await send(id, st);
      expect(r.ok).toBe(false);
      expect(r.receipt!.state).toBe("REFUSED");
      expect(r.receipt!.reason).toMatch(re);
      expect(st.pastes.length).toBe(0);
      expect(st.enters).toBe(0);
    });
  }

  it("partial failure: paste not visible → PASTE_UNCERTAIN, no Enter, no retry", async () => {
    const id = seedConsole();
    const st = baseState();
    st.screens = [EMPTY]; // el texto nunca aparece
    const r = await send(id, st, { message_id: "uncertain-0001" });
    expect(r.receipt!.state).toBe("PASTE_UNCERTAIN");
    expect(st.enters).toBe(0);
    const retry = await send(id, st, { message_id: "uncertain-0001" });
    expect(retry.receipt!.duplicate).toBe(true);
    expect(st.pastes.length).toBe(1);
  });

  it("partial failure: target changes between paste and Enter → SUBMIT_UNCERTAIN, Enter not sent", async () => {
    const id = seedConsole();
    const st = baseState();
    st.screens = [EMPTY, screen("❯ hola B"), PERMISSION];
    const r = await send(id, st);
    expect(r.receipt!.state).toBe("SUBMIT_UNCERTAIN");
    expect(st.enters).toBe(0);
  });

  it("Enter sent but editor not cleared → SUBMIT_UNCERTAIN (never claims SUBMITTED)", async () => {
    const id = seedConsole();
    const st = baseState();
    st.screens = [EMPTY, screen("❯ hola B")];
    const r = await send(id, st);
    expect(st.enters).toBe(1);
    expect(r.receipt!.state).toBe("SUBMIT_UNCERTAIN");
  });

  it("submit=false leaves the text in the editor", async () => {
    const id = seedConsole();
    const st = baseState();
    st.screens = [EMPTY, screen("❯ hola B")];
    const r = await send(id, st, { submit: false });
    expect(r.ok).toBe(true);
    expect(r.receipt!.state).toBe("DELIVERED_TO_EDITOR");
    expect(st.enters).toBe(0);
  });

  it("kill switch disables the capability", async () => {
    const id = seedConsole();
    env.ISYMCP_DISABLE_CONSOLE_MESSAGE = "1";
    const r = await send(id, baseState());
    expect(r.error).toMatch(/console_message_disabled/);
  });
});
