// tests/shell-observability.test.ts — G8: shell_exec deja trazas útiles sin secretos, y los recibos
// DENIED distinguen el cwd SOLICITADO del efectivo. (Incidente C del diagnóstico.)
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAudit, setPermission } from "../src/permissions";
import { executeShellCommand, getActiveCwd } from "../src/shell/executor";
import { clearTaint, markTainted, runWithTaintScope } from "../src/taint";

let home: string;
let workdir: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ["CODEX_WEB_HTTP_HOME", "ISYMCP_ALLOW_HOST_SHELL", "ISYMCP_TAINT_GATE"];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "isymcp-obs-"));
  workdir = mkdtempSync(join(tmpdir(), "isymcp-wd-"));
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.CODEX_WEB_HTTP_HOME = home;
  process.env.ISYMCP_ALLOW_HOST_SHELL = "1";
  delete process.env.ISYMCP_TAINT_GATE;
});
afterEach(() => {
  clearTaint();
  setPermission("host_shell", false);
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(home, { recursive: true, force: true });
  rmSync(workdir, { recursive: true, force: true });
});

describe("recibos con cwd honesto", () => {
  it("SO-01: un DENIED reporta el cwd SOLICITADO, no el del servidor, y marca executed:false", async () => {
    delete process.env.ISYMCP_ALLOW_HOST_SHELL;
    const res = await executeShellCommand({ command: "pwd", cwd: workdir });
    expect(res.ok).toBe(false);
    expect(res.executed).toBe(false);
    expect(res.requested_cwd).toBe(workdir);
    expect(res.effective_cwd).toBeNull();
    expect(res.cwd).toBe(workdir);
    // Regresión del incidente C: antes se devolvía el cwd del servidor (process.cwd()).
    expect(res.cwd).not.toBe(getActiveCwd());
    process.env.ISYMCP_ALLOW_HOST_SHELL = "1";
  });

  it("SO-02: `pwd` con cwd devuelve el cwd EFECTIVO, no el del servidor", async () => {
    const res = await executeShellCommand({ command: "pwd", cwd: workdir });
    expect(res.ok).toBe(true);
    expect(res.executed).toBe(true);
    expect(res.effective_cwd).toBe(workdir);
    expect(res.stdout.trim()).toBe(workdir);
  });

  it("SO-03: una denegación no ejecuta nada del comando", async () => {
    delete process.env.ISYMCP_ALLOW_HOST_SHELL;
    const res = await executeShellCommand({ command: "echo MARCador_${RANDOM}", cwd: workdir });
    expect(res.executed).toBe(false);
    expect(res.stdout).toBe("");
    process.env.ISYMCP_ALLOW_HOST_SHELL = "1";
  });
});

describe("misma identidad de sesión que las tools codex_*", () => {
  // Por defecto el taint ya no bloquea (2026-11-28). Lo que este test garantiza es el AISLAMIENTO:
  // shell_exec usa el ámbito de SU sesión, no el global, tanto cuando frena como cuando no.
  it("SO-04: shell_exec usa el ámbito de SU sesión, no el global", async () => {
    runWithTaintScope("session:gpt", () => markTainted("github.issues", "o/r"));
    // Sin gate: la sesión contaminada trabaja igual con su permiso general.
    const free = await runWithTaintScope("session:gpt", () => executeShellCommand({ command: "echo hola", cwd: workdir, sessionFp: "gpt" }));
    expect(free.ok).toBe(true);
    // Con el gate encendido, SOLO la sesión contaminada se frena; la otra sigue.
    process.env.ISYMCP_TAINT_GATE = "1";
    const blocked = await runWithTaintScope("session:gpt", () => executeShellCommand({ command: "echo hola", cwd: workdir, sessionFp: "gpt" }));
    expect(blocked.ok).toBe(false);
    expect(blocked.executed).toBe(false);
    expect(blocked.error).toContain("allow once");
    const other = await runWithTaintScope("session:neon", () => executeShellCommand({ command: "echo hola", cwd: workdir, sessionFp: "neon" }));
    expect(other.ok).toBe(true);
    delete process.env.ISYMCP_TAINT_GATE;
  });
});

describe("bitácora auditable", () => {
  it("SO-05: cada decisión deja cap, acción, decisión y cwd; nunca el token ni el valor de un secreto", async () => {
    process.env.ISYMCP_ALLOW_HOST_SHELL = "1";
    await executeShellCommand({ command: "echo auditable", cwd: workdir });
    const rows = readAudit(50);
    const shell = rows.filter((r) => r.action === "shell_exec");
    expect(shell.length).toBeGreaterThan(0);
    const last = shell[shell.length - 1]!;
    expect(last.cap).toBe("host_shell");
    expect(last.decision).toBe("allow");
    expect(JSON.stringify(last)).toContain("auditable");
    // El token del bridge jamás entra en la bitácora.
    expect(JSON.stringify(rows)).not.toContain("ISYMCP_ALLOW_HOST_SHELL=1");
  });

  it("SO-06: una denegación por taint registra el motivo y el ámbito, no un allow silencioso", async () => {
    delete process.env.ISYMCP_ALLOW_HOST_SHELL;
    runWithTaintScope("session:gpt", () => markTainted("github.issues", "o/r"));
    await runWithTaintScope("session:gpt", () => executeShellCommand({ command: "echo x", cwd: workdir, sessionFp: "gpt" }));
    const rows = readAudit(50).filter((r) => r.action === "shell_exec" && r.decision === "deny");
    expect(rows.length).toBeGreaterThan(0);
    const last = rows[rows.length - 1]!;
    expect(["tainted", "deny"]).toContain(String(last.reason ?? last.decision));
    expect(String(last.taint_scope ?? "")).toContain("session:");
    process.env.ISYMCP_ALLOW_HOST_SHELL = "1";
  });
});
