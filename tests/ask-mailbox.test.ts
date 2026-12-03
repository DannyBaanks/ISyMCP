// Buzón de `isymcp ask --async`: token de un uso, respaldo, despertador y flujo completo por la CLI
// real contra un bridge falso (el "GPT" del bridge llama ask_reply con el token del mensaje).
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  answerFallback, answerWithToken, createTicket, failTicket, markWaiting, readTicket, replyInstruction,
  wakeAsker, wakeNotice, wakerFromEnv, type MailboxDeps,
} from "../src/ask-mailbox/service";
import type { RunResult } from "../src/dash-sessions/service";

const ROOT = join(import.meta.dir, "..");
const dirs: string[] = [];
const freshDir = () => {
  const d = mkdtempSync(join(tmpdir(), "isymcp-ask-"));
  dirs.push(d);
  return d;
};
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

type Call = { argv: string[]; stdin?: string };
function fakeTmux(foreground: string, opts: { gone?: boolean } = {}) {
  const calls: Call[] = [];
  const run = (argv: string[], o: { stdin?: string } = {}): RunResult => {
    calls.push({ argv, stdin: o.stdin });
    if (argv.includes("display-message")) {
      return opts.gone ? { code: 1, out: "", err: "can't find pane: %9" } : { code: 0, out: `0\t${foreground}\n`, err: "" };
    }
    return { code: 0, out: "", err: "" };
  };
  return { calls, run };
}
const waker = { kind: "tmux" as const, socket: "/tmp/tmux-test/sock", pane_id: "%9" };

describe("ask mailbox: tickets y tokens", () => {
  it("en disco solo queda el hash del token; permisos 0700/0600", () => {
    const dir = freshDir();
    const deps: MailboxDeps = { dir: join(dir, "box") };
    const { ticket, token } = createTicket({ question: "¿sigo con V-A?" }, deps);
    expect(token).toMatch(/^isyask-[0-9a-f]{32}$/);
    expect(ticket.id).toMatch(/^ask-[0-9a-f]{16}$/);
    const raw = readFileSync(join(deps.dir!, `${ticket.id}.json`), "utf8");
    expect(raw).not.toContain(token);
    expect(raw).not.toContain(token.slice(7));
    if (process.platform !== "win32") { // Windows no tiene bits de modo Unix
      expect(statSync(deps.dir!).mode & 0o777).toBe(0o700);
      expect(statSync(join(deps.dir!, `${ticket.id}.json`)).mode & 0o777).toBe(0o600);
    }
    expect(replyInstruction(token)).toContain(token);
  });

  it("el token responde una sola vez; formato, token ajeno y caducidad fallan cerrados", () => {
    const deps: MailboxDeps = { dir: freshDir() };
    const { ticket, token } = createTicket({ question: "q" }, deps);
    expect(answerWithToken("isyask-xyz", "hola", deps)).toMatchObject({ ok: false, error: expect.stringMatching(/token_invalid/) });
    expect(answerWithToken(`isyask-${"0".repeat(32)}`, "hola", deps)).toMatchObject({ ok: false, error: "unknown_ticket" });
    expect(answerWithToken(token, "   ", deps)).toMatchObject({ ok: false, error: "text_required" });
    const first = answerWithToken(token, "respuesta 1", deps);
    expect(first.ok).toBe(true);
    const again = answerWithToken(token, "respuesta 2", deps);
    expect(again).toMatchObject({ ok: false, error: expect.stringMatching(/^already_answered/) });
    const t = readTicket(ticket.id, deps)!;
    expect(t).toMatchObject({ state: "ANSWERED", reply_via: "tool", reply: "respuesta 1" });

    let clock = 1_000_000;
    const timed: MailboxDeps = { dir: freshDir(), now: () => clock };
    const late = createTicket({ question: "q", ttlMs: 60_000 }, timed);
    clock += 61_000;
    expect(answerWithToken(late.token, "tarde", timed)).toMatchObject({ ok: false, error: expect.stringMatching(/^expired/) });
    expect(readTicket(late.ticket.id, timed)!.state).toBe("EXPIRED");
  });

  it("el respaldo no pisa una respuesta por la tool, y sí entra si GPT no la usó", () => {
    const deps: MailboxDeps = { dir: freshDir() };
    const a = createTicket({ question: "q" }, deps);
    answerWithToken(a.token, "por la tool", deps);
    expect(answerFallback(a.ticket.id, "texto del chat", deps)).toMatchObject({ ok: false, error: expect.stringMatching(/^already_/) });
    expect(readTicket(a.ticket.id, deps)!.reply).toBe("por la tool");

    const b = createTicket({ question: "q" }, deps);
    expect(answerFallback(b.ticket.id, "texto del chat", deps).ok).toBe(true);
    expect(readTicket(b.ticket.id, deps)).toMatchObject({ state: "ANSWERED", reply_via: "fallback" });
    expect(answerWithToken(b.token, "tarde", deps)).toMatchObject({ ok: false });

    const c = createTicket({ question: "q" }, deps);
    expect(failTicket(c.ticket.id, "red caída", deps).ok).toBe(true);
    expect(readTicket(c.ticket.id, deps)).toMatchObject({ state: "FAILED", error: "red caída" });
  });
});

