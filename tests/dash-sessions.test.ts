import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ageString, listDashSessions, normalizeRow, normalizeStatus, paneMap, resolveSession, sendToDashSession,
  userTmuxSockets, type DashDeps, type RunResult,
} from "../src/dash-sessions/service";
import { dashSendAction, dashSessionsAction } from "../src/dash-sessions/register";
import { dispatchIsyMcpAction } from "../src/mcp/gateway";

const NOW = 1_800_000_000_000;
const CLAUDE_LIVE = "9b532f6d-3281-4081-ad86-2ff6bfa002b7";
const CLAUDE_SAVED = "c04a522b-31d4-4bf4-b20a-6d676638e2a1";
const AGY_LIVE = "6b56cc76-5b5e-4473-99b7-4598e0c29f4a";
const AGY_EXT = "8996af8e-9ea3-4123-8ff8-db57a0eeb69f";

const claudeJson = {
  sessions: [
    { session_id: CLAUDE_SAVED, state: "SAVED", title: "ISyNMarket", cwd: "/w/a", pid: null, tty: null, ctx_pct: 13.1, age: "18m" },
    { session_id: CLAUDE_LIVE, state: "IDLE", title: "Auditoría", cwd: "/w/b", pid: 111, tty: "pts/13", ctx_pct: 8.3, age: "5s", ram_mb: 440 },
  ],
};
const agyJson = {
  sessions: [
    { session_id: AGY_LIVE, state: "BG-TASK", title: "Pagos", cwd: "/w/c", pid: 222, tty: "pts/3", location: "tab:1", last_modified_ts: NOW / 1000 - 720 },
    { session_id: AGY_EXT, state: "IDLE", title: "Fuera de tmux", cwd: "/w/d", pid: 333, tty: "pts/40", location: "ext:pts/40", last_modified_ts: NOW / 1000 - 30 },
  ],
};

interface Call { argv: string[]; stdin?: string }

function fakeDeps(over: { claude?: RunResult; agy?: RunResult; panes?: string } = {}): DashDeps & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    env: { ISYMCP_CLAUDE_DASH_BIN: "fake-claude-dash", ISYMCP_AGY_DASH_BIN: "fake-agy-dash", PATH: "" },
    now: () => NOW,
    sleep: () => {},
    sockets: () => ["/sock/claude-dash", "/sock/dead"],
    run: (argv, opts = {}) => {
      calls.push({ argv, stdin: opts.stdin });
      if (argv[0] === "fake-claude-dash") return over.claude ?? { code: 0, out: JSON.stringify(claudeJson), err: "" };
      if (argv[0] === "fake-agy-dash") return over.agy ?? { code: 0, out: JSON.stringify(agyJson), err: "" };
      if (argv[0] === "tmux" && argv.includes("list-panes")) {
        if (argv[2] === "/sock/dead") return { code: 1, out: "", err: "no server running" };
        return { code: 0, out: over.panes ?? "%1\t/dev/pts/13\t0\n%7\t/dev/pts/3\t0\n%9\t/dev/pts/99\t1\n", err: "" };
      }
      return { code: 0, out: "", err: "" };
    },
  };
}

