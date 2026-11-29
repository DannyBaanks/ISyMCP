// tests/taint-scope.test.ts — la contaminación pertenece a la SESIÓN que recibió el contenido externo.
// Gates: G1 (una lectura externa no bloquea agentes independientes), G2 (cada agente conserva su
// autoridad), G6 (identidad real, no el nombre del modelo) y la procedencia por handoff.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkGate, setPermission } from "../src/permissions";
import {
  activeTaint, clearTaint, listActiveTaints, markTainted, propagateHandoffTaint, runWithTaintScope,
  sessionTaintScope, taintPath,
} from "../src/taint";

let home: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ["CODEX_WEB_HTTP_HOME", "ISYMCP_ALLOW_HOST_SHELL", "ISYMCP_ALLOW_AGENT_SPAWN", "ISYMCP_TAINT_GATE"];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "isymcp-scope-"));
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.CODEX_WEB_HTTP_HOME = home;
  for (const k of KEYS.slice(1)) delete process.env[k];
});
afterEach(() => {
  clearTaint();
  setPermission("host_shell", false);
  setPermission("agent_spawn", false);
  delete process.env.ISYMCP_ALLOW_HOST_SHELL;
  delete process.env.ISYMCP_TAINT_GATE;
  rmSync(join(home, "grants"), { recursive: true, force: true });
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(home, { recursive: true, force: true });
});

describe("identidad del ámbito", () => {
  it("TS-01: el ámbito de un turno es el de su sesión PADRE, no el del turno efímero", () => {
    // Un turno nace y muere: usar su fp perdería la contaminación en el turno siguiente.
    expect(sessionTaintScope({ fp: "turnfp", kind: "turn", parent: "parentfp" })).toBe("session:parentfp");
    expect(sessionTaintScope({ fp: "sessfp" })).toBe("session:sessfp");
    expect(sessionTaintScope(null)).toBeUndefined();
    expect(sessionTaintScope(undefined)).toBeUndefined();
  });

  it("TS-02: un ámbito vive en su propio archivo, nunca en el taint.json global", () => {
    expect(taintPath(process.env, undefined)).toBe(join(home, "taint.json"));
    expect(taintPath(process.env, "session:abc")).toBe(join(home, "taints", "session_abc.json"));
  });
});

describe("G1/G2: aislamiento entre agentes independientes", () => {
  it("TS-03: la lectura externa de GPT no contamina a Neon (ni al revés)", () => {
    runWithTaintScope("session:gpt", () => markTainted("github.issues", "o/r"));
    expect(activeTaint(process.env, Date.now(), "session:gpt")).not.toBeNull();
    expect(activeTaint(process.env, Date.now(), "session:neon")).toBeNull();
    expect(activeTaint(process.env, Date.now(), "session:claude")).toBeNull();
  });

  it("TS-04: una consulta de GitHub no bloquea al Link Monitor, y una de medios no bloquea a Compute", () => {
    setPermission("host_shell", true);
    runWithTaintScope("session:gpt", () => markTainted("github.issues", "o/r"));
    runWithTaintScope("session:link", () => markTainted("media_transcribe", "media_x"));
    // El Link Monitor y Compute conservan su propio permiso general: su taint es suyo, no ajeno.
    const link = runWithTaintScope("session:link", () => checkGate("host_shell", "compute_run", { cwd: "/tmp" }));
    const compute = runWithTaintScope("session:compute", () => checkGate("host_shell", "compute_run", { cwd: "/tmp" }));
    // Ninguno se ve afectado por el taint del otro: cada uno conserva su permiso general.
    expect(compute.ok).toBe(true);
    expect(link.ok).toBe(true);
    // El aislamiento se demuestra donde importa: con el gate ENCENDIDO, el taint de Link frena a Link
    // pero no a Compute (su ámbito está limpio).
    process.env.ISYMCP_TAINT_GATE = "1";
    const linkGated = runWithTaintScope("session:link", () => checkGate("host_shell", "compute_run", { cwd: "/tmp" }));
    const computeGated = runWithTaintScope("session:compute", () => checkGate("host_shell", "compute_run", { cwd: "/tmp" }));
    expect(linkGated.ok).toBe(false);
    expect(linkGated.reason).toBe("tainted");
    expect(computeGated.ok).toBe(true);
    delete process.env.ISYMCP_TAINT_GATE;
  });

  it("TS-05: una reconexión de la misma sesión conserva su contaminación", () => {
    runWithTaintScope("session:gpt", () => markTainted("github.issues", "o/r"));
    // Reconectar = nuevo turno/proceso sobre la MISMA sesión estable.
    const again = activeTaint(process.env, Date.now(), sessionTaintScope({ fp: "turn2", kind: "turn", parent: "gpt" }));
    expect(again).not.toBeNull();
  });

  it("TS-06: listActiveTaints ve todos los ámbitos, y el legado global se etiqueta como global", () => {
    markTainted("github.issues", "legacy"); // sin ámbito → archivo global heredado
    runWithTaintScope("session:gpt", () => markTainted("github.issues", "o/r"));
    const all = listActiveTaints();
    const scopes = all.map((e) => e.scope).sort();
    expect(scopes).toContain("session:gpt");
    expect(scopes).toContain("global");
  });

  it("TS-07: clearTaint() sin ámbito limpia todo; con ámbito solo el suyo", () => {
    runWithTaintScope("session:a", () => markTainted("github.issues", "a"));
    runWithTaintScope("session:b", () => markTainted("github.issues", "b"));
    expect(clearTaint(process.env, "session:a")).toBe(true);
    expect(activeTaint(process.env, Date.now(), "session:a")).toBeNull();
    expect(activeTaint(process.env, Date.now(), "session:b")).not.toBeNull();
    expect(clearTaint()).toBe(true);
    expect(listActiveTaints()).toHaveLength(0);
  });
});

describe("procedencia por handoff", () => {
  it("TS-08: una sesión que recibe contenido contaminado por handoff conserva esa procedencia", () => {
    runWithTaintScope("session:gpt", () => markTainted("github.issues", "o/r"));
    expect(activeTaint(process.env, Date.now(), "session:receptor")).toBeNull();
    expect(propagateHandoffTaint("session:gpt", "session:receptor", "handoff a0fb7f35")).toBe(true);
    const received = activeTaint(process.env, Date.now(), "session:receptor");
    expect(received).not.toBeNull();
    expect(received!.sources.map((s) => s.tool)).toContain("handoff");
  });

  it("TS-09: propagar desde una sesión limpia no inventa contaminación", () => {
    expect(propagateHandoffTaint("session:limpia", "session:otra")).toBe(false);
    expect(activeTaint(process.env, Date.now(), "session:otra")).toBeNull();
  });
});
