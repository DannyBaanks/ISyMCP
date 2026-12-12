// A root-owned flag is read on every operation, so revocation does not require
// restarting the MCP. The flag belongs to a Unix UID, not to an MCP client.
import { lstatSync } from "node:fs";
import { join } from "node:path";

export const ADMIN_DIR = "/var/lib/isymcp-admin";
/** `isymcp admin on` (interactive) and `isymcp admin dot` (persistent, survives reboots). */
export const ADMIN_LABEL = "isymcp-admin";
export const ADMIN_DOT_LABEL = "isymcp-admin-dot";
export const ADMIN_LABELS: readonly string[] = [ADMIN_LABEL, ADMIN_DOT_LABEL];
export function isAdminLabel(label: string | undefined): boolean {
  return !!label && ADMIN_LABELS.includes(label);
}

export function adminMarker(uid: number): string {
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error("invalid uid");
  return join(ADMIN_DIR, `uid-${uid}`);
}

type FileInfo = { uid: number; mode: number; isDirectory(): boolean; isFile(): boolean };
export function trustedAdminMarker(dir: FileInfo, marker: FileInfo): boolean {
  return dir.isDirectory() && marker.isFile() && dir.uid === 0 && marker.uid === 0 &&
    (dir.mode & 0o022) === 0 && (marker.mode & 0o022) === 0;
}

/** Kill switch that can only turn admin OFF (never on): the test suite sets it so a real root
 * marker on the developer's host does not open every gate under test. */
export const ADMIN_FORCE_OFF_ENV = "ISYMCP_ADMIN_FORCE_OFF";

export function adminEnabled(): boolean {
  if (process.env[ADMIN_FORCE_OFF_ENV] === "1") return false;
  if (process.platform !== "linux" || typeof process.getuid !== "function") return false;
  try {
    return trustedAdminMarker(lstatSync(ADMIN_DIR), lstatSync(adminMarker(process.getuid())));
  } catch {
    return false;
  }
}