describe("ask mailbox: despertador", () => {
  it("captura el panel de $TMUX/$TMUX_PANE y nada fuera de tmux", () => {
    expect(wakerFromEnv({ TMUX: "/tmp/tmux-1000/default,123,0", TMUX_PANE: "%4" })).toEqual({ kind: "tmux", socket: "/tmp/tmux-1000/default", pane_id: "%4" });
    expect(wakerFromEnv({})).toBeNull();
    expect(wakerFromEnv({ TMUX: "/s,1,0", TMUX_PANE: "4; rm -rf" })).toBeNull();
  });

  it("pega un aviso FIJO (nunca el texto de GPT) en un panel con un agente", () => {
    const tmux = fakeTmux("claude");
    const deps: MailboxDeps = { dir: freshDir(), run: tmux.run, sleep: () => {} };
    const { ticket, token } = createTicket({ question: "q", waker }, deps);
    const r = answerWithToken(token, "SECRETO-DE-GPT\nrm -rf ~", deps);
    expect(r.ok && r.wake.delivered).toBe(true);
    const load = tmux.calls.find((c) => c.argv.includes("load-buffer"))!;
    expect(load.stdin).toBe(wakeNotice(readTicket(ticket.id, deps)!));
    expect(load.stdin).toContain(`isymcp ask --wait ${ticket.id}`);
    expect(tmux.calls.some((c) => (c.stdin ?? "").includes("SECRETO") || c.argv.join(" ").includes("SECRETO"))).toBe(false);
    expect(tmux.calls.some((c) => c.argv.includes("send-keys") && c.argv.includes("Enter"))).toBe(true);
    expect(readTicket(ticket.id, deps)!.wake).toMatchObject({ delivered: true });
  });

  it("no pega en una shell, ni en un panel que ya no existe, ni si hay un waiter vivo", () => {
    for (const [fg, opts, reason] of [["bash", {}, /pane_is_shell/], ["-zsh", {}, /pane_is_shell/], ["claude", { gone: true }, /pane_gone/]] as const) {
      const tmux = fakeTmux(fg, opts);
      const deps: MailboxDeps = { dir: freshDir(), run: tmux.run, sleep: () => {} };
      const { token } = createTicket({ question: "q", waker }, deps);
      const r = answerWithToken(token, "hola", deps);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.wake).toMatchObject({ delivered: false, reason: expect.stringMatching(reason) });
      expect(tmux.calls.some((c) => c.argv.includes("paste-buffer"))).toBe(false);
    }
    const tmux = fakeTmux("claude");
    const deps: MailboxDeps = { dir: freshDir(), run: tmux.run, sleep: () => {} };
    const { ticket, token } = createTicket({ question: "q", waker }, deps);
    const unmark = markWaiting(ticket.id, deps);
    const r = answerWithToken(token, "hola", deps);
    unmark();
    expect(r.ok && r.wake.reason).toMatch(/waiter_active/);
    expect(tmux.calls).toHaveLength(0);
    expect(wakeAsker({ ...readTicket(ticket.id, deps)!, waker: null }, deps).reason).toMatch(/no_waker/);
  });
});

