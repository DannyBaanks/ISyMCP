// tests/compose-lifecycle.test.ts — Gates B y D del incidente dsp-mx6irxma-352c50 (Genesis II):
// modo aprobado vs modo impuesto, transiciones de cierre y reconciliación Compose ↔ Monitor.
// Todo en un home aislado; la tarea del monitor se inyecta (taskLookupFn): nunca toca el sqlite real.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeApprove,
  composeComplete,
  composeDispatch,
  composeList,
  composeReconcile,
  composeReconcileByTask,
  composeSave,
  type ComposeTaskSnapshot,
} from "../src/compose/service";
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

describe.skipIf(!ISYMEM_SCRIPT)("Compose lifecycle (Gates B/D)", () => {
  let tmpRoot = "";
  let env: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "isymcp-compose-life-"));
    mkdirSync(join(tmpRoot, "shared-bank"), { recursive: true });
    mkdirSync(join(tmpRoot, "workspaces", "Lab"), { recursive: true });
    env = {
      ...process.env,
      NODE_ENV: "test",
      CODEX_WEB_HTTP_HOME: join(tmpRoot, "bridge-home"),
      ISYMEM_BIN: ISYMEM_SCRIPT,
      ISYMEM_DIR: join(tmpRoot, "shared-bank"),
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

  /** Mock del lanzador: `launched` simula lo que el argv impuso de verdad. */
  const spawner = (launched: string | undefined, consoleId = "con-test0001") => {
    const calls: any[] = [];
    const fn = async (o: any) => {
      calls.push(o);
      return { ok: true, agent: o.agent, command: ["mock"], terminal: "tmux", launchedMode: launched, consoleId } as any;
    };
    return { calls, fn };
  };

  async function pending(slug = "lab-spec") {
    composeSave({ project: "lab", compose_slug: slug, body: "# COMPOSE lab\nSolo lectura." }, { env });
    const d = await composeDispatch({ project: "lab", compose_slug: slug, agent: "claude", workspace: "Lab", authorization: "require_operator" }, { env });
    return (d.dispatch as any).dispatch_id as string;
  }

  async function dispatched(slug = "lab-spec") {
    const id = await pending(slug);
    const s = spawner("inherit");
    const r = await composeApprove({ dispatch_id: id, approved_by: "danny", mode: "auto" }, { env, spawnFn: s.fn });
    expect(r.state).toBe("DISPATCHED");
    return id;
  }

  const task = (over: Partial<ComposeTaskSnapshot> & { summary?: string }): ComposeTaskSnapshot => {
    const { summary, ...rest } = over;
    return {
      task_id: "",
      state: "SUCCEEDED",
      reason: "console_complete",
      conversation_ref: "console:con-test0001",
      result_json: JSON.stringify({ exit_code: 0, output_summary: `[ARGON-ACK] ${summary ?? ""}`, artifact_hash: "sha256:abc" }),
      receipt_hmac_present: true,
      ...rest,
    };
  };

  // ── Gate B ──────────────────────────────────────────────────────────────
  test("B1: approve --mode plan registra requested/approved/launched y pasa el modo al lanzador", async () => {
    const id = await pending();
    const s = spawner("plan");
    const r = await composeApprove({ dispatch_id: id, mode: "plan" }, { env, spawnFn: s.fn });
    expect(r.ok).toBe(true);
    expect(s.calls[0].mode).toBe("plan");
    const d = r.dispatch as any;
    expect([d.requested_mode, d.approved_mode, d.launched_mode]).toEqual(["auto", "plan", "plan"]);
    expect(d.console_id).toBe("con-test0001");
  });

  test("B2: si el lanzador no confirma el modo restringido (bug histórico) el despacho queda FAILED, no DISPATCHED", async () => {
    const id = await pending();
    const r = await composeApprove({ dispatch_id: id, mode: "plan" }, { env, spawnFn: spawner("inherit").fn });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("mode_not_enforced");
    expect((r.dispatch as any).state).toBe("FAILED");
    const r2 = await composeApprove({ dispatch_id: id, mode: "plan" }, { env, spawnFn: spawner(undefined).fn });
    expect(r2.ok).toBe(false); // ya no está PENDING: no se relanza
  });

  test("B3: el lanzador real rechaza plan para un agente que no puede imponerlo (sin registrar tarea)", async () => {
    const { spawnAgentTui } = await import("../src/tui-launcher");
    const r = await spawnAgentTui({ agent: "kimi", prompt: "x", mode: "plan", dryRun: true });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("mode_unsupported");
    const c = await spawnAgentTui({ agent: "claude", prompt: "x", mode: "plan", dryRun: true });
    if (c.ok) {
      expect(c.launchedMode).toBe("plan");
      const inner = (c.command as string[]).join(" ");
      expect(inner).toContain("--permission-mode plan");
    } else {
      expect(["agent_not_installed", "tmux_missing"]).toContain(c.error);
    }
  });

  // ── Gate D: transiciones ────────────────────────────────────────────────
  test("D1: complete es idempotente, terminal es absorbente y un PENDING solo se cancela", async () => {
    const pid = await pending("lab-p");
    const bad = composeComplete({ dispatch_id: pid, result_summary: "listo" }, { env });
    expect(bad.ok).toBe(false);
    expect(String(bad.error)).toContain("nunca se lanzó");

    const id = await dispatched();
    const a = composeComplete({ dispatch_id: id, result_summary: "hecho" }, { env });
    expect(a.ok).toBe(true);
    expect((a.dispatch as any).completion_source).toBe("agent");
    const again = composeComplete({ dispatch_id: id, result_summary: "hecho otra vez" }, { env });
    expect(again.ok).toBe(true);
    expect(again.already).toBe(true);
    expect(again.persisted_result).toBeUndefined(); // sin segundo ancla
    const flip = composeComplete({ dispatch_id: id, status: "FAILED", result_summary: "x" }, { env });
    expect(flip.ok).toBe(false);
    expect(String(flip.error)).toContain("transición inválida");
  });

  // ── Gate D: reconciliación ──────────────────────────────────────────────
  test("D2: SUCCEEDED + DISPATCHED con evidencia resoluble: dry-run propone, --apply cierra una sola vez", async () => {
    const id = await dispatched();
    composeSave({ project: "lab", compose_slug: "lab-report", body: "# Informe\nresultado" }, { env });
    const tid = `compose-${id}`;
    const lookup = () => task({ task_id: tid, summary: "Informe en [[lab-report]] y spec [[lab-spec]]" });

    const dry = composeReconcile({ dispatch_id: id }, { env, taskLookupFn: lookup });
    expect(dry.proposed_state).toBe("COMPLETED");
    expect((dry.observed as any).evidence_refs).toEqual(["lab-report"]); // el propio compose no cuenta
    expect((composeList({}, { env }).dispatches as any[])[0].state).toBe("DISPATCHED"); // dry-run no escribe

    const ap = composeReconcile({ dispatch_id: id, apply: true }, { env, taskLookupFn: lookup });
    expect(ap.action).toBe("closed");
    const rec = (ap.result as any).dispatch;
    expect(rec.state).toBe("COMPLETED");
    expect(rec.completion_source).toBe("reconcile:monitor");
    expect(rec.result_summary).toContain("[[lab-report]]");

    const twice = composeReconcile({ dispatch_id: id, apply: true }, { env, taskLookupFn: lookup });
    expect(twice.reason).toBe("already_terminal");
    const audit = readFileSync(join(env.CODEX_WEB_HTTP_HOME!, "audit", "compose.jsonl"), "utf8");
    expect(audit.split("\n").filter((l) => l.includes('"compose.complete"')).length).toBe(1);
  });

  test("D3: SUCCEEDED no autoriza COMPLETED sin evidencia, sin receipt o con refs inexistentes", async () => {
    const id = await dispatched();
    const tid = `compose-${id}`;
    const cases: Array<[ComposeTaskSnapshot, string]> = [
      [task({ task_id: tid, summary: "Todo bien, terminé." }), "no_evidence_refs"],
      [task({ task_id: tid, summary: "ver [[lab-spec]]" }), "no_evidence_refs"],
      [task({ task_id: tid, summary: "ver [[no-existe-123]]" }), "evidence_refs_unresolved"],
      [task({ task_id: tid, summary: "" }), "empty_result_summary"],
      [task({ task_id: tid, summary: "ver [[lab-spec]]", receipt_hmac_present: false }), "missing_monitor_receipt"],
    ];
    for (const [t, reason] of cases) {
      const r = composeReconcile({ dispatch_id: id, apply: true }, { env, taskLookupFn: () => t });
      expect((r.observed as any).lifecycle).toBe("RESULT_PENDING");
      expect((r.observed as any).reason).toBe(reason);
    }
    const rec = (composeList({}, { env }).dispatches as any[])[0];
    expect(rec.state).toBe("DISPATCHED");
    expect(rec.observed.lifecycle).toBe("RESULT_PENDING");
  });

  test("D4: identidad, tarea viva, perdida, corrupta, fallida y estado UNKNOWN", async () => {
    const id = await dispatched();
    const tid = `compose-${id}`;
    const r = (t: ComposeTaskSnapshot | null, apply = false) =>
      composeReconcile({ dispatch_id: id, apply }, { env, taskLookupFn: () => t });
    expect((r(null).observed as any).reason).toBe("task_not_found");
    expect((r(task({ task_id: "otra" })).observed as any).reason).toBe("task_identity_mismatch");
    expect((r(task({ task_id: tid, conversation_ref: "console:con-intruso" })).observed as any).reason).toBe("console_identity_mismatch");
    expect((r(task({ task_id: tid, state: "RUNNING" })).observed as any).lifecycle).toBe("RUNNING");
    expect((r(task({ task_id: tid, result_json: "{no json" })).observed as any).reason).toBe("result_json_corrupt");
    expect((r(task({ task_id: tid, state: "UNKNOWN" })).observed as any).lifecycle).toBe("RECONCILIATION_REQUIRED");
    const thrower = composeReconcile({ dispatch_id: id }, { env, taskLookupFn: () => { throw new Error("db locked"); } });
    expect((thrower.observed as any).reason).toMatch(/^monitor_unreadable/);
    const failed = r(task({ task_id: tid, state: "FAILED", summary: "no se pudo" }), true);
    expect((failed.result as any).dispatch.state).toBe("FAILED");
  });

  test("D5: el gancho por tarea solo toca el despacho dueño de esa tarea", async () => {
    const id = await dispatched();
    expect(composeReconcileByTask("compose-dsp-ajeno", { env, taskLookupFn: () => null })).toBeNull();
    composeSave({ project: "lab", compose_slug: "lab-report", body: "# Informe" }, { env });
    const r = composeReconcileByTask(`compose-${id}`, {
      env,
      taskLookupFn: (t) => task({ task_id: t, summary: "listo: [[lab-report]]" }),
    });
    expect((r as any).result.dispatch.state).toBe("COMPLETED");
  });
});
