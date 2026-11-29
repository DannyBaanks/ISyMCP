// tests/mission-grant.test.ts — autorización persistente y acotada de una misión local.
// Gates: G3 (varias operaciones sin confirmaciones repetitivas), G4 (fuera del workspace sigue
// cerrado), G5 (destructivo/privilegiado/secretos mantienen su protección) y G6 (tokens inválidos).
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkGate, classifyMissionCommand, createMissionGrant, grantOnce, isWithinWorkspace, listMissionGrants,
  outsideWorkspacePaths, revokeMissionGrant, runWithOperatorAuthorization, setPermission,
} from "../src/permissions";
import { clearTaint, markTainted, runWithTaintScope } from "../src/taint";

let home: string;
let ws: string;
let outside: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ["CODEX_WEB_HTTP_HOME", "ISYMCP_ALLOW_HOST_SHELL", "ISYMCP_TAINT_GATE"];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "isymcp-mission-"));
  ws = join(home, "ISyMusic");
  outside = join(home, "otro-repo");
  mkdirSync(ws, { recursive: true });
  mkdirSync(outside, { recursive: true });
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.CODEX_WEB_HTTP_HOME = home;
  for (const k of KEYS.slice(1)) delete process.env[k];
});
afterEach(() => {
  clearTaint();
  setPermission("host_shell", false);
  revokeMissionGrant("");
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(home, { recursive: true, force: true });
});

describe("frontera del workspace", () => {
  it("MG-01: isWithinWorkspace acepta el propio workspace y sus hijos, rechaza hermanos y '..'", () => {
    expect(isWithinWorkspace(ws, ws)).toBe(true);
    expect(isWithinWorkspace(ws, join(ws, "src", "index.ts"))).toBe(true);
    expect(isWithinWorkspace(ws, outside)).toBe(false);
    expect(isWithinWorkspace(ws, join(ws, "..", "otro-repo"))).toBe(false);
  });

  it("MG-02: detecta rutas absolutas fuera del workspace y exime las del sistema", () => {
    expect(outsideWorkspacePaths(`cat ${outside}/secret.txt`, ws)).toEqual([`${outside}/secret.txt`]);
    expect(outsideWorkspacePaths(`cat ${ws}/src/a.ts`, ws)).toEqual([]);
    // Rutas del sistema exentas; /tmp NO lo está (leería temporales de otros agentes).
    expect(outsideWorkspacePaths("ls /dev/null /proc/self/status", ws)).toEqual([]);
    expect(outsideWorkspacePaths("cat /tmp/otro-agente.txt", ws)).toEqual(["/tmp/otro-agente.txt"]);
  });
});

