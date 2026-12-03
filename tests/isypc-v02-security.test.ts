// tests/isypc-v02-security.test.ts — Block A & H04: Matriz integral de seguridad, ACL uniformes, gateway parity y Dual Mode.
import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeTaint, taintGateEnabled } from "../src/taint";
import { writeMemoryPolicy } from "../src/memory/policy";
import {
  memoryContext,
  memoryExport,
  memoryForget,
  memoryHistory,
  memoryImport,
  memoryProjects,
  memoryRecall,
  memoryShow,
  memoryUpdate,
  resolveIsymemBin,
} from "../src/memory/service";
import { dispatchIsyMcpAction } from "../src/mcp/gateway";

function isolatedEnv(root: string): Record<string, string | undefined> {
  const sharedDir = join(root, "shared-bank");
  const sharedState = join(root, "shared-state");
  const agentsDir = join(root, "agents");
  const personalDir = join(root, "personal");
  const bridgeHome = join(root, "bridge-home");
  mkdirSync(sharedDir, { recursive: true });
  mkdirSync(sharedState, { recursive: true });
  mkdirSync(personalDir, { recursive: true });
  mkdirSync(bridgeHome, { recursive: true });
  return {
    ...process.env,
    CODEX_WEB_HTTP_HOME: bridgeHome,
    ISYMEM_DIR: sharedDir,
    ISYMEM_STATE_DIR: sharedState,
    ISYMEM_AGENTS_DIR: agentsDir,
    ISYMEM_PERSONAL_DIR: personalDir,
    NODE_ENV: "test",
  };
}

const hasIsymem = (() => {
  try {
    return Boolean(resolveIsymemBin());
  } catch {
    return false;
  }
})();

