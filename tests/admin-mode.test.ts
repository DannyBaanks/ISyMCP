import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADMIN_FORCE_OFF_ENV, adminEnabled, adminMarker, trustedAdminMarker } from "../src/admin/state";
import { startAdminJob, readAdminJob, stopAdminJob } from "../src/admin/jobs";

const originalHome = process.env.CODEX_WEB_HTTP_HOME;
const testHome = mkdtempSync(join(tmpdir(), "isymcp-admin-test-"));
process.env.CODEX_WEB_HTTP_HOME = testHome;
afterAll(() => { if (originalHome === undefined) delete process.env.CODEX_WEB_HTTP_HOME; else process.env.CODEX_WEB_HTTP_HOME = originalHome; });
const info = (uid: number, mode: number, kind: "dir" | "file") => ({ uid, mode, isDirectory: () => kind === "dir", isFile: () => kind === "file" });

describe("admin authorization", () => {
  test("requires a root-owned directory and regular file without group/other write", () => {
    const dir = info(0, 0o755, "dir"), marker = info(0, 0o644, "file");
    expect(trustedAdminMarker(dir, marker)).toBe(true);
    expect(trustedAdminMarker(info(1000, 0o755, "dir"), marker)).toBe(false);
    expect(trustedAdminMarker(info(0, 0o777, "dir"), marker)).toBe(false);
    expect(trustedAdminMarker(dir, info(1000, 0o644, "file"))).toBe(false);
    expect(trustedAdminMarker(dir, info(0, 0o666, "file"))).toBe(false);
    expect(trustedAdminMarker(dir, info(0, 0o644, "dir"))).toBe(false);
    expect(() => adminMarker(-1)).toThrow();
  });

  test("the force-off switch only closes admin, whatever the host marker says", () => {
    const saved = process.env[ADMIN_FORCE_OFF_ENV];
    try {
      process.env[ADMIN_FORCE_OFF_ENV] = "1";
      expect(adminEnabled()).toBe(false);
    } finally {
      if (saved === undefined) delete process.env[ADMIN_FORCE_OFF_ENV]; else process.env[ADMIN_FORCE_OFF_ENV] = saved;
    }
  });
});

describe.skipIf(process.platform === "win32")("detached admin jobs", () => {
  test("returns immediately and reads exit status and byte offsets", async () => {
    const job = await startAdminJob("sleep 0.2; printf hello; printf err >&2; exit 7", testHome);
    expect(readAdminJob(job.id).state).toBe("running");
    let res = readAdminJob(job.id);
    for (let i = 0; i < 40 && res.state !== "exited"; i++) { await Bun.sleep(50); res = readAdminJob(job.id); }
    expect(res.state).toBe("exited");
    expect(res.exit_code).toBe(7);
    expect(res.stdout.text).toBe("hello");
    expect(res.stderr.text).toBe("err");
    expect(readAdminJob(job.id, res.stdout.next, res.stderr.next).stdout.text).toBe("");
    expect(() => readAdminJob("../bad")).toThrow();
  });
  test("stops only the verified process group", async () => {
    const job = await startAdminJob("sleep 30", testHome);
    expect(readAdminJob(job.id).state).toBe("running");
    stopAdminJob(job.id);
    await Bun.sleep(100);
    expect(readAdminJob(job.id).state).not.toBe("running");
    expect(() => stopAdminJob(job.id)).toThrow();
  });
  test("does not split a UTF-8 character across output pages", async () => {
    const job = await startAdminJob("python3 -c \"print('a' * 65535 + '😀', end='')\"", testHome);
    let res = readAdminJob(job.id);
    for (let i = 0; i < 40 && res.state !== "exited"; i++) { await Bun.sleep(25); res = readAdminJob(job.id); }
    expect(res.state).toBe("exited");
    expect(res.stdout.text).toBe("a".repeat(65535));
    expect(readAdminJob(job.id, res.stdout.next).stdout.text).toBe("😀");
  });
});

describe("reserved admin labels", () => {
  test("only isymcp admin can mint isymcp-admin* sessions", async () => {
    const { mintSession } = await import("../src/codex-sessions");
    for (const label of ["isymcp-admin", "isymcp-admin-dot", "ISYMCP-ADMIN-x"]) {
      expect(() => mintSession(testHome, { label })).toThrow(/reservada/);
    }
    expect(mintSession(testHome, { label: "isymcp-admin", admin: true, ttlHours: 0 }).label).toBe("isymcp-admin");
    expect(mintSession(testHome, { label: "isymcp-administrador-de-algo-mas" }).label).toBe("isymcp-administrador-de-algo-mas");
  });
});