describe("ask.reply por el gateway (sin permiso agent_spawn: la autoridad es el token)", () => {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const k of ["CODEX_WEB_HTTP_HOME", "ISYMCP_ALLOW_AGENT_SPAWN"]) saved[k] = process.env[k];
    process.env.CODEX_WEB_HTTP_HOME = freshDir();
    delete process.env.ISYMCP_ALLOW_AGENT_SPAWN;
  });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it("responde una vez y la segunda falla", async () => {
    const { dispatchIsyMcpAction } = await import("../src/mcp/gateway");
    const { ticket, token } = createTicket({ question: "q" });
    const ok = await dispatchIsyMcpAction("ask.reply", { token, text: "hecho" });
    expect(ok.ok).toBe(true);
    expect((ok.result as any).id).toBe(ticket.id);
    const again = await dispatchIsyMcpAction("ask.reply", { token, text: "otra" });
    expect(again.ok).toBe(false);
    expect(String(again.error)).toMatch(/already_answered/);
    expect(readTicket(ticket.id)!.reply).toBe("hecho");
  });
});

// Flujo completo con la CLI real: `ask --async` vuelve al instante; un bridge falso hace de
// chatgpt.com y, como GPT, llama ask_reply con el token que viene en el mensaje (o no la llama).
describe("isymcp ask --async / --wait contra un bridge falso", () => {
  let server: ReturnType<typeof Bun.serve>;
  let home: string;
  let mode: "tool" | "fallback" | "error" = "tool";
  const seen: string[] = [];

  beforeAll(() => {
    home = freshDir();
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/health") return Response.json({ ok: true });
        if (url.pathname === "/isymcp/chat/status") return Response.json({ phase: "idle", chat_id: null, queued: 0 });
        if (url.pathname === "/isymcp/chat/turn") {
          const body = (await req.json()) as { message: string };
          seen.push(body.message);
          await Bun.sleep(300); // el turno tarda; --async ya volvió
          if (mode === "error") return Response.json({ ok: false, error: { type: "upstream", message: "caído" } }, { status: 502 });
          const token = /isyask-[0-9a-f]{32}/.exec(body.message)?.[0];
          if (mode === "tool" && token) {
            const r = answerWithToken(token, "Respuesta de GPT por la tool", { dir: join(home, "ask-mailbox"), run: () => ({ code: 1, out: "", err: "sin tmux" }) });
            if (!r.ok) return Response.json({ ok: false, error: { type: "tool", message: "ask_reply falló" } }, { status: 500 });
          }
          return Response.json({
            ok: true,
            reply: { text: mode === "tool" ? "Listo, te respondí por ask_reply." : "Respuesta normal del chat" },
            chat: { conversation_url: "https://chatgpt.com/c/0123abcd-0000-4000-8000-000000000001" },
          });
        }
        return new Response("no", { status: 404 });
      },
    });
  });
  afterAll(() => server.stop(true));

  // Asíncrono a propósito: spawnSync bloquearía el event loop y con él este bridge falso.
  const cli = async (args: string[], stdin?: string) => {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), CODEX_WEB_HTTP_HOME: home, CODEX_WEB_HTTP_PORT: String(server.port), NO_COLOR: "1" };
    delete env.TMUX;
    delete env.TMUX_PANE;
    const p = Bun.spawn([process.execPath, "run", join(ROOT, "src", "isymcp.ts"), "ask", ...args], {
      env, stdout: "pipe", stderr: "pipe", stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), timeout: 30_000,
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };

  for (const [m, via, exit, expected] of [
    ["tool", "vía ask_reply", 0, "Respuesta de GPT por la tool"],
    ["fallback", "vía respuesta normal", 0, "Respuesta normal del chat"],
    ["error", null, 1, "falló"],
  ] as const) {
    it(`modo ${m}: --async vuelve con un id y --wait recibe ${expected}`, async () => {
      mode = m;
      const t0 = Date.now();
      const asked = await cli(["--async", "¿Sigo con la fase V-A?"]);
      expect(asked.code).toBe(0);
      const id = asked.out.trim();
      expect(id).toMatch(/^ask-[0-9a-f]{16}$/);
      expect(asked.err).toContain("fuera de tmux");
      const waited = await cli(["--wait", id, "--timeout", "20s"]);
      expect(waited.code).toBe(exit);
      expect(waited.out).toContain(expected);
      if (via) expect(waited.out).toContain(via);
      expect(Date.now() - t0).toBeLessThan(25_000);
      // El token viajó en el mensaje a GPT, pero no quedó en ningún archivo del buzón.
      const token = /isyask-[0-9a-f]{32}/.exec(seen.at(-1)!)![0];
      const box = join(home, "ask-mailbox");
      for (const f of readdirSync(box)) expect(readFileSync(join(box, f), "utf8")).not.toContain(token);
      expect(existsSync(join(box, `${id}.waiting`))).toBe(false);
      const st = JSON.parse((await cli(["--status", id, "--json"])).out);
      expect(st.token_sha256).toBeUndefined();
      expect(st.conversation_url ?? "").toMatch(m === "error" ? /^$|chatgpt\.com/ : /chatgpt\.com\/c\//);
    }, 60_000);
  }
});

