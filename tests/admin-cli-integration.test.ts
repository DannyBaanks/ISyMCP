import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32")("interactive admin requires successful sudo and revokes its sessions", () => {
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
  // systemd/loginctl are faked: the test records calls and never touches the operator's user manager.
  writeFileSync(join(dir, "systemctl"), `#!/bin/sh\necho "$@" >> "${dir}/systemctl.log"\ncase "$2" in is-*) echo fake;; esac\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(dir, "loginctl"), `#!/bin/sh\necho yes\n`, { mode: 0o755 });
  // dot exige el lanzador ~/.local/bin/isymcp: HOME falso con uno de mentira (CI no lo tiene).
  const home = join(dir, "home");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(join(home, ".local", "bin", "isymcp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: `${dir}:${process.env.PATH}`, CODEX_WEB_HTTP_HOME: dir, FAKE_ADMIN_MARKER: marker, FAKE_ADMIN_DIR: dir, XDG_CONFIG_HOME: dir };
  const command = (state: string, fail = false, extra = "") => Bun.spawnSync(["script", "-q", "-e", "-c", `${process.execPath} --preload ./tests/fixtures/admin-cli-preload.ts ./tests/fixtures/admin-cli-run.ts ${state} ${extra}`, "/dev/null"], {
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
  const sessions = () => JSON.parse(readFileSync(join(dir, "codex-sessions.json"), "utf8")).sessions as Array<{ label: string; token: string }>;
  // on again reuses the live token instead of piling up never-expiring ones.
  expect(command("on").exitCode).toBe(0);
  expect(sessions().filter((s) => s.label === "isymcp-admin")).toHaveLength(1);
  // dot: persistent token, user unit installed + enabled, same token on re-run.
  expect(command("dot", false, "on").exitCode).toBe(0);
  const dot = sessions().filter((s) => s.label === "isymcp-admin-dot");
  expect(dot).toHaveLength(1);
  expect(readFileSync(join(dir, "systemd/user/isymcp-dot.service"), "utf8")).toContain("admin dot watch");
  expect(readFileSync(join(dir, "systemctl.log"), "utf8")).toContain("enable isymcp-dot.service");
  expect(command("dot", false, "on").exitCode).toBe(0);
  expect(sessions().filter((s) => s.label === "isymcp-admin-dot")).toHaveLength(1);
  // token prints every live admin token (on + dot).
  const shown = command("token");
  expect(shown.exitCode).toBe(0);
  const text = shown.stdout.toString();
  for (const s of sessions()) expect(text).toContain(s.token);
  // off removes everything, dot included, and disables the unit.
  expect(command("off").exitCode).toBe(0);
  expect(readFileSync(join(dir, "systemctl.log"), "utf8")).toContain("disable --now isymcp-dot.service");
  expect(sessions().filter((s) => s.label.startsWith("isymcp-admin"))).toHaveLength(0);
  expect(existsSync(marker)).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, "permissions.json"), "utf8")).host_shell).toBeUndefined();
  expect(JSON.parse(readFileSync(join(dir, "codex-sessions.json"), "utf8")).sessions.filter((s: { label: string }) => s.label === "isymcp-admin")).toHaveLength(0);
});
