import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Un proceso `tunnel-client` vivo, con lo mínimo para decidir cuál conservar. */
export interface TunnelProcess {
  pid: number;
  ppid: number;
  /** Segundos desde el arranque; el más antiguo suele ser el servicio legítimo. */
  ageSeconds: number;
  /** Perfil con el que corre (`--profile`), si se puede leer. */
  profile?: string;
  /** Checkout cuyo `src/mcp/main.ts` sirve este túnel (hijo directo), si se puede leer. */
  backendRoot?: string;
}

/** Checkout de ISyMCP que sirve un tunnel-client: su hijo `bun run <root>/src/mcp/main.ts`
 * (directo o vía el lanzador isymcp-mcp, que hace exec). null si no se puede leer. */
export function backendRootOf(cmdline: string): string | null {
  for (const arg of cmdline.split("\0")) {
    const m = /^(.*)\/src\/mcp\/main\.ts$/.exec(arg);
    if (m) return m[1]!;
  }
  return null;
}

/** Un solo resolutor del binario gestionado. ISYMCP_TUNNEL_CLIENT_BIN permite
 * demostrar el ciclo con un cliente falso, igual que ISYMCP_CODEX_CLI_BIN; afecta
 * solo a resolver/ejecutar — install-tunnel.ts sigue escribiendo la ruta gestionada.
 */
export function tunnelClientPath(home: string): string {
  return process.env.ISYMCP_TUNNEL_CLIENT_BIN?.trim()
    || join(home, "bin", process.platform === "win32" ? "tunnel-client.exe" : "tunnel-client");
}

export function configuredTunnelAlias(home: string, override?: string): string {
  const path = join(home, "tunnel.json");
  const saved = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const alias = override ?? saved.alias ?? "codex-web-http";
  if (typeof alias !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(alias)) throw new Error("tunnel_alias_invalid");
  return alias;
}

/** A shared remote ID cannot safely identify which local backend an operator
 * meant. Never connect/stop through a stale alias that belongs to another app.
 */
/**
 * Procesos `tunnel-client` vivos ahora mismo, leídos de /proc.
 *
 * Dos clientes sobre el MISMO `tunnel_id` se reparten los requests del control plane y producen
 * fallos intermitentes del tipo "Tool not found": la petición cae en un backend distinto del que
 * anunció el catálogo. Por eso la unicidad es una garantía, no una recomendación.
 */
export function liveTunnelProcesses(procRoot = "/proc"): TunnelProcess[] {
  if (!existsSync(procRoot)) return [];
  const uptimeSeconds = Number((readFileSync(join(procRoot, "uptime"), "utf8").split(" ")[0] ?? "0").trim());
  const out: TunnelProcess[] = [];
  const backends = new Map<number, string>();
  for (const entry of readdirSync(procRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    let cmdline: string;
    try {
      const raw = readFileSync(join(procRoot, entry, "cmdline"), "utf8");
      const root = raw.includes("/src/mcp/main.ts") ? backendRootOf(raw) : null;
      if (root) {
        const stat = readFileSync(join(procRoot, entry, "stat"), "utf8");
        backends.set(Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1] ?? "0"), root);
      }
      cmdline = raw.replaceAll("\0", " ").trim();
    } catch {
      continue;
    }
    if (!cmdline || !/(^|\/)tunnel-client(\s|$)/.test(cmdline)) continue;
    // Ignora a quien solo menciona el binario como argumento (tests, editores).
    const argv0 = cmdline.split(" ")[0] ?? "";
    if (!/(^|\/)tunnel-client$/.test(argv0)) continue;
    if (/\s(runtimes|install|version|--version|-h|--help)(\s|$)/.test(cmdline)) continue;
    let ppid = 0;
    let ageSeconds = 0;
    try {
      const stat = readFileSync(join(procRoot, entry, "stat"), "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      ppid = Number(fields[1] ?? "0");
      const startTicks = Number(fields[19] ?? "0");
      const hz = 100; // USER_HZ en Linux; suficiente para ordenar antigüedad.
      ageSeconds = Math.max(0, Math.round(uptimeSeconds - startTicks / hz));
    } catch { /* sin métricas, el PID basta */ }
    const profile = /--profile\s+(\S+)/.exec(cmdline)?.[1];
    out.push({ pid: Number(entry), ppid, ageSeconds, ...(profile ? { profile } : {}) });
  }
  for (const p of out) {
    const root = backends.get(p.pid);
    if (root) p.backendRoot = root;
  }
  return out.sort((a, b) => b.ageSeconds - a.ageSeconds);
}

/**
 * Elige el único propietario legítimo de un `tunnel_id` y devuelve los duplicados.
 *
 * Criterio: se conserva el proceso MÁS ANTIGUO (el servicio que ya estaba sirviendo) y se marcan
 * como duplicados los arrancados después. No decide por nombre de modelo ni por antigüedad de la
 * sesión tmux: solo por orden real de arranque, que es lo único verificable.
 */
export function splitTunnelOwnership(processes: TunnelProcess[], currentRoot?: string): { keep: TunnelProcess[]; duplicates: TunnelProcess[] } {
  if (processes.length <= 1) return { keep: [...processes], duplicates: [] };
  // El más antiguo puede servir código viejo (visto 2026-12-02: un túnel lanzado a mano en otro tmux
  // servía ISyMCP sin admin y el nuevo, con admin, quedó como "duplicado"). Si exactamente uno sirve el
  // checkout de esta CLI, ése es el legítimo.
  const current = currentRoot ? processes.filter((p) => p.backendRoot === currentRoot) : [];
  if (current.length === 1) return { keep: current, duplicates: processes.filter((p) => p !== current[0]) };
  // Ordenar aquí y no confiar en el llamador: la decisión de a quién matar no puede depender del
  // orden en que /proc devolvió los PIDs.
  const ordered = [...processes].sort((a, b) => b.ageSeconds - a.ageSeconds || a.pid - b.pid);
  return { keep: [ordered[0]!], duplicates: ordered.slice(1) };
}

export function assertExclusiveTunnel(inventory: unknown, alias: string, tunnelId?: string): void {
  const rows = (inventory as { aliases?: unknown })?.aliases;
  if (!Array.isArray(rows)) throw new Error("tunnel_inventory_invalid: refusing a lifecycle change");
  const own = rows.find(row => row?.alias === alias);
  const id = tunnelId ?? own?.tunnel_id;
  if (typeof id !== "string" || !/^tunnel_[a-f0-9]{32}$/.test(id)) throw new Error("tunnel_identity_missing");
  const foreign = rows.filter(row => row?.alias !== alias && row?.tunnel_id === id);
  if (foreign.length) throw new Error(`tunnel_identity_shared: ${alias} shares its tunnel with ${foreign.map(row => String(row.alias)).join(
    ", ")}; configure a separate tunnel`);
}
