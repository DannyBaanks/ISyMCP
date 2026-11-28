// src/link/compute-start.ts — Orquestación idempotente de `isymcp link compute start`.
//
// Un solo comando deja lista la máquina para cómputo remoto: túnel, `link serve`,
// permiso compute hacia los peers y una sonda al otro lado. La autoridad sigue
// siendo fail-closed: esto solo concede desde AQUÍ; la Dirección inversa tiene
// que concederla el operador remoto (se reporta como nota, nunca se asume).
import { DEFAULT_PORT, type LinkPeer } from "./crypto";
import { findPeer } from "./store";
import { peerAuthority } from "./authority";

export interface ComputeStartDeps {
  listPeers(): Record<string, LinkPeer>;
  selfName(): string;
  tunnelState(): { ready: boolean; state: string };
  tunnelConnect(): void;
  tunnelStop(): void;
  linkUp(port: number, dir: string): Promise<boolean>;
  startLink(port: number, dir: string): Promise<{ pid: number } | null>;
  setCompute(officeId: string, dir: string): { peer: LinkPeer } | null;
  probeStatus(officeId: string, dir: string): Promise<ProbeResult>;
  /** Solo para pruebas: sondeo corto del serve en vez de 20 × 250 ms. */
  serveAttempts?: number;
  serveDelayMs?: number;
}

export interface ProbeResult {
  ok: boolean;
  latency_ms?: number;
  remote_compute?: boolean;
  error?: string;
}

export interface ComputeStartArgs {
  peerQuery: string | null;
  port: number;
  noTunnel: boolean;
  noServe: boolean;
  noProbe: boolean;
}

export interface PeerStartResult {
  name: string;
  office_id: string;
  allowed: boolean;
  authority: { office: boolean; compute: boolean };
  probe?: ProbeResult;
}

export interface ComputeStartReport {
  ok: boolean;
  self: string;
  tunnel: { skipped: boolean; ready: boolean; state: string; restarted: boolean };
  serve: { skipped: boolean; listening: boolean; pid: number | null; port: number; started: boolean };
  peers: PeerStartResult[];
  notes: string[];
}

