// tests/tunnel-exclusivity.test.ts — G7: un tunnel_id tiene UN propietario efectivo.
// Dos processes sobre el mismo tunnel_id se reparten los requests del control plane; la petición
// puede caer en un backend distinto del que anunció el catálogo y aparece "Tool not found".
import { describe, expect, it } from "bun:test";
import { backendRootOf, splitTunnelOwnership, liveTunnelProcesses, type TunnelProcess } from "../src/tunnel-routing";

const proc = (pid: number, ageSeconds: number, profile = "isymcp-native-media"): TunnelProcess =>
  ({ pid, ppid: 1, ageSeconds, profile });

describe("propietario único del tunnel", () => {
  it("TE-01: con un solo proceso no hay duplicados", () => {
    const { keep, duplicates } = splitTunnelOwnership([proc(100, 50_000)]);
    expect(keep.map((p) => p.pid)).toEqual([100]);
    expect(duplicates).toEqual([]);
  });

  it("TE-02: con dos, se conserva el MÁS ANTIGUO y se marca el recién arrancado", () => {
    // Caso real del 2026-11-28: 1397694 (04:36) vs 722477 (21:36) sobre tunnel_6acaaf6b…
    const { keep, duplicates } = splitTunnelOwnership([proc(1397694, 121_800), proc(722477, 60_556)]);
    expect(keep.map((p) => p.pid)).toEqual([1397694]);
    expect(duplicates.map((p) => p.pid)).toEqual([722477]);
  });

  it("TE-03: no depende del orden de entrada (ordena por antigüedad, no por PID)", () => {
    const older = splitTunnelOwnership([proc(500, 10), proc(900, 5_000)]);
    expect(older.keep.map((p) => p.pid)).toEqual([900]);
    const newer = splitTunnelOwnership([proc(900, 5_000), proc(500, 10)]);
    expect(newer.keep.map((p) => p.pid)).toEqual([900]);
  });

  it("TE-04: tres o más — solo sobrevive uno", () => {
    const { keep, duplicates } = splitTunnelOwnership([proc(1, 900), proc(2, 800), proc(3, 700)]);
    expect(keep).toHaveLength(1);
    expect(duplicates).toHaveLength(2);
    expect(keep[0]!.pid).toBe(1);
  });

  it("TE-05: lista vacía no rompe", () => {
    expect(splitTunnelOwnership([])).toEqual({ keep: [], duplicates: [] });
  });

  it("TE-06: liveTunnelProcesses lee /proc y no inventa procesos cuando no hay ninguno", () => {
    const found = liveTunnelProcesses();
    expect(Array.isArray(found)).toBe(true);
    for (const p of found) {
      expect(p.pid).toBeGreaterThan(0);
      expect(p.ageSeconds).toBeGreaterThanOrEqual(0);
    }
    // La lista debe estar ordenada del más antiguo al más nuevo (criterio del propietario).
    for (let i = 1; i < found.length; i++) {
      expect(found[i - 1]!.ageSeconds).toBeGreaterThanOrEqual(found[i]!.ageSeconds);
    }
  });
});

describe("propietario = el túnel que sirve el código de esta CLI", () => {
  const at = (pid: number, age: number, backendRoot?: string): TunnelProcess => ({ ...proc(pid, age), ...(backendRoot ? { backendRoot } : {}) });
  it("TE-07: un túnel viejo con otro checkout no gana al nuevo con el checkout actual (2026-12-02)", () => {
    const { keep, duplicates } = splitTunnelOwnership([at(49511, 33_000, "/old/ISyMCP"), at(1384367, 7_000, "/cur")], "/cur");
    expect(keep.map((p) => p.pid)).toEqual([1384367]);
    expect(duplicates.map((p) => p.pid)).toEqual([49511]);
  });
  it("TE-08: si ninguno o varios sirven el checkout actual, se vuelve a la regla del más antiguo", () => {
    expect(splitTunnelOwnership([at(1, 900, "/a"), at(2, 100, "/b")], "/cur").keep[0]!.pid).toBe(1);
    expect(splitTunnelOwnership([at(1, 900, "/cur"), at(2, 100, "/cur")], "/cur").keep[0]!.pid).toBe(1);
  });
  it("TE-09: backendRootOf lee el checkout del argv de bun run …/src/mcp/main.ts", () => {
    expect(backendRootOf(["bun", "run", "/srv/checkouts/ISyMCP Git/ISyMCP/src/mcp/main.ts", "--contract", "native"].join("\0"))).toBe("/srv/checkouts/ISyMCP Git/ISyMCP");
    expect(backendRootOf(["bun", "run", "/x/src/mcp/media.ts"].join("\0"))).toBeNull();
  });
});
