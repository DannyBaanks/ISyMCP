// El freno de comandos vale para todas las puertas de ISyMCP y falla cerrado.
// Los comandos "prohibidos" son `echo ... > marca`: si se ejecutan, queda el archivo.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintSession } from "../src/codex-sessions";
import { ComputeQueue } from "../src/compute/queue";
import { checkExecGuard, readsCommandsFromStdin, shellJoin } from "../src/shell/exec-guard";
import { executeShellCommand } from "../src/shell/executor";

const posix = test.skipIf(process.platform === "win32");
const saved = { ...process.env };
let dir = "";
let marker = "";

const DENY = `const p = JSON.parse(await Bun.stdin.text());
if (p.tool_name !== "Bash" || !p.cwd) process.exit(1);
if (p.tool_input.command.includes("FORBIDDEN")) console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "motivo-x" } }));`;

const dirs: string[] = [];
function hook(code: string, timeout = 5): void {
  writeFileSync(join(dir, "hook.ts"), code);
  writeFileSync(process.env.ISYMCP_DUET_EXEC_HOOK!, JSON.stringify({ argv: [process.execPath, join(dir, "hook.ts")], timeout }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "isymcp-guard-"));
  dirs.push(dir);
  marker = join(dir, "ran.txt");
  process.env.ISYMCP_DUET_EXEC_HOOK = join(dir, "exec-hook.json");
  process.env.ISYMCP_ALLOW_HOST_SHELL = "1";
});
afterAll(() => {
  for (const k of ["ISYMCP_DUET_EXEC_HOOK", "ISYMCP_ALLOW_HOST_SHELL", "CODEX_WEB_HTTP_HOME"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("sin configuración no cambia nada", async () => {
  expect(await checkExecGuard("echo FORBIDDEN", dir)).toBeNull();
});

test("falla cerrado", async () => {
  const broken: Record<string, string> = {
    "código 1": "process.exit(1)",
    ilegible: "console.log('no json')",
    "respuesta ilegible": "console.log('[]')",
    desconocida: `console.log('{"hookSpecificOutput":{"permissionDecision":"quizá"}}')`,
  };
  for (const [text, code] of Object.entries(broken)) {
    hook(code);
    expect(await checkExecGuard("ls", dir)).toContain(text);
  }
  hook("await Bun.sleep(5000)", 0.2);
  expect(await checkExecGuard("ls", dir)).toContain("a tiempo");
  writeFileSync(process.env.ISYMCP_DUET_EXEC_HOOK!, "{");
  expect(await checkExecGuard("ls", dir)).toContain("ilegible");
  writeFileSync(process.env.ISYMCP_DUET_EXEC_HOOK!, JSON.stringify({ argv: [join(dir, "nope")] }));
  expect(await checkExecGuard("ls", dir)).toContain("no se pudo consultar");
  unlinkSync(process.env.ISYMCP_DUET_EXEC_HOOK!);
  expect(await checkExecGuard("ls", dir)).toContain("desapareció");
}, 20_000);

test("código 2 y ask deniegan", async () => {
  hook("console.error('motivo-2'); process.exit(2)");
  expect(await checkExecGuard("ls", dir)).toContain("motivo-2");
  hook(`console.log('{"hookSpecificOutput":{"permissionDecision":"ask"}}')`);
  expect(await checkExecGuard("ls", dir)).toContain("denegado");
});

test("argv se cita como shell y se reconoce el stdin de una shell", () => {
  expect(shellJoin(["rm", "-r", "a b", "it's"])).toBe(`rm -r 'a b' 'it'"'"'s'`);
  expect(readsCommandsFromStdin(["env", "/bin/bash", "-i"])).toBe(true);
  expect(readsCommandsFromStdin(["python3"])).toBe(false);
});

posix("shell_exec: deniega sin ejecutar y deja pasar lo demás", async () => {
  hook(DENY);
  const no = await executeShellCommand({ command: `echo FORBIDDEN > '${marker}'`, cwd: dir });
  expect(no.executed).toBe(false);
  expect(no.error).toContain("motivo-x");
  expect(existsSync(marker)).toBe(false);
  expect((await executeShellCommand({ command: `echo ok > '${marker}'`, cwd: dir })).ok).toBe(true);
  expect(existsSync(marker)).toBe(true);
});

posix("compute: el trabajo falla sin ejecutarse", async () => {
  hook(DENY);
  const queue = new ComputeQueue({ jobsDir: join(dir, "jobs") });
  const job = await queue.submit({ argv: ["sh", "-c", `echo FORBIDDEN > '${marker}'`] }, { name: "peer", office_id: "peer" });
  let rec: any = job;
  for (let i = 0; i < 100 && !["done", "failed"].includes(rec.status); i++) {
    await Bun.sleep(50);
    rec = queue.status(job.job_id, "peer");
  }
  expect(rec.status).toBe("failed");
  expect(rec.error).toContain("motivo-x");
  expect(existsSync(marker)).toBe(false);
}, 15_000);

posix("compute: cancelar mientras se consulta el freno no deja arrancar el trabajo", async () => {
  hook("await Bun.sleep(300)");
  const queue = new ComputeQueue({ jobsDir: join(dir, "jobs") });
  const job = await queue.submit({ argv: ["sh", "-c", `echo ok > '${marker}'`] }, { name: "peer", office_id: "peer" });
  expect((await queue.cancel(job.job_id, "peer")).status).toBe("killed");
  await Bun.sleep(700);
  expect(queue.status(job.job_id, "peer").status).toBe("killed");
  expect(existsSync(marker)).toBe(false);
}, 15_000);

posix("codex_exec y codex_write_stdin: deniegan sin ejecutar", async () => {
  hook(DENY);
  process.env.CODEX_WEB_HTTP_HOME = join(dir, "home");
  const session = mintSession(dir, { label: "guard", writable: true, ttlHours: 0, admin: true });
  const proc = Bun.spawn([process.execPath, "--preload", "./tests/fixtures/admin-mcp-preload.ts", "src/mcp/main.ts", "--contract", "native"], {
    cwd: join(import.meta.dir, ".."), env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let id = 0;
  const rpc = async (method: string, params: object): Promise<any> => {
    const want = ++id;
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: want, method, params })}\n`);
    proc.stdin.flush();
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim() && JSON.parse(line).id === want) return JSON.parse(line).result;
        continue;
      }
      const part = await reader.read();
      if (part.done) throw new Error("MCP cerró stdout");
      buf += decoder.decode(part.value, { stream: true });
    }
  };
  const call = async (name: string, args: object) =>
    JSON.stringify(await rpc("tools/call", { name, arguments: { turn_token: session.token, ...args } }));
  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const bad = ["sh", "-c", `echo FORBIDDEN > '${marker}'`];
    expect(await call("codex_exec", { command: bad })).toContain("motivo-x");
    expect(await call("codex_exec", { command: bad, background: true })).toContain("motivo-x");
    expect(await call("codex_tool_call", { wire_name: "exec", arguments: { command: bad } })).toContain("motivo-x");
    const live = await call("codex_exec", { command: ["bash"], background: true });
    const execId = /exec_[0-9a-f]{12}/.exec(live)![0];
    expect(await call("codex_write_stdin", { exec_id: execId, data: `echo FORBIDDEN > '${marker}'\n` })).toContain("motivo-x");
    expect(existsSync(marker)).toBe(false);
    let seen = await call("codex_write_stdin", { exec_id: execId, data: "echo hola-$((40+2))\n" });
    for (let i = 0; i < 20 && !seen.includes("hola-42"); i++) seen += await call("codex_write_stdin", { exec_id: execId, data: "", wait_ms: 200 });
    expect(seen).toContain("hola-42");
  } finally {
    proc.kill();
    await proc.exited;
  }
}, 30_000);
