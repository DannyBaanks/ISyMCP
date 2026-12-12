import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreLegacyPermissions, syncLegacyPermissions } from "../src/admin/legacy";
import { permissionsPath } from "../src/permissions";

test("legacy processes get permanent grants and previous grants are restored on off", () => {
  const home = mkdtempSync(join(tmpdir(), "isymcp-admin-legacy-"));
  const env = { CODEX_WEB_HTTP_HOME: home };
  const path = permissionsPath(env);
  writeFileSync(path, JSON.stringify({ host_shell: true, host_shell_until: "2030-01-01T00:00:00Z", agent_spawn: false, other: "keep" }));
  syncLegacyPermissions(env);
  syncLegacyPermissions(env);
  let data = JSON.parse(readFileSync(path, "utf8"));
  expect(data.host_shell).toBe(true);
  expect(data.agent_spawn).toBe(true);
  expect(data.host_shell_until).toBeUndefined();
  restoreLegacyPermissions(env);
  data = JSON.parse(readFileSync(path, "utf8"));
  expect(data.host_shell_until).toBe("2030-01-01T00:00:00Z");
  expect(data.agent_spawn).toBe(false);
  expect(data.other).toBe("keep");
});

test("off preserves a later independent bounded permission change", () => {
  const home = mkdtempSync(join(tmpdir(), "isymcp-admin-legacy-"));
  const env = { CODEX_WEB_HTTP_HOME: home };
  const path = permissionsPath(env);
  syncLegacyPermissions(env);
  const data = JSON.parse(readFileSync(path, "utf8"));
  data.host_shell_until = "2035-01-01T00:00:00Z";
  writeFileSync(path, JSON.stringify(data));
  restoreLegacyPermissions(env);
  const result = JSON.parse(readFileSync(path, "utf8"));
  expect(result.host_shell_until).toBe("2035-01-01T00:00:00Z");
  expect(result.agent_spawn).toBeUndefined();
});