function valueOf(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

export function parseComputeStartArgs(args: string[]): ComputeStartArgs {
  const positional = args.filter((arg, i) => {
    if (arg.startsWith("-")) return false;
    const prev = args[i - 1];
    return prev !== "--port" && prev !== "--dir";
  });
  const portRaw = valueOf(args, "--port");
  const port = portRaw ? Number(portRaw) : DEFAULT_PORT;
  return {
    peerQuery: positional[0] ?? null,
    port: Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT,
    noTunnel: args.includes("--no-tunnel"),
    noServe: args.includes("--no-serve"),
    noProbe: args.includes("--no-probe"),
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function computeStart(opts: {
  args: string[];
  dir: string;
  deps: ComputeStartDeps;
}): Promise<ComputeStartReport> {
  const { dir, deps } = opts;
  const args = parseComputeStartArgs(opts.args);
  const self = deps.selfName() || "este peer";
  const notes: string[] = [];

  const tunnels: ComputeStartReport["tunnel"] = {
    skipped: args.noTunnel, ready: false, state: "omitido", restarted: false,
  };
  if (!args.noTunnel) {
    let state = deps.tunnelState();
    if (!state.ready) {
      // Un túnel caído deja `state=starting` con un pid huérfano: el primer
      // connect falla con already_running. Reintentar tras stop lo recupera.
      deps.tunnelConnect();
      state = deps.tunnelState();
    }
    if (!state.ready && state.state !== "no instalado") {
      try {
        deps.tunnelStop();
      } catch (error) {
        notes.push(`no se pudo limpiar el túnel: ${error instanceof Error ? error.message : String(error)}`);
      }
      deps.tunnelConnect();
      state = deps.tunnelState();
      tunnels.restarted = true;
    }
    tunnels.ready = state.ready;
    tunnels.state = state.state;
    if (!state.ready) notes.push(`túnel no listo (${state.state}); revisa isymcp tunnel connect`);
  }

  const serve: ComputeStartReport["serve"] = {
    skipped: args.noServe, listening: false, pid: null, port: args.port, started: false,
  };
  if (!args.noServe) {
    let listening = await deps.linkUp(args.port, dir);
    let started: { pid: number } | null = null;
    if (!listening) {
      started = await deps.startLink(args.port, dir);
      serve.started = true;
      const attempts = deps.serveAttempts ?? 20;
      const delay = deps.serveDelayMs ?? 250;
      for (let i = 0; i < attempts && !listening; i++) {
        if (delay > 0) await sleep(delay);
        listening = await deps.linkUp(args.port, dir);
      }
    }
    serve.listening = listening;
    serve.pid = started?.pid ?? null;
    if (!listening) notes.push(`link serve no responde en :${args.port}; mira ${dir}/link.log`);
  }

  const peerMap = deps.listPeers();
  const all = Object.values(peerMap);
  const hit = args.peerQuery ? findPeer(args.peerQuery, peerMap) : null;
  const targets = args.peerQuery ? (hit ? [hit] : []) : all;
  if (!targets.length) {
    notes.push(args.peerQuery
      ? `peer no encontrado: ${args.peerQuery}`
      : "no hay peers emparejados; corre isymcp link discover / isymcp link pair <ip> --accept");
  }

  const peers: PeerStartResult[] = [];
  for (const peer of targets) {
    const updated = deps.setCompute(peer.office_id, dir);
    const authority = peerAuthority(updated?.peer ?? peer);
    const probe = args.noProbe ? undefined : await deps.probeStatus(peer.office_id, dir);
    peers.push({
      name: peer.name,
      office_id: peer.office_id,
      allowed: Boolean(updated),
      authority,
      ...(probe ? { probe } : {}),
    });
    if (!updated) notes.push(`no se pudo conceder compute a ${peer.name}`);
    if (probe && !probe.ok) notes.push(`${peer.name} no contestó: ${probe.error ?? "sin respuesta"}`);
    if (probe?.ok && probe.remote_compute === false) {
      notes.push(`${peer.name} ve a ${self} con compute=false; ejecuta allí: isymcp link compute allow ${self}`);
    }
  }

  const ok =
    targets.length > 0 &&
    peers.every((p) => p.allowed) &&
    (args.noTunnel || tunnels.ready) &&
    (args.noServe || serve.listening);

  return { ok, self, tunnel: tunnels, serve, peers, notes };
}

export function formatComputeStart(report: ComputeStartReport, json = false): string {
  if (json) return JSON.stringify(report, null, 2);
  const lines: string[] = [];
  const t = report.tunnel;
  lines.push(t.skipped
    ? "túnel: omitido (--no-tunnel)"
    : `túnel: ready=${t.ready} state=${t.state}${t.restarted ? " (reiniciado)" : ""}`);
  const s = report.serve;
  lines.push(s.skipped
    ? "link serve: omitido (--no-serve)"
    : `link serve: listening=${s.listening} port=${s.port}${s.pid ? ` pid=${s.pid}` : ""}${s.started ? " (iniciado)" : ""}`);
  for (const p of report.peers) {
    lines.push(`compute: ${p.name} office=${p.authority.office} compute=${p.authority.compute}`);
    if (p.probe) {
      lines.push(p.probe.ok
        ? `  remoto: ${p.probe.latency_ms ?? "?"} ms · compute=${p.probe.remote_compute}`
        : `  remoto: sin respuesta (${p.probe.error ?? "desconocido"})`);
    }
  }
  for (const note of report.notes) lines.push(`  ! ${note}`);
  lines.push(report.ok
    ? "listo: compute start OK (permiso concedido desde esta máquina)"
    : "compute start incompleto; revisa lo de arriba");
  return lines.join("\n");
}