describe("dash-sessions: normalización", () => {
  it("mapea los estados de los dos dashboards", () => {
    expect(normalizeStatus("BUSY")).toBe("busy");
    expect(normalizeStatus("RUNNING")).toBe("busy");
    expect(normalizeStatus("BG-TASK")).toBe("background");
    expect(normalizeStatus("IDLE")).toBe("idle");
    expect(normalizeStatus("SAVED")).toBe("saved");
    expect(normalizeStatus("HIBERNATED")).toBe("hibernated");
    expect(normalizeStatus("UNKNOWN")).toBe("unknown");
  });

  it("edad: usa la del dashboard o la calcula desde last_modified_ts", () => {
    expect(ageString(59)).toBe("59s");
    expect(ageString(720)).toBe("12m");
    expect(ageString(7200)).toBe("2h");
    expect(ageString(3 * 86400)).toBe("3d");
    const agy = normalizeRow("agy", agyJson.sessions[0], NOW)!;
    expect(agy.age).toBe("12m");
    expect(agy.updated_at).toBe(new Date(NOW - 720_000).toISOString());
    const cl = normalizeRow("claude", claudeJson.sessions[1], NOW)!;
    expect(cl.age).toBe("5s");
    expect(cl.id).toBe(`claude:${CLAUDE_LIVE}`);
    expect(cl.short_id).toBe("9b532f6d");
  });

  it("una sesión sin pid no conserva tty; una fila sin id se descarta", () => {
    expect(normalizeRow("claude", { session_id: "x".repeat(8), state: "SAVED", tty: "pts/1" }, NOW)!.tty).toBeNull();
    expect(normalizeRow("claude", { state: "IDLE" }, NOW)).toBeNull();
    expect(normalizeRow("agy", { session_id: "abcdef12", state: "IDLE", pid: 5, tty: "?" }, NOW)!.tty).toBeNull();
  });
});

describe("dash-sessions: listado", () => {
  it("junta los dos dashboards, vivas primero y marca deliverable por panel tmux", () => {
    const deps = fakeDeps();
    const r = listDashSessions({}, deps);
    expect(r.sources).toEqual({ claude: { ok: true, count: 2 }, agy: { ok: true, count: 2 } });
    expect(r.sessions.map((s) => s.id)).toEqual([
      `agy:${AGY_LIVE}`, `claude:${CLAUDE_LIVE}`, `agy:${AGY_EXT}`, `claude:${CLAUDE_SAVED}`,
    ]);
    const by = Object.fromEntries(r.sessions.map((s) => [s.session_id, s]));
    expect(by[CLAUDE_LIVE].deliverable).toBe(true);
    expect(by[AGY_LIVE].deliverable).toBe(true);
    expect(by[AGY_EXT].deliverable).toBe(false);
    expect(by[AGY_EXT].why_not_deliverable).toContain("tmux");
    expect(by[CLAUDE_SAVED].deliverable).toBe(false);
    expect(by[CLAUDE_SAVED].label).toBe("Guardado");
    // los dashboards se llaman con --json y el límite
    expect(deps.calls.find((c) => c.argv[0] === "fake-agy-dash")!.argv).toEqual(["fake-agy-dash", "status", "--json", "--limit", "40"]);
  });

  it("include_saved=false deja solo las vivas; dash=agy no llama a claude-dash", () => {
    const deps = fakeDeps();
    const r = listDashSessions({ dash: "agy", include_saved: false }, deps);
    expect(r.sessions.every((s) => s.dash === "agy" && s.pid)).toBe(true);
    expect(deps.calls.some((c) => c.argv[0] === "fake-claude-dash")).toBe(false);
  });

  it("un dashboard roto o sin --json no tumba al otro", () => {
    const r = listDashSessions({}, fakeDeps({ agy: { code: 0, out: "╔══ tabla ══╗", err: "" } }));
    expect(r.sources.agy.ok).toBe(false);
    expect(r.sources.agy.error).toContain("JSON");
    expect(r.sources.claude.ok).toBe(true);
    const both = dashSessionsAction({}, fakeDeps({
      agy: { code: 2, out: "", err: "boom" }, claude: { code: 127, out: "", err: "not found" },
    }));
    expect(both.ok).toBe(false);
  });

  it("paneMap ignora paneles muertos y servidores caídos", () => {
    const m = paneMap(fakeDeps());
    expect(m.get("pts/13")).toEqual({ socket: "/sock/claude-dash", pane_id: "%1" });
    expect(m.has("pts/99")).toBe(false);
  });
});

