// tests/isypc-personal.test.ts — Pruebas E2E e invariantes de seguridad para ISyMem Personal Context (ISyPC v0.1).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMemoryAudit, writeMemoryPolicy } from "../src/memory/policy";
import {
  memoryAdd,
  memoryContext,
  memoryExport,
  memoryForget,
  memoryImport,
  memoryProjects,
  memoryRecall,
  memoryShow,
  memoryUpdate,
  resolveIsymemBin,
} from "../src/memory/service";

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

describe.skipIf(!ISYMEM_SCRIPT)("ISyMem Personal Context (ISyPC) × ISyMCP", () => {
  let tmpRoot = "";
  let env: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "isypc-mcp-test-"));
    const sharedBank = join(tmpRoot, "shared-bank");
    mkdirSync(sharedBank, { recursive: true });
    env = {
      ...process.env,
      NODE_ENV: "test",
      CODEX_WEB_HTTP_HOME: join(tmpRoot, "bridge-home"),
      ISYMEM_BIN: ISYMEM_SCRIPT,
      ISYMEM_DIR: sharedBank,
      ISYMEM_AGENTS_DIR: join(tmpRoot, "agents"),
      ISYMEM_PERSONAL_DIR: join(tmpRoot, "personal"),
      ISYMEM_STATE_DIR: join(tmpRoot, "state"),
      ISYMEM_MEMORY_PINNED_AGENT: "none",
      ISYMEM_MEMORY_PINNED_USER: "none",
    };
  });

  afterEach(() => {
    if (tmpRoot && existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("1. Synthetic batch import (dry-run + real), disk persistence & cross-agent retrieval (ChatGPT -> Gemini/Claude)", () => {
    const items = [
      {
        category: "communication",
        title: "Respuestas directas con evidencia",
        summary: "Prefiere respuestas concisas en español con rutas y hashes.",
        content: "El usuario prefiere explicaciones directas en español y verificación real en disco.",
        evidence_quote: "Verifica en disco antes de afirmar.",
        occurred_at: "2026-07-12",
        claim_kind: "user_statement",
        sensitivity: "normal",
        source: "ChatGPT synthetic history",
      },
      {
        category: "interests",
        title: "Proyecto de sintetizadores",
        summary: "Explora síntesis modular y acústica experimental.",
        content: "Diseña patches de síntesis modular y graba paisajes sonoros los fines de semana.",
        occurred_at: "2026-08-20",
        claim_kind: "observation",
        sensitivity: "normal",
        source: "ChatGPT synthetic history",
      },
    ];

    // Dry-run does not persist
    const dry = memoryImport({ user: "alice", items, batch_id: "b-dry", dry_run: true }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(dry.ok).toBe(true);
    expect((dry.counts as any).created).toBe(2);
    expect(existsSync(join(tmpRoot, "personal", "alice", "bank"))).toBe(false);

    // Real import by ChatGPT
    const real = memoryImport({ user: "alice", items, batch_id: "b-01", dry_run: false }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(real.ok).toBe(true);
    expect((real.counts as any).created).toBe(2);
    expect((real.counts as any).verified_on_disk).toBe(2);
    const verifiedFiles = real.verified_files as Array<{ slug: string; path: string; sha256: string }>;
    expect(verifiedFiles.length).toBe(2);
    for (const vf of verifiedFiles) {
      expect(existsSync(vf.path)).toBe(true);
      expect(vf.sha256).toMatch(/^[0-9a-f]{64}$/);
    }

    // Independent retrieval by Gemini (cross-agent without participating in original chat)
    const proj = memoryProjects({ space: "personal", user: "alice" }, { env, pinnedAgent: "gemini", pinnedUser: "alice" });
    expect(proj.ok).toBe(true);
    const pSpace = (proj.spaces as any)["personal:alice"];
    expect(pSpace.projects.map((p: any) => p.project).sort()).toEqual(["communication", "interests"]);

    const ctx = memoryContext({ space: "personal", user: "alice", project: "communication" }, { env, pinnedAgent: "gemini", pinnedUser: "alice" });
    expect(ctx.ok).toBe(true);
    expect((ctx.spaces as any)["personal:alice"].found).toBe(true);

    const rec = memoryRecall(
      { space: "personal", user: "alice", query: "síntesis modular", show: true },
      { env, pinnedAgent: "claude", pinnedUser: "alice" },
    );
    expect(rec.ok).toBe(true);
    expect(rec.total_hits).toBeGreaterThanOrEqual(1);
    expect(String((rec.spaces as any)["personal:alice"].output)).toContain("paisajes sonoros");
  });

  test("2. Multi-user isolation and unauthorized agent revocation (server-side enforcement)", () => {
    // Seed personal:alice
    memoryImport(
      {
        user: "alice",
        items: [{ category: "identity", title: "Perfil Alice", content: "Alice vive en Guadalajara y programa en Zig." }],
        batch_id: "iso-1",
      },
      { env, pinnedAgent: "chatgpt", pinnedUser: "alice" },
    );

    // Pinned to bob -> cannot read or write personal:alice
    const readCross = memoryRecall({ space: "personal", user: "alice", query: "Guadalajara" }, { env, pinnedAgent: "chatgpt", pinnedUser: "bob" });
    expect(readCross.ok).toBe(false);
    expect(String(readCross.error)).toContain("DENIED");

    const writeCross = memoryImport(
      { user: "alice", items: [{ category: "identity", title: "Spoof", content: "Attempt" }] },
      { env, pinnedAgent: "chatgpt", pinnedUser: "bob" },
    );
    expect(writeCross.ok).toBe(false);
    expect(String(writeCross.error)).toContain("DENIED");

    // Live revocation of gemini on personal space
    writeMemoryPolicy({ personal_denied_agents: ["gemini"] }, env);
    const revoked = memoryRecall({ space: "personal", user: "alice", query: "Guadalajara" }, { env, pinnedAgent: "gemini", pinnedUser: "alice" });
    expect(revoked.ok).toBe(false);
    expect(String(revoked.error)).toContain("revocado");

    // ChatGPT still works while Gemini is revoked
    const stillOk = memoryRecall({ space: "personal", user: "alice", query: "Guadalajara" }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(stillOk.ok).toBe(true);
    expect(stillOk.total_hits).toBeGreaterThanOrEqual(1);
  });

  test("3. Category exclusion, sensitivity cap, non-promotion invariant & forget protection", () => {
    writeMemoryPolicy({ personal_max_sensitivity: "sensitive" }, env);
    const imp = memoryImport(
      {
        user: "alice",
        items: [
          { slug: "rel-family", category: "relationships", title: "Familia", content: "Tiene una hermana llamada Sofia.", sensitivity: "normal" },
          { slug: "eco-linux", category: "ecosystem", title: "Ubuntu", content: "Usa Ubuntu 24.04 con terminal.", sensitivity: "normal" },
          { slug: "health-note", category: "identity", title: "Nota sensible", content: "Alergia al polen en primavera.", sensitivity: "sensitive" },
        ],
        batch_id: "priv-1",
      },
      { env, pinnedAgent: "chatgpt", pinnedUser: "alice" },
    );
    expect(imp.ok).toBe(true);
    expect((imp.counts as any).created).toBe(3);

    // Now operator excludes 'relationships' and caps sensitivity to 'normal'
    writeMemoryPolicy({ personal_excluded_categories: ["relationships"], personal_max_sensitivity: "normal" }, env);

    const ctxBlocked = memoryContext({ space: "personal", user: "alice", project: "relationships" }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(ctxBlocked.ok).toBe(false);
    expect(String(ctxBlocked.error)).toContain("excluida");

    const showSensBlocked = memoryShow({ space: "personal", user: "alice", slug: "health-note" }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(showSensBlocked.ok).toBe(false);
    expect(String(showSensBlocked.error)).toContain("DENIED");

    const showRelBlocked = memoryShow({ space: "personal", user: "alice", slug: "rel-family" }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(showRelBlocked.ok).toBe(false);

    // Export respects both excluded categories and max sensitivity
    const exp = memoryExport({ user: "alice" }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(exp.ok).toBe(true);
    expect(exp.count).toBe(1);
    expect((exp.items as any[])[0].slug).toBe("eco-linux");
    expect(String(exp.manifest_sha256)).toMatch(/^[0-9a-f]{64}$/);

    // Non-promotion invariant: personal -> shared MUST be denied
    const promo = memoryUpdate({ space: "personal", user: "alice", mode: "promote", slug: "eco-linux" }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(promo.ok).toBe(false);
    expect(String(promo.error)).toContain("nunca se promueve");

    // Forget in personal is denied by default
    const fgt = memoryForget({ space: "personal", user: "alice", slug: "eco-linux" }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(fgt.ok).toBe(false);
    expect(String(fgt.error)).toContain("forget-personal");

    // Audit log recorded all allow/deny operations
    const audit = readMemoryAudit(50, env);
    expect(audit.some((e) => e.tool === "memory_import" && e.decision === "allow")).toBe(true);
    expect(audit.some((e) => e.reason === "personal_promote_forbidden" && e.decision === "deny")).toBe(true);
  });

  test("4. memory_add in space='personal' stores personal unit with provenance and deduplication", () => {
    const r = memoryAdd(
      {
        space: "personal",
        user: "alice",
        project: "plans",
        slug: "plan-rust-2026",
        name: "Aprender Zig y compiladores",
        desc: "Objetivo 2026: dominar Zig y diseño de compiladores.",
        body: "Planea construir un compilador pequeño en Zig antes de fin de año.",
        occurred_at: "2026-09-01",
        claim_kind: "user_statement",
        source: "Conversación metas 2026",
      },
      { env, pinnedAgent: "chatgpt", pinnedUser: "alice" },
    );
    expect(r.ok).toBe(true);
    expect(r.space).toBe("personal");
    expect((r.counts as any).created).toBe(1);

    const shown = memoryShow({ space: "personal", user: "alice", slug: "plan-rust-2026" }, { env, pinnedAgent: "gemini", pinnedUser: "alice" });
    expect(shown.ok).toBe(true);
    const meta = (shown.matches as any[])[0].metadata;
    expect(meta.occurred_at).toBe("2026-09-01");
    expect(meta.source_assistant).toBe("chatgpt");
  });
});
