// tests/duet-cli.test.ts — `isymcp duet`: duración, límites y ayuda (sin levantar servidor ni túnel).
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashIndex, loadKeyStore, newDuetKey, parseDuetHours, saveKeyStore, sha256hex, tunnelLogExpired } from "../src/cli/commands/duet";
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
    // Log disperso con bytes NUL y líneas viejas de cierre escritas al final por un proceso previo.
    const sparse =
      'ERR Connection terminated error="control stream error: Unauthorized: Tunnel not found"\n' +
      "\0".repeat(16384) +
      "INF Tunnel server stopped\nINF Metrics server stopped\n";
    expect(tunnelLogExpired(sparse)).toBe(true);
    // Si hubo reconexión exitosa después de un error viejo, no está caducado.
    expect(
      tunnelLogExpired(
        'ERR Register tunnel error from server side error="Unauthorized: Tunnel not found"\nINF Registered tunnel connection connIndex=0\n',
      ),
    ).toBe(false);
  });

  it("DU-05: keystore root + índice de hashes sin secretos", () => {
    const dir = mkdtempSync(join(tmpdir(), "duet-keys-"));
    const path = join(dir, "keys.json");
    try {
      expect(loadKeyStore(path).keys).toEqual([]);
      const store = loadKeyStore(path);
      const k = newDuetKey("default");
      expect(k.key.startsWith("duet_")).toBe(true);
      expect(k.hash).toBe(sha256hex(k.key));
      expect(k.revoked).toBeNull();
      store.keys.push(k);
      saveKeyStore(path, store);

      const back = loadKeyStore(path);
      expect(back.keys).toHaveLength(1);
      expect(back.keys[0]!.key).toBe(k.key);
      if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);

      const idx = JSON.parse(hashIndex(back));
      expect(idx.keys[k.id].hash).toBe(k.hash);
      expect(idx.keys[k.id].active).toBe(true);
      expect(JSON.stringify(idx)).not.toContain(k.key); // el servidor nunca recibe la key en claro

      back.keys[0]!.revoked = 1797296000;
      expect(JSON.parse(hashIndex(back)).keys[k.id].active).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("DU-06: duet key exige root, key status no", () => {
    const state = mkdtempSync(join(tmpdir(), "duet-keycli-"));
    try {
      const env = { ISYMCP_DUET_STATE: state, ISYMCP_DUET_KEYSTORE: join(state, "keys.json") };
      const help = runCli(["duet"], { ...env, ISYMCP_DUET_PORT: "1" });
      expect(help.out).toContain("isymcp duet key");
      const status = runCli(["duet", "key", "status"], env);
      expect(status.code).toBe(0);
      expect(status.out).toContain("0 activa");
      if (process.getuid?.() === 0) return; // bajo root no hay gate que probar
      for (const sub of [["key"], ["key", "list"], ["key", "new"]]) {
        const r = runCli(["duet", ...sub], env);
        expect(r.code).toBe(2);
        expect(r.out).toContain("sudo isymcp duet key");
      }
      expect(runCli(["duet", "key", "nonsense"], env).out).toContain("sudo isymcp duet key");
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  }, 30000);
});