describe("dash-sessions: resolver id", () => {
  const sessions = listDashSessions({}, fakeDeps()).sessions;
  it("acepta id completo, prefijo con o sin dash", () => {
    expect(resolveSession(`claude:${CLAUDE_LIVE}`, sessions).session!.session_id).toBe(CLAUDE_LIVE);
    expect(resolveSession("agy:6b56cc76", sessions).session!.session_id).toBe(AGY_LIVE);
    expect(resolveSession("9B532F6D", sessions).session!.session_id).toBe(CLAUDE_LIVE);
  });
  it("rechaza ids cortos, ajenos al dash o inexistentes", () => {
    expect(resolveSession("9b53", sessions).error).toContain("corto");
    expect(resolveSession("agy:9b532f6d", sessions).error).toContain("session_not_found");
    expect(resolveSession("deadbeef", sessions).error).toContain("session_not_found");
  });
  it("prefijo ambiguo lista los candidatos", () => {
    const twins = [
      normalizeRow("claude", { session_id: "abcdef12-0000", state: "IDLE" }, NOW)!,
      normalizeRow("agy", { session_id: "abcdef12-1111", state: "IDLE" }, NOW)!,
    ];
    const r = resolveSession("abcdef12", twins);
    expect(r.error).toContain("ambiguo");
    expect(r.error).toContain("claude:abcdef12-0000");
    expect(resolveSession("agy:abcdef12", twins).session!.dash).toBe("agy");
  });
});

describe("dash-sessions: envío", () => {
  it("pega con bracketed paste en el panel por tty y pulsa Enter", () => {
    const deps = fakeDeps();
    const r = sendToDashSession({ id: "claude:9b532f6d", text: "línea 1\nlínea 2" }, deps);
    expect(r.delivered).toBe(true);
    expect(r.reason).toBe("pasted_and_submitted");
    expect(r.pane).toEqual({ socket: "/sock/claude-dash", pane_id: "%1" });
    const tmux = deps.calls.filter((c) => c.argv[0] === "tmux" && !c.argv.includes("list-panes"));
    expect(tmux.map((c) => c.argv.slice(3))).toEqual([
      ["load-buffer", "-b", "isymcp-dash-9b532f6d", "-"],
      ["paste-buffer", "-p", "-d", "-b", "isymcp-dash-9b532f6d", "-t", "%1"],
      ["send-keys", "-t", "%1", "Enter"],
    ]);
    expect(tmux[0].stdin).toBe("línea 1\nlínea 2");
    expect(tmux.every((c) => c.argv[1] === "-S" && c.argv[2] === "/sock/claude-dash")).toBe(true);
  });

  it("submit=false no pulsa Enter; sesión trabajando avisa de la cola", () => {
    const deps = fakeDeps();
    const r = sendToDashSession({ id: "agy:6b56cc76", text: "/compact", submit: false }, deps);
    expect(r.delivered).toBe(true);
    expect(r.reason).toBe("pasted_without_enter");
    expect(r.note).toContain("cola");
    expect(deps.calls.some((c) => c.argv.includes("send-keys"))).toBe(false);
  });

  it("no entrega a sesiones guardadas, fuera de tmux, ni texto vacío o enorme", () => {
    expect(sendToDashSession({ id: "claude:c04a522b", text: "hola" }, fakeDeps()).reason).toBe("session_not_live: SAVED");
    expect(sendToDashSession({ id: "agy:8996af8e", text: "hola" }, fakeDeps()).reason).toContain("no_tmux_pane");
    expect(sendToDashSession({ id: "claude:9b532f6d", text: "   " }, fakeDeps()).reason).toBe("text_required");
    expect(sendToDashSession({ id: "claude:9b532f6d", text: "x".repeat(32_001) }, fakeDeps()).reason).toContain("text_too_long");
    const deps = fakeDeps();
    sendToDashSession({ id: "claude:c04a522b", text: "hola" }, deps);
    expect(deps.calls.some((c) => c.argv.includes("load-buffer"))).toBe(false);
  });
});

