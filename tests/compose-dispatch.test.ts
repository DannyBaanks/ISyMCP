// tests/compose-dispatch.test.ts — Pruebas automatizadas e invariantes de seguridad para ISyMCP Compose Dispatch.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeApprove, composeComplete, composeDispatch, composeList, composeSave } from "../src/compose/service";
import { GATEWAY_ACTIONS } from "../src/mcp/gateway-actions";
import { resolveIsymemBin } from "../src/memory/service";

const SIBLING_ISYMEM = join(import.meta.dir, "..", "..", "ISyMem", "agent_memory.py");
const ISYMEM_SCRIPT = existsSync(SIBLING_ISYMEM)
  ? SIBLING_ISYMEM
  : (() => {
      try {
        return resolveIsymemBin();
      } catch {
        return "";
      }
    })();

describe.skipIf(!ISYMEM_SCRIPT)("ISyMCP Compose Dispatch", () => {
  let tmpRoot = "";
  let wsDir = "";
  let env: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "isymcp-compose-test-"));
    const sharedBank = join(tmpRoot, "shared-bank");
    wsDir = join(tmpRoot, "workspaces", "ISyMarket");
    mkdirSync(sharedBank, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    env = {
      ...process.env,
      NODE_ENV: "test",
      CODEX_WEB_HTTP_HOME: join(tmpRoot, "bridge-home"),
      ISYMEM_BIN: ISYMEM_SCRIPT,
      ISYMEM_DIR: sharedBank,
      ISYMEM_AGENTS_DIR: join(tmpRoot, "agents"),
      ISYMEM_PERSONAL_DIR: join(tmpRoot, "personal"),
      ISYMEM_STATE_DIR: join(tmpRoot, "state"),
      ISYMCP_WORKSPACE_ROOT: join(tmpRoot, "workspaces"),
      ISYMEM_MEMORY_PINNED_AGENT: "none",
    };
  });

  afterEach(() => {
    if (tmpRoot && existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("1. composeSave persists versioned spec in ISyMem with SHA-256 and never executes", () => {
    const r1 = composeSave(
      {
        project: "isymarket",
        compose_slug: "isymarket-v01-bootstrap",
        title: "ISyMarket v0.1 Bootstrap",
        body: "# COMPOSE — ISyMarket v0.1\nImplementa el catálogo inicial y pruebas.",
      },
      { env },
    );
    expect(r1.ok).toBe(true);
    expect(r1.executed).toBe(false);
    expect(r1.state).toBe("DRAFT");
    expect((r1.spec as any).revision).toBe(1);
    expect((r1.spec as any).content_sha256).toMatch(/^[0-9a-f]{64}$/);

    const r2 = composeSave(
      {
        project: "isymarket",
        compose_slug: "isymarket-v01-bootstrap",
        body: "# COMPOSE — ISyMarket v0.1 (rev 2)\nAñade validación de precios.",
      },
      { env },
    );
    expect(r2.ok).toBe(true);
    expect((r2.spec as any).revision).toBe(2);
    expect((r2.spec as any).content_sha256).not.toBe((r1.spec as any).content_sha256);
  });

  test("2. require_operator and disabled agent_spawn fail-closed as PENDING_APPROVAL; operator approve dispatches", async () => {
    composeSave(
      {
        project: "isymarket",
        compose_slug: "isymarket-v01-bootstrap",
        body: "# COMPOSE — ISyMarket v0.1\nConstruye el MVP con tests.",
      },
      { env },
    );

    const spawnCalls: Array<Record<string, unknown>> = [];
    const mockSpawn = async (opts: any) => {
      spawnCalls.push(opts);
      return { ok: true, agent: opts.agent, command: "mock", terminal: "tmux" } as any;
    };

    // require_operator -> NEVER spawns
    const d1 = await composeDispatch(
      {
        project: "isymarket",
        compose_slug: "isymarket-v01-bootstrap",
        revision: 1,
        agent: "claudio", // alias -> claude
        workspace: "ISyMarket",
        authorization: "require_operator",
      },
      { env, spawnFn: mockSpawn },
    );
    expect(d1.ok).toBe(true);
    expect(d1.executed).toBe(false);
    expect(d1.state).toBe("PENDING_APPROVAL");
    expect((d1.dispatch as any).agent).toBe("claude");
    expect((d1.dispatch as any).workspace_path).toBe(wsDir);
    expect(spawnCalls.length).toBe(0);

    // authorization='auto' with agent_spawn gate OFF -> stays PENDING_APPROVAL
    const d2 = await composeDispatch(
      {
        project: "isymarket",
        compose_slug: "isymarket-v01-bootstrap",
        agent: "gemini",
        workspace: "ISyMarket",
        authorization: "auto",
      },
      { env, spawnFn: mockSpawn, gateFn: () => ({ ok: false, message: "agent_spawn OFF" }) as any },
    );
    expect(d2.ok).toBe(true);
    expect(d2.executed).toBe(false);
    expect(d2.state).toBe("PENDING_APPROVAL");
    expect((d2.dispatch as any).reason).toBe("agent_spawn_disabled");
    expect(spawnCalls.length).toBe(0);

    // Operator approves d1 -> spawns once with exact workspace and compose prompt
    const approved = await composeApprove(
      { dispatch_id: (d1.dispatch as any).dispatch_id, approved_by: "danny" },
      { env, spawnFn: mockSpawn },
    );
    expect(approved.ok).toBe(true);
    expect(approved.executed).toBe(true);
    expect(approved.state).toBe("DISPATCHED");
    expect(spawnCalls.length).toBe(1);
    expect(spawnCalls[0]!.agent).toBe("claude");
    expect(spawnCalls[0]!.cwd).toBe(wsDir);
    expect(String(spawnCalls[0]!.prompt)).toContain("isymarket-v01-bootstrap");

    // Complete dispatch and persist result back to ISyMem
    const done = composeComplete(
      {
        dispatch_id: (d1.dispatch as any).dispatch_id,
        result_summary: "MVP ISyMarket implementado con 12/12 tests PASS",
        commits: ["abc1234"],
      },
      { env },
    );
    expect(done.ok).toBe(true);
    expect((done.dispatch as any).state).toBe("COMPLETED");
    expect((done.persisted_result as any).ok).toBe(true);

    const cat = composeList({ project: "isymarket" }, { env });
    expect(cat.specs_count).toBe(1);
    expect(cat.dispatches_count).toBe(2);
  });

  test("3. Workspace traversal, missing workspace, and revision mismatch fail closed; approve not exposed remotely", async () => {
    composeSave(
      { project: "isymarket", compose_slug: "spec-safe", body: "# Spec" },
      { env },
    );

    const badTraversal = await composeDispatch(
      { project: "isymarket", compose_slug: "spec-safe", agent: "claude", workspace: "../etc" },
      { env },
    );
    expect(badTraversal.ok).toBe(false);
    expect(String(badTraversal.error)).toContain("..");

    const missingWs = await composeDispatch(
      { project: "isymarket", compose_slug: "spec-safe", agent: "claude", workspace: "NoSuchRepo999" },
      { env },
    );
    expect(missingWs.ok).toBe(false);

    const badRev = await composeDispatch(
      { project: "isymarket", compose_slug: "spec-safe", revision: 99, agent: "claude", workspace: "ISyMarket" },
      { env },
    );
    expect(badRev.ok).toBe(false);
    expect(String(badRev.error)).toContain("Revisión");

    const names = GATEWAY_ACTIONS.map((a) => a.name);
    expect(names).toContain("compose.save");
    expect(names).toContain("compose.dispatch");
    expect(names).toContain("compose.list");
    expect(names).toContain("compose.complete");
    expect(names).not.toContain("compose.approve");
  });
});