describe("G3: una misión autorizada trabaja sin confirmaciones repetitivas", () => {
  it("MG-03: creada por duración, permite N operaciones ordinarias seguidas sin volver a preguntar", () => {
    createMissionGrant({ name: "ISyMusic dev", ownerFp: "*", workspace: ws, ttlMs: 12 * 3600_000 });
    for (let i = 0; i < 5; i++) {
      const d = checkGate("host_shell", "shell_exec", { command: "bun test", cwd: ws, requested_cwd: ws });
      expect(d.ok).toBe(true);
      expect(d.source).toBe("mission");
    }
  });

  it("MG-04: sin cwd explícito la misión juzga el cwd efectivo (default_cwd), no la ausencia de cwd", () => {
    createMissionGrant({ name: "default cwd", ownerFp: "*", workspace: ws });
    const inside = checkGate("host_shell", "shell_exec", { command: "ls", default_cwd: ws });
    expect(inside.ok).toBe(true);
    const away = checkGate("host_shell", "shell_exec", { command: "ls", default_cwd: outside });
    expect(away.ok).toBe(false);
    expect(away.reason).toBe("outside_workspace");
  });

  it("MG-05: por número de operaciones — se agota y vuelve a pedir aprobación", () => {
    createMissionGrant({ name: "3 usos", ownerFp: "*", workspace: ws, uses: 3 });
    const results = [1, 2, 3, 4].map(() => checkGate("host_shell", "shell_exec", { command: "ls", cwd: ws, requested_cwd: ws }));
    expect(results.slice(0, 3).every((r) => r.ok && r.source === "mission")).toBe(true);
    expect(results[3]!.ok).toBe(false);
  });

  it("MG-06: una misión revocada deja de autorizar", () => {
    const g = createMissionGrant({ name: "temporal", ownerFp: "*", workspace: ws });
    expect(checkGate("host_shell", "shell_exec", { command: "ls", cwd: ws, requested_cwd: ws }).ok).toBe(true);
    expect(revokeMissionGrant(g.id)).toBe(1);
    expect(listMissionGrants()).toHaveLength(0);
    expect(checkGate("host_shell", "shell_exec", { command: "ls", cwd: ws, requested_cwd: ws }).ok).toBe(false);
  });

  it("MG-07: la misión sobrevive al taint de SU sesión (contenido externo ya evaluado)", () => {
    createMissionGrant({ name: "con taint", ownerFp: "*", workspace: ws });
    const d = runWithTaintScope("session:gpt", () => {
      markTainted("github.issues", "o/r");
      return checkGate("host_shell", "shell_exec", { command: "bun run build", cwd: ws, requested_cwd: ws, session_fp: "gpt" });
    });
    expect(d.ok).toBe(true);
    expect(d.source).toBe("mission");
  });
});

describe("G4/G5: la misión no amplía lo que no le corresponde", () => {
  it("MG-08: salir del workspace no es callejón sin salida: pide aprobación y `allow once` la concede", () => {
    createMissionGrant({ name: "acotada", ownerFp: "*", workspace: ws });
    const d = checkGate("host_shell", "shell_exec", { command: "ls", cwd: outside, requested_cwd: outside });
    expect(d.ok).toBe(false);
    expect(d.reason).toBe("outside_workspace");
    // El mensaje debe decir CÓMO continuar: antes era DENY duro y no había salida.
    expect(d.message).toContain("allow once shell");
    grantOnce("host_shell", process.env, { uses: 1, ttlMs: 5 * 60_000 });
    const approved = checkGate("host_shell", "shell_exec", { command: "ls", cwd: outside, requested_cwd: outside });
    expect(approved.ok).toBe(true);
    expect(approved.source).toBe("once");
  });

  it("MG-09: una ruta absoluta fuera del workspace dentro de un comando también se bloquea", () => {
    createMissionGrant({ name: "acotada", ownerFp: "*", workspace: ws });
    const d = checkGate("host_shell", "shell_exec", { command: `cat ${outside}/secreto.txt`, cwd: ws, requested_cwd: ws });
    expect(d.ok).toBe(false);
    expect(d.reason).toBe("outside_workspace");
  });

  it("MG-10: destructivo y privilegiado NO los cubre la misión: exigen aprobación explícita", () => {
    createMissionGrant({ name: "acotada", ownerFp: "*", workspace: ws });
    for (const command of ["rm -rf src", "sudo apt install x", "git push origin main", "chmod 4755 /bin/sh"]) {
      const d = checkGate("host_shell", "shell_exec", { command, cwd: ws, requested_cwd: ws });
      expect(d.ok).toBe(false);
      expect(["destructive", "privilege_escalation", "remote_publication"]).toContain(d.reason!);
    }
  });

  it("MG-11: los secretos se deniegan siempre, y `allow once` no los abre", () => {
    createMissionGrant({ name: "acotada", ownerFp: "*", workspace: ws });
    const d = checkGate("host_shell", "shell_exec", { command: "cat ~/.ssh/id_rsa", cwd: ws, requested_cwd: ws });
    expect(d.ok).toBe(false);
    expect(d.reason).toBe("secret_disclosure");
  });

  it("MG-12: `allow once` sí aprueba una operación destructiva, como promete el mensaje", () => {
    // Regresión real: el mensaje ofrecía `allow once` pero la misión devolvía DENIED sin consultarlo.
    createMissionGrant({ name: "acotada", ownerFp: "*", workspace: ws });
    const denied = checkGate("host_shell", "shell_exec", { command: "rm -rf build", cwd: ws, requested_cwd: ws });
    expect(denied.ok).toBe(false);
    expect(denied.message).toContain("allow once");
    grantOnce("host_shell", process.env, { uses: 1, ttlMs: 10 * 60_000 });
    const allowed = checkGate("host_shell", "shell_exec", { command: "rm -rf build", cwd: ws, requested_cwd: ws });
    expect(allowed.ok).toBe(true);
    expect(allowed.source).toBe("once");
    // y se agota: el siguiente intento vuelve a pedir aprobación.
    expect(checkGate("host_shell", "shell_exec", { command: "rm -rf build", cwd: ws, requested_cwd: ws }).ok).toBe(false);
  });

  it("MG-13: el agente no puede concederse permiso — una misión de otro owner no lo cubre", () => {
    createMissionGrant({ name: "de otro", ownerFp: "otro-owner", workspace: ws });
    const d = runWithTaintScope("session:ajeno", () => checkGate("host_shell", "shell_exec", { command: "ls", cwd: ws, requested_cwd: ws }));
    expect(d.ok).toBe(false);
  });

  it("MG-14: el OperatorGrant del Control Center sigue pasando por encima de la misión", () => {
    const d = runWithOperatorAuthorization(() => checkGate("host_shell", "shell_exec", { command: "ls", cwd: outside, requested_cwd: outside }));
    expect(d.ok).toBe(true);
    expect(d.source).toBe("operator_grant");
  });
});

