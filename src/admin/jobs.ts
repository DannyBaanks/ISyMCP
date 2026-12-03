// Detached shell jobs persist independently of MCP calls and their transports.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bridgeHome } from "../codex-sessions";
import { scrubbedEnv } from "../permissions";

interface Job { id: string; pid: number; start: string | null; cwd: string; command: string; created_at: string }
function directory(): string { return join(bridgeHome(), "admin-jobs"); }
function pathFor(id: string, ext: string): string {
  if (!/^aj_[0-9a-f]{24}$/.test(id)) throw new Error("id de trabajo inválido");
  return join(directory(), `${id}.${ext}`);
}
function startTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch { return null; }
}
function load(id: string): Job { return JSON.parse(readFileSync(pathFor(id, "json"), "utf8")) as Job; }

export async function startAdminJob(command: string, cwd: string): Promise<Job> {
  if (!command.trim()) throw new Error("command requerido");
  const workdir = resolve(cwd);
  const dir = directory();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = `aj_${randomBytes(12).toString("hex")}`;
  const out = openSync(pathFor(id, "out"), "wx", 0o600);
  const err = openSync(pathFor(id, "err"), "wx", 0o600);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn("bash", ["-c", 'bash -c "$1"; result=$?; printf "%s\\n" "$result" > "$2"', "isymcp-admin-job", command, pathFor(id, "exit")], {
      cwd: workdir, detached: true, env: scrubbedEnv(process.env), stdio: ["ignore", out, err],
    });
    await new Promise<void>((ok, fail) => { child.once("spawn", ok); child.once("error", fail); });
  } finally { closeSync(out); closeSync(err); }
  const job: Job = { id, pid: child.pid!, start: startTime(child.pid!), cwd: workdir, command, created_at: new Date().toISOString() };
  try {
    writeFileSync(pathFor(id, "json"), JSON.stringify(job), { mode: 0o600, flag: "wx" });
  } catch (error) {
    // Do not leave an unaddressable command running if registration fails.
    try { process.kill(-job.pid, "SIGTERM"); } catch { /* already exited */ }
    throw error;
  }
  child.unref();
  return job;
}

function readChunk(path: string, offset: number): { text: string; next: number } {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset inválido");
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.min(offset, size);
    const buf = Buffer.alloc(Math.min(65536, size - start));
    let n = readSync(fd, buf, 0, buf.length, start);
    // Keep an incomplete UTF-8 character for the next byte-offset read.
    let lead = n - 1;
    while (lead >= 0 && (buf[lead]! & 0xc0) === 0x80) lead--;
    if (lead >= 0) {
      const byte = buf[lead]!;
      const expected = byte >= 0xf0 && byte <= 0xf4 ? 4 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xc2 && byte <= 0xdf ? 2 : 1;
      if (n - lead < expected) n = lead;
    }
    return { text: buf.subarray(0, n).toString("utf8"), next: start + n };
  } finally { closeSync(fd); }
}

export function readAdminJob(id: string, stdoutOffset = 0, stderrOffset = 0) {
  const job = load(id);
  const exitPath = pathFor(id, "exit");
  const rawExit = existsSync(exitPath) ? readFileSync(exitPath, "utf8").trim() : "";
  const exited = /^\d+$/.test(rawExit);
  const current = startTime(job.pid);
  return {
    ...job, state: exited ? "exited" : current && current === job.start ? "running" : "unknown",
    exit_code: exited ? Number(rawExit) : null,
    stdout: readChunk(pathFor(id, "out"), stdoutOffset), stderr: readChunk(pathFor(id, "err"), stderrOffset),
  };
}

export function stopAdminJob(id: string): void {
  const job = load(id);
  if (!job.start || startTime(job.pid) !== job.start || existsSync(pathFor(id, "exit"))) throw new Error("el proceso no está vivo o no se puede verificar su identidad");
  process.kill(-job.pid, "SIGTERM");
}
