import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("interactive admin requires successful sudo and revokes its sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "isymcp-admin-cli-"));
  const marker = join(dir, "marker");
  const sudo = join(dir, "sudo");
  writeFileSync(sudo, `#!/bin/sh
case "$1" in
  -k) exit 0 ;;
  -v) [ "$FAKE_SUDO_FAIL" != 1 ]; exit $? ;;
  /usr/bin/install) [ "$2" = -d ] || : > "$FAKE_ADMIN_MARKER" ;;
  /usr/bin/unlink) /usr/bin/unlink "$FAKE_ADMIN_MARKER" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, CODEX_WEB_HTTP_HOME: dir, FAKE_ADMIN_MARKER: marker, FAKE_ADMIN_DIR: dir };
  const command = (state: string, fail = false) => Bun.spawnSync(["script", "-q", "-e", "-c", `${process.execPath} --preload ./tests/fixtures/admin-cli-preload.ts ./tests/fixtures/admin-cli-run.ts ${state}`, "/dev/null"], {
    cwd: process.cwd(), env: { ...env, FAKE_SUDO_FAIL: fail ? "1" : "0" }, stdout: "pipe", stderr: "pipe",
  });
  expect(command("on", true).exitCode).not.toBe(0);
  expect(existsSync(marker)).toBe(false);
  expect(command("on").exitCode).toBe(0);
  expect(existsSync(marker)).toBe(true);
  const legacy = JSON.parse(readFileSync(join(dir, "permissions.json"), "utf8"));
  expect(legacy.host_shell).toBe(true);
  expect(legacy.agent_spawn).toBe(true);
  expect(legacy.host_shell_until).toBeUndefined();
  expect(JSON.parse(readFileSync(join(dir, "codex-sessions.json"), "utf8")).sessions.filter((s: { label: string }) => s.label === "isymcp-admin")).toHaveLength(1);
  expect(command("off").exitCode).toBe(0);
  expect(existsSync(marker)).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, "permissions.json"), "utf8")).host_shell).toBeUndefined();
  expect(JSON.parse(readFileSync(join(dir, "codex-sessions.json"), "utf8")).sessions.filter((s: { label: string }) => s.label === "isymcp-admin")).toHaveLength(0);
});
