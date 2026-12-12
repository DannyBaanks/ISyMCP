// Older, already-running MCP processes read permissions.json but do not know
// about the root-owned admin marker. Mirror its two host capabilities there.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { bridgeHome } from "../codex-sessions";
import { permissionsPath } from "../permissions";

type Env = Record<string, string | undefined>;
type Values = Record<string, unknown>;
const keys = ["host_shell", "host_shell_until", "agent_spawn", "agent_spawn_until"] as const;
type Snapshot = { version: 1; active: boolean; values: Values };

function readObject(path: string): Values {
  if (!existsSync(path)) return {};
  const obj = JSON.parse(readFileSync(path, "utf8"));
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error(`archivo de permisos inválido: ${path}`);
  return obj;
}
function writeObject(path: string, obj: Values): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
}
function snapshotPath(env: Env): string { return join(bridgeHome(env), "admin-legacy-permissions.json"); }
function snapshot(env: Env): Snapshot | null {
  const obj = readObject(snapshotPath(env));
  if (!Object.keys(obj).length) return null;
  if (obj.version !== 1 || typeof obj.active !== "boolean" || !obj.values || typeof obj.values !== "object" || Array.isArray(obj.values)) {
    throw new Error("respaldo de permisos admin inválido");
  }
  return obj as unknown as Snapshot;
}

export function syncLegacyPermissions(env: Env = process.env): void {
  const path = permissionsPath(env);
  const current = readObject(path);
  const previous = snapshot(env);
  if (!previous?.active) {
    const values: Values = {};
    for (const key of keys) if (Object.hasOwn(current, key)) values[key] = current[key];
    writeObject(snapshotPath(env), { version: 1, active: true, values });
  }
  current.host_shell = true;
  current.agent_spawn = true;
  delete current.host_shell_until;
  delete current.agent_spawn_until;
  current.updated_at = new Date().toISOString();
  writeObject(path, current);
}

export function restoreLegacyPermissions(env: Env = process.env): void {
  const previous = snapshot(env);
  if (!previous?.active) return;
  const path = permissionsPath(env);
  const current = readObject(path);
  for (const cap of ["host_shell", "agent_spawn"] as const) {
    const until = `${cap}_until`;
    // Do not overwrite a later explicit change to a bounded/off grant.
    if (current[cap] !== true || Object.hasOwn(current, until)) continue;
    for (const key of [cap, until]) {
      if (Object.hasOwn(previous.values, key)) current[key] = previous.values[key];
      else delete current[key];
    }
  }
  current.updated_at = new Date().toISOString();
  writeObject(path, current);
  writeObject(snapshotPath(env), { ...previous, active: false });
}