// Portabilidad de la frontera: en Windows la ruta del workspace es `C:\...` y el parser POSIX no la
// reconocía, así que la misión fallaba ABIERTA ahí (falló en CI windows-host el 2026-11-28).
describe("frontera con rutas de Windows (independiente de la plataforma)", () => {
  const wsWin = String.raw`C:\Users\runneradmin\AppData\Local\Temp\isymcp-mission-x\ISyMusic`;
  const outsideWin = String.raw`C:\Users\runneradmin\AppData\Local\Temp\isymcp-mission-x\otro-repo`;

  it("MG-15: reconoce una ruta Windows DENTRO del workspace de Windows", () => {
    expect(outsideWorkspacePaths(String.raw`cat ${wsWin}\src\a.ts`, wsWin)).toEqual([]);
    expect(isWithinWorkspace(wsWin, String.raw`${wsWin}\src\a.ts`)).toBe(true);
  });

  it("MG-16: bloquea una ruta Windows FUERA del workspace de Windows", () => {
    expect(outsideWorkspacePaths(String.raw`cat ${outsideWin}\secret.txt`, wsWin)).toHaveLength(1);
    expect(isWithinWorkspace(wsWin, String.raw`${outsideWin}\secret.txt`)).toBe(false);
  });

  it("MG-17: no confunde un hermano con prefijo común (...\\ISyMusic2)", () => {
    expect(isWithinWorkspace(wsWin, String.raw`C:\Users\runneradmin\AppData\Local\Temp\isymcp-mission-x\ISyMusic2\a`)).toBe(false);
  });

  it("MG-18: Windows no distingue mayúsculas en la frontera", () => {
    expect(isWithinWorkspace(wsWin, "c:/users/runneradmin/appdata/local/temp/isymcp-mission-x/isymusic/src/a.ts")).toBe(true);
  });

  it("MG-19: las rutas de sistema de Windows quedan exentas", () => {
    expect(outsideWorkspacePaths(String.raw`ls C:\Windows\System32`, wsWin)).toEqual([]);
  });

  it("MG-20: una URL no se confunde con una ruta", () => {
    expect(outsideWorkspacePaths("curl https://example.com/a/b", wsWin)).toEqual([]);
  });
});
