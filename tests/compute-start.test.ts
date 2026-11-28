import { describe, expect, test } from "bun:test";
import { computeStart, formatComputeStart, parseComputeStartArgs, type ComputeStartDeps } from "../src/link/compute-start";
import type { LinkPeer } from "../src/link/crypto";

function peer(officeId: string, name: string, compute = false): LinkPeer {
  return {
    office_id: officeId,
    name,
    sign_pub: `sign-${officeId}`,
    box_pub: `box-${officeId}`,
    addresses: ["127.0.0.1:47831"],
    paired_at: "2026-11-27T00:00:00.000Z",
    authority: { office: true, compute },
  };
}

function makeDeps(overrides: Partial<ComputeStartDeps> = {}) {
  const peers: Record<string, LinkPeer> = {
    a: peer("aaa111", "isymcp-dannyisyco"),
    b: peer("bbb222", "otro-peer"),
  };
  const granted: string[] = [];
  const tunnelCalls: string[] = [];
  const deps: ComputeStartDeps = {
    listPeers: () => peers,
    selfName: () => "isymcp-danny",
    tunnelState: () => ({ ready: true, state: "ready" }),
    tunnelConnect: () => { tunnelCalls.push("connect"); },
    tunnelStop: () => { tunnelCalls.push("stop"); },
    linkUp: async () => true,
    startLink: async () => ({ pid: 4242 }),
    setCompute: (officeId) => {
      granted.push(officeId);
      return { peer: { ...peers[officeId]!, authority: { office: true, compute: true } } };
    },
    probeStatus: async () => ({ ok: true, latency_ms: 22, remote_compute: true }),
    serveAttempts: 2,
    serveDelayMs: 0,
    ...overrides,
  };
  return { deps, peers, granted, tunnelCalls };
}

describe("isymcp link compute start", () => {
  test("parsea opciones y el peer posicional sin confundir flags", () => {
    expect(parseComputeStartArgs([])).toEqual({
      peerQuery: null, port: 47831, noTunnel: false, noServe: false, noProbe: false,
    });
    const parsed = parseComputeStartArgs(["dannyisyco", "--port", "47832", "--no-tunnel", "--no-probe"]);
    expect(parsed.peerQuery).toBe("dannyisyco");
    expect(parsed.port).toBe(47832);
    expect(parsed.noTunnel).toBe(true);
    expect(parsed.noProbe).toBe(true);
  });

  test("un solo arranque concede compute a todos los peers y deja túnel y serve listos", async () => {
    const { deps, granted } = makeDeps();
    const report = await computeStart({ args: [], dir: "/tmp/link", deps });

    expect(report.ok).toBe(true);
    expect(report.tunnel).toEqual({ skipped: false, ready: true, state: "ready", restarted: false });
    expect(report.serve.listening).toBe(true);
    expect(report.peers).toHaveLength(2);
    expect(granted).toEqual(["aaa111", "bbb222"]);
    expect(report.peers.every((p) => p.authority.compute)).toBe(true);
  });

  test("recupera un túnel en estado starting con pid huérfano", async () => {
    const states = [
      { ready: false, state: "starting" },
      { ready: false, state: "starting" },
      { ready: true, state: "ready" },
    ];
    const { deps, tunnelCalls } = makeDeps({
      tunnelState: () => states.shift() ?? { ready: true, state: "ready" },
    });
    const report = await computeStart({ args: [], dir: "/tmp/link", deps });

    expect(tunnelCalls).toEqual(["connect", "stop", "connect"]);
    expect(report.tunnel.restarted).toBe(true);
    expect(report.tunnel.ready).toBe(true);
    expect(report.ok).toBe(true);
  });

  test("con peer explícito y flags, solo toca ese peer y omite servicios", async () => {
    const { deps, granted, tunnelCalls } = makeDeps();
    const report = await computeStart({
      args: ["dannyisyco", "--no-tunnel", "--no-serve", "--no-probe", "--json"],
      dir: "/tmp/link",
      deps,
    });

    expect(granted).toEqual(["aaa111"]);
    expect(tunnelCalls).toEqual([]);
    expect(report.tunnel.skipped).toBe(true);
    expect(report.serve.skipped).toBe(true);
    expect(report.peers[0]!.probe).toBeUndefined();
    expect(formatComputeStart(report, true)).toContain('"office_id": "aaa111"');
  });

  test("avisa cuando el remoto ve compute=false sin dar el permiso por buena", async () => {
    const { deps } = makeDeps({
      probeStatus: async () => ({ ok: true, latency_ms: 11, remote_compute: false }),
    });
    const report = await computeStart({ args: [], dir: "/tmp/link", deps });

    expect(report.ok).toBe(true);
    expect(report.notes.some((n) => n.includes("isymcp link compute allow isymcp-danny"))).toBe(true);
    expect(formatComputeStart(report)).toContain("compute=false");
  });

  test("falla cerrado si no hay peers o el serve no levanta", async () => {
    const empty = makeDeps({ listPeers: () => ({}) });
    const noServe = makeDeps({ linkUp: async () => false, startLink: async () => null });

    const a = await computeStart({ args: [], dir: "/tmp/link", deps: empty.deps });
    const b = await computeStart({ args: [], dir: "/tmp/link", deps: noServe.deps });

    expect(a.ok).toBe(false);
    expect(a.notes.some((n) => n.includes("no hay peers emparejados"))).toBe(true);
    expect(b.ok).toBe(false);
    expect(b.notes.some((n) => n.includes("link serve no responde"))).toBe(true);
  });
});