describe("dash-sessions: compuerta y gateway", () => {
  let home: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "isymcp-dash-"));
    for (const k of ["CODEX_WEB_HTTP_HOME", "ISYMCP_ALLOW_AGENT_SPAWN"]) saved[k] = process.env[k];
    process.env.CODEX_WEB_HTTP_HOME = home;
    delete process.env.ISYMCP_ALLOW_AGENT_SPAWN;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(home, { recursive: true, force: true });
  });

  it("dash.send sin permiso agent_spawn no toca tmux", () => {
    const deps = fakeDeps();
    const r = dashSendAction({ id: "claude:9b532f6d", text: "hola" }, deps);
    expect(r.ok).toBe(false);
    expect(deps.calls.length).toBe(0);
  });

  it("con permiso entrega; faltan id o text → error claro", () => {
    process.env.ISYMCP_ALLOW_AGENT_SPAWN = "1";
    expect(dashSendAction({ id: "claude:9b532f6d", text: "hola" }, fakeDeps()).ok).toBe(true);
    expect(dashSendAction({ text: "hola" }, fakeDeps()).error).toContain("'id'");
    expect(dashSendAction({ id: "claude:9b532f6d" }, fakeDeps()).error).toContain("'text'");
  });

  it("el gateway conoce dash.sessions y dash.send (y sus alias)", async () => {
    const g = await dispatchIsyMcpAction("glossary", {});
    const text = JSON.stringify(g.result);
    expect(text).toContain("dash.sessions");
    expect(text).toContain("dash.send");
    const denied = await dispatchIsyMcpAction("dash_send", { id: "claude:9b532f6d", text: "hola" });
    expect(denied.ok).toBe(false);
    expect(String(denied.error)).toContain("ISYMCP_ALLOW_AGENT_SPAWN");
  });
});

// Integración con tmux real: servidor privado, un panel con `cat` y un claude-dash falso.
// En el runner de Windows hay tmux (Git for Windows) pero no process.getuid ni sockets por uid.
const hasTmux = Bun.which("tmux") !== null && process.platform !== "win32" && typeof process.getuid === "function";
describe.if(hasTmux)("dash-sessions: tmux real", () => {
  const dir = mkdtempSync(join(tmpdir(), "isymcp-dash-tmux-"));
  // describe.if(false) igual ejecuta este cuerpo: nada que reviente en Windows aquí.
  const uid = process.getuid?.() ?? 0;
  const sockDir = join(dir, `tmux-${uid}`);
  mkdirSync(sockDir, { mode: 0o700 });
  const sock = join(sockDir, "fake-dash");
  const out = join(dir, "out.txt");
  afterAll(() => {
    Bun.spawnSync(["tmux", "-S", sock, "kill-server"]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("entrega el mensaje al panel cuyo tty es el de la sesión", async () => {
    expect(Bun.spawnSync(["tmux", "-S", sock, "new-session", "-d", "-s", "t", `cat > '${out}'`]).exitCode).toBe(0);
    const tty = new TextDecoder().decode(
      Bun.spawnSync(["tmux", "-S", sock, "display-message", "-p", "-t", "t", "#{pane_tty}"]).stdout,
    ).trim();
    expect(tty).toMatch(/^\/dev\/pts\/\d+$/);
    const fake = join(dir, "claude-dash");
    writeFileSync(fake, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify({
      sessions: [{ session_id: "feedface-0000-4000-8000-000000000001", state: "IDLE", title: "T", cwd: dir, pid: process.pid, tty, age: "1s" }],
    })}\nEOF\n`);
    chmodSync(fake, 0o755);
    const env = { TMUX_TMPDIR: dir, ISYMCP_CLAUDE_DASH_BIN: fake, ISYMCP_AGY_DASH_BIN: join(dir, "missing-agy"), PATH: process.env.PATH };
    expect(userTmuxSockets(env)).toEqual([sock]);
    const listed = listDashSessions({}, { env });
    expect(listed.sources.agy.ok).toBe(false);
    expect(listed.sessions[0].deliverable).toBe(true);
    const r = sendToDashSession({ id: "claude:feedface", text: "hola desde ISyMCP" }, { env });
    expect(r.delivered).toBe(true);
    for (let i = 0; i < 40 && !(existsSync(out) && readFileSync(out, "utf8").includes("hola desde ISyMCP")); i++) await Bun.sleep(50);
    expect(readFileSync(out, "utf8")).toContain("hola desde ISyMCP");
  });
});