// Despertar real: un panel tmux privado con `cat` (no shell) recibe el aviso; uno con bash no.
const tmuxOk = Bun.which("tmux") !== null && process.platform !== "win32" && typeof process.getuid === "function";
describe.if(tmuxOk)("ask mailbox: despertar en tmux real", () => {
  const dir = freshDir();
  const sock = join(dir, "tmux.sock");
  const tmux = (...a: string[]) => Bun.spawnSync(["tmux", "-S", sock, ...a], { stdout: "pipe", stderr: "pipe" });
  afterAll(() => { tmux("kill-server"); });

  it("pega el aviso en el panel del worker y no en una shell", async () => {
    expect(tmux("new-session", "-d", "-s", "worker", "-x", "160", "-y", "20", "cat").exitCode).toBe(0);
    expect(tmux("new-session", "-d", "-s", "shell", "-x", "160", "-y", "20", "bash", "--norc", "--noprofile").exitCode).toBe(0);
    const pane = (s: string) => tmux("display-message", "-p", "-t", `=${s}:`, "#{pane_id}").stdout.toString().trim();
    const deps: MailboxDeps = { dir: join(dir, "box") };
    const w = createTicket({ question: "q", waker: { kind: "tmux", socket: sock, pane_id: pane("worker") } }, deps);
    const s = createTicket({ question: "q", waker: { kind: "tmux", socket: sock, pane_id: pane("shell") } }, deps);
    const rw = answerWithToken(w.token, "texto de gpt que no debe verse", deps);
    const rs = answerWithToken(s.token, "otro", deps);
    expect(rw.ok && rw.wake.delivered).toBe(true);
    expect(rs.ok && rs.wake.reason).toMatch(/pane_is_shell/);
    await Bun.sleep(300);
    const screen = tmux("capture-pane", "-p", "-t", "=worker:").stdout.toString();
    expect(screen).toContain(`isymcp ask ${w.ticket.id}: GPT respondió`);
    expect(screen).not.toContain("texto de gpt");
    expect(tmux("capture-pane", "-p", "-t", "=shell:").stdout.toString()).not.toContain("isymcp ask");
  }, 15_000);
});