describe.skipIf(!hasIsymem)("ISyPC v0.2 — Block A Security, Uniform ACLs, Gateway Parity & Dual Mode", () => {
  let tmp: string;
  let env: Record<string, string | undefined>;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "isymcp-isypc-v02-"));
    env = isolatedEnv(tmp);
    writeMemoryPolicy(
      {
        enabled: true,
        read_personal: true,
        write_personal: true,
        forget_personal: false,
        allow_cross_user_read: false,
        allow_cross_user_write: false,
        allow_cross_agent_read: false,
        allow_cross_agent_write: false,
        default_user: "alice",
        default_agent: "chatgpt",
        personal_max_sensitivity: "private", // temporarily private only during fixture seeding
      },
      env,
    );

    // Seed synthetic corpus for two users (alice & bob) with mixed sensitivities, excluded category & per-note ACLs
    const seedAlice = memoryImport(
      {
        user: "alice",
        agent: "claude",
        batch_id: "seed-alice",
        mode: "complete",
        items: [
          {
            slug: "alice-public-lang",
            category: "communication",
            title: "Idioma español",
            summary: "Alice prefiere respuestas en español.",
            content: "Alice siempre prefiere interactuar en español.",
            sensitivity: "normal",
            links: ["alice-claude-only", "alice-private-health"],
          },
          {
            slug: "alice-claude-only",
            category: "projects",
            title: "Proyecto secreto Quimera",
            summary: "Solo visible para claude, denegado a chatgpt.",
            content: "Detalles técnicos de Quimera visibles únicamente para claude.",
            sensitivity: "normal",
            access_policy: { allow_agents: ["claude"], deny_agents: ["chatgpt"] },
          },
          {
            slug: "alice-contradictory-acl",
            category: "projects",
            title: "Nota con ACL contradictoria",
            summary: "ChatGPT aparece en allow y deny a la vez.",
            content: "Debe prevalecer deny_agents sobre allow_agents (fail-closed).",
            sensitivity: "normal",
            access_policy: { allow_agents: ["chatgpt", "claude"], deny_agents: ["chatgpt"] },
          },
          {
            slug: "alice-sensitive-finance",
            category: "plans",
            title: "Presupuesto salarial sensible",
            summary: "Objetivo financiero confidencial 99182.",
            content: "Cifra sensible confidencial 99182 que no debe filtrarse bajo max=normal.",
            sensitivity: "sensitive",
          },
          {
            slug: "alice-private-health",
            category: "projects",
            title: "Historial médico privado",
            summary: "Diagnóstico privado ZYXW99.",
            content: "Información privada ZYXW99 estrictamente oculta para agentes normales.",
            sensitivity: "private",
          },
          {
            slug: "alice-rel-excluded",
            category: "relationships",
            title: "Nota familiar excluida",
            summary: "Pertenece a categoría excluida relationships.",
            content: "Relación personal excluida por política de categoría.",
            sensitivity: "normal",
          },
        ],
      },
      { env },
    );
    expect(seedAlice.ok).toBe(true);

    // Trigger a snapshot on restricted note so memory_history tests snapshot leakage
    const updRestricted = memoryUpdate(
      {
        space: "personal",
        user: "alice",
        agent: "claude",
        slug: "alice-claude-only",
        body: "Segunda revisión de Quimera por claude.",
      },
      { env },
    );
    expect(updRestricted.ok).toBe(true);

    const seedBob = memoryImport(
      {
        user: "bob",
        agent: "chatgpt",
        batch_id: "seed-bob",
        mode: "complete",
        items: [
          {
            slug: "bob-note",
            category: "identity",
            title: "Nota de Bob",
            summary: "Contexto personal exclusivo de Bob.",
            content: "Dato exclusivo del usuario Bob.",
            sensitivity: "normal",
          },
        ],
      },
      { env },
    );
    expect(seedBob.ok).toBe(true);

    // Apply production-like restrictive policy for assertions
    writeMemoryPolicy(
      {
        personal_max_sensitivity: "normal",
        personal_excluded_categories: ["relationships"],
        personal_allowed_agents: ["chatgpt", "claude", "codex"],
        personal_denied_agents: ["gemini"],
      },
      env,
    );
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("A01/A02: bloquea actor remoto no autenticado, agente revocado, allowlist vacía y usuario ajeno", async () => {
    // 1. Remote unauthenticated actor -> DENY fail-closed
    const unauth = memoryProjects({ space: "personal", user: "alice" }, { env, transport: "remote" });
    expect(unauth.ok).toBe(false);
    expect(String(unauth.error)).toContain("DENIED");

    // 2. Revoked agent (gemini) -> DENY across direct & gateway
    const revDirect = memoryProjects({ space: "personal", user: "alice" }, { env, pinnedAgent: "gemini", pinnedUser: "alice", transport: "remote" });
    expect(revDirect.ok).toBe(false);
    const revGw = await dispatchIsyMcpAction("memory.projects", { space: "personal", user: "alice" }, { env, pinnedAgent: "gemini", pinnedUser: "alice", transport: "remote" });
    expect(revGw.ok).toBe(false);

    // 3. Unknown agent not in personal_allowed_agents -> DENY
    const unk = memoryShow({ space: "personal", user: "alice", slug: "alice-public-lang" }, { env, pinnedAgent: "rogue", pinnedUser: "alice" });
    expect(unk.ok).toBe(false);

    // 4. Cross-user isolation (pinnedUser=alice trying to read bob) -> DENY
    const crossUser = memoryShow({ space: "personal", user: "bob", slug: "bob-note" }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(crossUser.ok).toBe(false);
    expect(String(crossUser.error)).toContain("DENIED");

    // 5. Explicit empty personal_allowed_agents: [] -> DENY ALL (fail-closed)
    writeMemoryPolicy({ personal_allowed_agents: [] }, env);
    const emptyAllow = memoryProjects({ space: "personal", user: "alice" }, { env, pinnedAgent: "chatgpt", pinnedUser: "alice" });
    expect(emptyAllow.ok).toBe(false);
    expect(String(emptyAllow.error)).toContain("DENIED");
  });

  it("A03/A04: aplica ACL por nota, sensibilidad y categoría excluida en TODAS las rutas (cero fugas en hubs, conteos, backlinks, ranking, historial)", () => {
    const gptOpts = { env, pinnedAgent: "chatgpt", pinnedUser: "alice", transport: "remote" as const };
    const claudeOpts = { env, pinnedAgent: "claude", pinnedUser: "alice", transport: "remote" as const };

    // 1. memory_projects: chatgpt sees ONLY 1 visible note (alice-public-lang); bob is NOT enumerated!
    const projGpt = memoryProjects({ space: "personal", user: "alice" }, gptOpts) as any;
    expect(projGpt.ok).toBe(true);
    expect(projGpt.spaces["personal:alice"].total_visible).toBe(1);
    expect(projGpt.spaces["personal:alice"].projects.map((p: any) => p.project)).toEqual(["communication"]);
    // Must NOT leak bob in personal_spaces!
    expect(projGpt.personal_spaces.map((s: any) => s.user)).toEqual(["alice"]);
    expect(projGpt.personal_spaces[0].notes).toBe(1);

    // Claude sees 3 visible notes (communication + 2 normal projects, still excluded relationships & private/sensitive)
    const projClaude = memoryProjects({ space: "personal", user: "alice" }, claudeOpts) as any;
    expect(projClaude.spaces["personal:alice"].total_visible).toBe(3);

    // 2. memory_show: per-note deny_agents, contradictory ACL, sensitive, private, excluded category ALL DENIED for chatgpt
    for (const slug of ["alice-claude-only", "alice-contradictory-acl", "alice-sensitive-finance", "alice-private-health", "alice-rel-excluded"]) {
      const sh = memoryShow({ space: "personal", user: "alice", slug }, gptOpts);
      expect(sh.ok).toBe(false);
      expect(String(sh.error)).toContain("DENIED");
    }
    // Contradictory ACL allowed for claude (only chatgpt is in deny_agents)
    expect(memoryShow({ space: "personal", user: "alice", slug: "alice-contradictory-acl" }, claudeOpts).ok).toBe(true);

    // 3. memory_show on allowed note strips restricted targets from outgoing links!
    const shAllowed = memoryShow({ space: "personal", user: "alice", slug: "alice-public-lang" }, gptOpts) as any;
    expect(shAllowed.ok).toBe(true);
    expect(shAllowed.matches[0].content).not.toContain("alice-claude-only");
    expect(shAllowed.matches[0].content).not.toContain("alice-private-health");

    // 4. memory_show("hub-projects") & memory_context("projects") NEVER leak restricted notes or private titles
    const hubShow = memoryShow({ space: "personal", user: "alice", slug: "hub-projects" }, gptOpts);
    expect(hubShow.ok).toBe(false);
    const ctxProj = memoryContext({ space: "personal", user: "alice", project: "projects" }, gptOpts);
    expect(ctxProj.ok).toBe(false);
    // For claude, hub-projects shows ONLY the 2 normal allowed notes, NEVER alice-private-health / ZYXW99
    const ctxClaude = memoryContext({ space: "personal", user: "alice", project: "projects" }, claudeOpts) as any;
    expect(ctxClaude.ok).toBe(true);
    expect(ctxClaude.spaces["personal:alice"].card).toContain("alice-claude-only");
    expect(ctxClaude.spaces["personal:alice"].card).not.toContain("ZYXW99");
    expect(ctxClaude.spaces["personal:alice"].card).not.toContain("alice-private-health");

    // 5. memory_recall pre-filters BEFORE ranking -> restricted tokens yield NO_RELEVANT_MEMORY (0 hits, no score leak)
    const recSec = memoryRecall({ space: "personal", user: "alice", query: "Quimera ZYXW99 99182" }, gptOpts) as any;
    expect(recSec.ok).toBe(true);
    expect(recSec.total_hits).toBe(0);
    expect(recSec.status).toBe("NO_RELEVANT_MEMORY");
    expect(recSec.spaces["personal:alice"].items).toEqual([]);
    expect(recSec.spaces["personal:alice"].nav_hubs).toEqual([]);

    // 6. memory_history: restricted slug DENIED; unfiltered history hides restricted snapshots & cross-agent/cross-user audit!
    const histRestricted = memoryHistory({ space: "personal", user: "alice", slug: "alice-claude-only" }, gptOpts);
    expect(histRestricted.ok).toBe(false);
    expect(String(histRestricted.error)).toContain("DENIED");

    const histAll = memoryHistory({ space: "personal", user: "alice" }, gptOpts) as any;
    expect(histAll.ok).toBe(true);
    expect(String(histAll.spaces["personal:alice"].snapshots)).not.toContain("alice-claude-only");
    // Audit rows must NOT leak claude's or bob's rows to pinned chatgpt/alice!
    const auditRows = (histAll.audit ?? []) as Array<Record<string, unknown>>;
    expect(auditRows.every((r) => !r.agent || r.agent === "chatgpt")).toBe(true);
    expect(auditRows.every((r) => !r.user || r.user === "alice")).toBe(true);

    // 7. memory_export strips restricted items & restricted links
    const expGpt = memoryExport({ user: "alice" }, gptOpts) as any;
    expect(expGpt.ok).toBe(true);
    expect(expGpt.count).toBe(1);
    expect(expGpt.items[0].slug).toBe("alice-public-lang");
    expect(expGpt.items[0].links).toEqual([]);
  });

  it("A01/A05/A06: gateway parity, memory_update protegido preserva hash/ACL, revocación en vivo y taint observable", async () => {
    const gptOpts = { env, pinnedAgent: "chatgpt", pinnedUser: "alice", transport: "remote" as const };

    // 1. Gateway parity: client trying to spoof agent='claude' via gateway MUST BE DENIED (FIND-P0-02 regression!)
    const gwSpoof = await dispatchIsyMcpAction(
      "memory.show",
      { space: "personal", user: "alice", agent: "claude", slug: "alice-claude-only" },
      gptOpts,
    );
    expect(gwSpoof.ok).toBe(false);
    expect(String(gwSpoof.error)).toContain("DENIED");

    // 2. memory_update on restricted personal note -> DENIED (even if project is omitted!)
    const updDeny = memoryUpdate(
      { space: "personal", user: "alice", slug: "alice-claude-only", body: "intento no autorizado" },
      gptOpts,
    );
    expect(updDeny.ok).toBe(false);
    expect(String(updDeny.error)).toContain("DENIED");

    // 3. memory_update on allowed personal note preserves isypc_id, recomputes content_hash and creates snapshot
    const beforeShow = memoryShow({ space: "personal", user: "alice", slug: "alice-public-lang" }, gptOpts) as any;
    const oldId = beforeShow.matches[0].metadata.isypc_id;
    const oldHash = beforeShow.matches[0].metadata.content_hash;
    const updOk = memoryUpdate(
      { space: "personal", user: "alice", slug: "alice-public-lang", body: "Confirmado con preferencia formal/informal." },
      gptOpts,
    ) as any;
    expect(updOk.ok).toBe(true);
    expect(updOk.id).toBe(oldId);
    expect(updOk.new_content_hash).not.toBe(oldHash);
    expect(updOk.new_file_sha256).not.toBe(updOk.old_file_sha256);

    // 4. memory_forget on restricted note -> DENIED even if forget_personal=true
    writeMemoryPolicy({ forget_personal: true }, env);
    const forgDeny = memoryForget({ space: "personal", user: "alice", slug: "alice-claude-only" }, gptOpts);
    expect(forgDeny.ok).toBe(false);
    expect(String(forgDeny.error)).toContain("DENIED");

    // 5. Taint observability recorded on reads WITHOUT enabling taint gate blocking
    expect(taintGateEnabled(env)).toBe(false);
    const taintState = activeTaint(env);
    expect(taintState).not.toBeNull();
    expect(taintState!.sources.some((s) => s.tool === "memory_show")).toBe(true);

    // 6. Live revocation of claude immediately blocks previously authorized reads
    writeMemoryPolicy({ personal_denied_agents: ["gemini", "claude"] }, env);
    const revClaude = memoryShow(
      { space: "personal", user: "alice", slug: "alice-claude-only" },
      { env, pinnedAgent: "claude", pinnedUser: "alice", transport: "remote" },
    );
    expect(revClaude.ok).toBe(false);
    expect(String(revClaude.error)).toContain("revocado");
  });

  it("E02/H01 via MCP: memory_import modo SIMPLE preview + approval_digest + rechazo de alteración", () => {
    const gptOpts = { env, pinnedAgent: "chatgpt", pinnedUser: "alice", transport: "remote" as const };
    const items = [
      {
        category: "interests",
        title: "Música electrónica estructurada",
        summary: "Prefiere beats con estructura clara y drops limpios.",
        content: "Le gusta la electrónica melódica y estructurada.",
        sensitivity: "normal",
      },
      {
        category: "plans",
        title: "Nota privada no aprobada",
        summary: "Debe quedar retenida en preview SIMPLE.",
        content: "Contenido privado que SIMPLE excluye por defecto.",
        sensitivity: "private",
      },
    ];

    const preview = memoryImport({ user: "alice", mode: "simple", dry_run: true, items }, gptOpts) as any;
    expect(preview.ok).toBe(true);
    expect(preview.summary.ordinary_ready).toBe(1);
    expect(preview.summary.held_sensitive_for_separate_review).toBe(1);
    const digest = preview.approval_digest as string;
    expect(digest.length).toBe(64);

    // Tampered payload rejected
    const tampered = memoryImport(
      {
        user: "alice",
        mode: "simple",
        dry_run: false,
        approved_payload_sha256: digest,
        items: [{ ...items[0]!, content: "CONTENIDO ALTERADO DESPUÉS DE APROBAR" }],
      },
      gptOpts,
    );
    expect(tampered.ok).toBe(false);
    expect(String(tampered.error)).toContain("cambió");

    // Exact approved ordinary payload succeeds with v2 receipt
    const committed = memoryImport(
      {
        user: "alice",
        mode: "simple",
        dry_run: false,
        batch_id: "mcp-simple-01",
        approved_payload_sha256: digest,
        items: [items[0]!],
      },
      gptOpts,
    ) as any;
    expect(committed.ok).toBe(true);
    expect(committed.counts.created).toBe(1);
    expect(existsSync(committed.receipt_path)).toBe(true);
  });
});
