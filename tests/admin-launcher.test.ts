import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32")("launcher installer preserves original and refuses an unexpected launcher", () => {
  const home = mkdtempSync(join(tmpdir(), "isymcp-launcher-test-"));
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const launcher = join(bin, "isymcp");
  const expectedPath = "/tmp/example target/src/isymcp.ts";
  const original = `#!/usr/bin/env bash\nexec bun run '${expectedPath}' "$@"\n`;
  writeFileSync(launcher, original);
  chmodSync(launcher, 0o755);
  const run = () => Bun.spawnSync(["python3", "scripts/install-admin-launcher.py", "--expected-target", expectedPath], {
    cwd: process.cwd(), env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe",
  });
  expect(run().exitCode).toBe(0);
  expect(readFileSync(launcher, "utf8")).toContain(join(process.cwd(), "src", "isymcp.ts"));
  const backup = readdirSync(bin).find((name) => name.startsWith("isymcp.before-admin-"));
  expect(backup).toBeDefined();
  expect(readFileSync(join(bin, backup!), "utf8")).toBe(original);
  expect(run().exitCode).not.toBe(0);
});
