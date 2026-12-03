// src/design/typecheck.ts — Typecheck real de Sources/ de iSyCodeMovil contra el iPhoneOS SDK de xtool, en Linux.
//
// Versión v2 del verificador de la evaluación de transferencia (2026-12-02): las cabeceras C del proyecto
// entran por un bridging header; sin ellas swiftc fallaba antes de comprobar Sources/UI y un error canario
// pasaba sin verse. Solo es typecheck estático: no sustituye xcodebuild, simulador ni dispositivo.
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const BRIDGED_HEADERS = ["Sources/Diagnostics/GUSSignalTrap.h", "Sources/Model/GUSLlamaBridge.h", "Sources/Model/GUSPythonBridge.h"];

export interface TypecheckResult {
  ok: boolean;
  worktree: string;
  errors: string[];
  error_count: number;
  files: number;
  duration_ms: number;
  note?: string;
}

function swiftFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) swiftFiles(p, out);
    else if (entry.name.endsWith(".swift")) out.push(p);
  }
  return out;
}

export function sdkRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.ISYMCP_DESIGN_SWIFT_SDK?.trim() || join(homedir(), ".swiftpm/swift-sdks/darwin.artifactbundle");
}

export async function typecheck(worktreeArg: string, timeoutMs = 600_000): Promise<TypecheckResult> {
  const started = Date.now();
  const worktree = resolve(worktreeArg.replace(/^~(?=\/|$)/, homedir()));
  const fail = (note: string): TypecheckResult => ({ ok: false, worktree, errors: [], error_count: -1, files: 0, duration_ms: Date.now() - started, note });
  if (!existsSync(join(worktree, "Sources"))) return fail("No hay Sources/ en el worktree: no parece iSyCodeMovil.");
  const sdk = sdkRoot();
  const platforms = join(sdk, "Developer/Platforms/iPhoneOS.platform/Developer/SDKs");
  if (!existsSync(platforms)) return fail(`No encuentro el SDK de xtool en ${platforms} (ISYMCP_DESIGN_SWIFT_SDK).`);
  const ios = readdirSync(platforms).filter((n) => /^iPhoneOS.*\.sdk$/.test(n)).sort()[0];
  if (!ios) return fail("No hay iPhoneOS*.sdk en el SDK de xtool.");

  const scratch = mkdtempSync(join(tmpdir(), "claude-design-tc-"));
  const header = join(scratch, "bridge.h");
  writeFileSync(header, BRIDGED_HEADERS.filter((h) => existsSync(join(worktree, h))).map((h) => `#include "${join(worktree, h)}"\n`).join(""));
  const files = swiftFiles(join(worktree, "Sources")).sort();
  const args = [
    "-typecheck", "-sdk", join(platforms, ios), "-target", "arm64-apple-ios16.4", "-swift-version", "5",
    "-resource-dir", join(sdk, "Developer/Toolchains/XcodeDefault.xctoolchain/usr/lib/swift"),
    "-Xfrontend", "-enable-cross-import-overlays", "-module-name", "CoreTypecheck", "-parse-as-library",
    "-import-objc-header", header, ...files,
  ];
  try {
    const output = await new Promise<string>((done, reject) => {
      const child = spawn("swiftc", args, { cwd: worktree, stdio: ["ignore", "pipe", "pipe"] });
      let buf = "";
      child.stdout.on("data", (d) => (buf += d));
      child.stderr.on("data", (d) => (buf += d));
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`swiftc superó ${timeoutMs} ms`));
      }, timeoutMs);
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", () => {
        clearTimeout(timer);
        done(buf);
      });
    });
    const errors = output.split("\n").filter((l) => /: error:/.test(l) && !l.startsWith(" "));
    return { ok: errors.length === 0, worktree, errors: errors.slice(0, 80), error_count: errors.length, files: files.length, duration_ms: Date.now() - started };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Trabajos en proceso: el typecheck real tarda ~1 min y los clientes MCP cortan a los 60 s.
// typecheck espera hasta wait_ms; si no terminó devuelve job_id y se consulta con la misma acción.
interface Job {
  id: string;
  worktree: string;
  started: number;
  result: TypecheckResult | null;
}

const jobs = new Map<string, Job>();
const MAX_JOBS = 20;

export function startTypecheck(worktree: string, run: (w: string) => Promise<TypecheckResult> = typecheck): Job {
  const job: Job = { id: `tc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, worktree, started: Date.now(), result: null };
  jobs.set(job.id, job);
  while (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value!);
  void run(worktree).then((r) => (job.result = r));
  return job;
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export async function waitJob(job: Job, waitMs: number): Promise<Job> {
  const deadline = Date.now() + waitMs;
  while (!job.result && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  return job;
}
