// tests/duet-cli.test.ts — `isymcp duet`: duración, límites y ayuda (sin levantar servidor ni túnel).
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDuetHours, tunnelLogExpired } from "../src/cli/commands/duet";
import { findCliModule } from "../src/cli/module";

const CLI = join(import.meta.dir, "..", "src", "isymcp.ts");

function runCli(args: string[], env: Record<string, string>) {
  const r = Bun.spawnSync([process.execPath, "run", CLI, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: `${r.stdout.toString()}${r.stderr.toString()}` };
}

describe("isymcp duet", () => {
  it("DU-01: duraciones", () => {
    expect(parseDuetHours(undefined)).toBe(2);
    expect(parseDuetHours("2h")).toBe(2);
    expect(parseDuetHours("90m")).toBe(1.5);
    expect(parseDuetHours("1.5")).toBe(1.5);
    expect(parseDuetHours("nada")).toBeNull();
    expect(parseDuetHours("0")).toBeNull();
    expect(parseDuetHours("-1")).toBeNull();
  });

  it("DU-02: registrado como módulo", () => {
    expect(findCliModule("duet")?.names).toContain("duet");
  });

  it("DU-03: rechaza >24h y duraciones inválidas antes de arrancar nada", () => {
    const state = mkdtempSync(join(tmpdir(), "duet-cli-"));
    try {
      const env = { ISYMCP_DUET_STATE: state, ISYMCP_DUET_PORT: "1" };
      const big = runCli(["duet", "on", "30h"], env);
      expect(big.code).toBe(2);
      expect(big.out).toContain("máximo 24h");
      const bad = runCli(["duet", "on", "pronto"], env);
      expect(bad.code).toBe(2);
      expect(bad.out).toContain("duración no válida");
      const unknown = runCli(["duet", "nonsense"], env);
      expect(unknown.code).toBe(2);
      const help = runCli(["duet"], env);
      expect(help.code).toBe(0);
      expect(help.out).toContain("isymcp duet on [2h]");
      expect(help.out).toContain("isymcp duet yolo on|off|status");
      expect(help.out).toContain("isymcp duet reload");
      const yoloStatus = runCli(["duet", "yolo", "status"], env);
      expect(yoloStatus.code).toBe(0);
      expect(yoloStatus.out).toContain("modo yolo: apagado");
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  }, 30000);

  it("DU-04: detecta túnel rápido caducado en Cloudflare", () => {
    expect(tunnelLogExpired("INF Registered tunnel connection connIndex=0")).toBe(false);
    expect(tunnelLogExpired('ERR Register tunnel error from server side error="Unauthorized: Tunnel not found"')).toBe(true);
  });
});
