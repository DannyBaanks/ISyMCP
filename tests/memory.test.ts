// tests/memory.test.ts — Pruebas end-to-end aisladas para ISyMem × ISyMCP.
import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MEMORY_TRUST_NOTICE,
  readMemoryAudit,
  writeMemoryPolicy,
} from "../src/memory/policy";
import {
  memoryAdd,
  memoryContext,
  memoryForget,
  memoryHistory,
  memoryProjects,
  memoryRecall,
  memoryShow,
  memoryUpdate,
} from "../src/memory/service";
import { dispatchIsyMcpAction, ISYMCP_GLOSSARY } from "../src/mcp/gateway";

function isolatedEnv(root: string): Record<string, string | undefined> {
  const sharedDir = join(root, "shared-bank");
  const sharedState = join(root, "shared-state");
  const agentsDir = join(root, "agents");
  const bridgeHome = join(root, "bridge-home");
  mkdirSync(sharedDir, { recursive: true });
  mkdirSync(sharedState, { recursive: true });
  mkdirSync(bridgeHome, { recursive: true });
  return {
    ...process.env,
    CODEX_WEB_HTTP_HOME: bridgeHome,
    ISYMEM_DIR: sharedDir,
    ISYMEM_STATE_DIR: sharedState,
    ISYMEM_AGENTS_DIR: agentsDir,
    NODE_ENV: "test",
  };
}

describe("ISyMem × ISyMCP", () => {
  let tmp: string;
  let env: Record<string, string | undefined>;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "isymcp-memory-test-"));
    env = isolatedEnv(tmp);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("MEM-01: guarda en espacio personal por defecto sin contaminar el banco compartido y persiste entre llamadas", () => {
    const addRes = memoryAdd(
      {
        agent: "chatgpt",
        slug: "malbolge-opt-hypothesis",
        name: "Hipótesis optimización Malbolge",
        desc: "Observación inicial de ChatGPT sobre el loop ternario",
        project: "malbolge",
        body: "Hipótesis: desenrollar el dispatch ternario reduce saltos en 12%.",
        evidence: "hypothesis",
        source: "chatgpt conversation",
        revision: "311adbc",
      },
      { env },
    );
    expect(addRes.ok).toBe(true);
    expect(addRes.space).toBe("agent");
    expect(addRes.agent).toBe("chatgpt");

    // El banco compartido NO debe contener la hipótesis personal de ChatGPT.
    expect(existsSync(join(tmp, "shared-bank", "malbolge-opt-hypothesis.md"))).toBe(false);
    expect(existsSync(join(tmp, "agents", "chatgpt", "bank", "malbolge-opt-hypothesis.md"))).toBe(true);

    // Simula un chat nuevo: recall recupera el recuerdo con space='all' y aviso CONTEXT_ONLY.
    const recallRes = memoryRecall({ query: "malbolge dispatch ternario", agent: "chatgpt" }, { env });
    expect(recallRes.ok).toBe(true);
    expect(recallRes.trust_notice).toBe(MEMORY_TRUST_NOTICE);
    expect((recallRes.total_hits as number)).toBeGreaterThanOrEqual(1);
    const spaces = recallRes.spaces as Record<string, any>;
    expect(spaces["agent:chatgpt"].hits).toBeGreaterThanOrEqual(1);
    expect(spaces.shared.hits).toBe(0);

    // memory_show devuelve metadatos estructurados + contenido completo.
    const showRes = memoryShow({ slug: "malbolge-opt-hypothesis", agent: "chatgpt" }, { env });
    expect(showRes.ok).toBe(true);
    const match = (showRes.matches as any[])[0];
    expect(match.space).toBe("agent");
    expect(match.metadata.evidence).toBe("hypothesis");
    expect(match.metadata.revision).toBe("311adbc");
  });

  it("MEM-02: interoperabilidad multi-agente (Gemini guarda en shared, ChatGPT recupera, Codex verifica y actualiza evidencia)", () => {
    // 1. Gemini guarda un hallazgo en el banco compartido
    const gem = memoryAdd(
      {
        space: "shared",
        agent: "gemini",
        author: "gemini",
        project: "isymcp",
        slug: "mcp-annotations-drop",
        name: "ChatGPT descarta tools con annotations",
        desc: "OpenAI descarta silenciosamente tools cuyo tools/list incluye annotations",
        body: "Medido en tools/list: 23 presentes sin annotations, 22 ausentes con annotations.",
        evidence: "observed",
        source: "mcp-trace.log",
        revision: "d1d1bcb",
      },
      { env },
    );
    expect(gem.ok).toBe(true);

    // 2. ChatGPT lo recupera desde otro agente sin conocer el slug exacto
    const gptRecall = memoryRecall({ query: "annotations descarta tools", agent: "chatgpt" }, { env });
    expect(gptRecall.ok).toBe(true);
    expect((gptRecall.spaces as any).shared.hits).toBeGreaterThanOrEqual(1);

    // 3. Codex lo verifica y sube su nivel de evidencia a demonstrated
    const codexUpd = memoryUpdate(
      {
        space: "shared",
        agent: "codex",
        author: "codex",
        slug: "mcp-annotations-drop",
        body: "Verificado con sonda stdio directa y suite de regresión.",
        evidence: "demonstrated",
        verified_by: "codex",
        revision: "311adbc",
      },
      { env },
    );
    expect(codexUpd.ok).toBe(true);

    const shown = memoryShow({ slug: "mcp-annotations-drop", space: "shared", agent: "chatgpt" }, { env });
    expect(shown.ok).toBe(true);
    const meta = (shown.matches as any[])[0].metadata;
    expect(meta.evidence).toBe("demonstrated");
    expect(meta.verified_by).toBe("codex");
    expect(meta.revision).toBe("311adbc");
  });

  it("MEM-03: promote sube una hipótesis personal verificada al banco compartido", () => {
    memoryAdd(
      {
        space: "agent",
        agent: "chatgpt",
        slug: "kv-cache-quant",
        name: "KV cache Q4",
        desc: "Experimento KV cache Q4 en ISyInfer",
        project: "isyinfer",
        body: "Observado ahorro de 42% VRAM sin pérdida en smoke test.",
        evidence: "hypothesis",
      },
      { env },
    );

    const promoted = memoryUpdate(
      {
        mode: "promote",
        agent: "chatgpt",
        author: "codex",
        slug: "kv-cache-quant",
        evidence: "verified",
        verified_by: "codex",
        revision: "abc1234",
      },
      { env },
    );
    expect(promoted.ok).toBe(true);
    expect(promoted.to).toBe("shared");
    expect(existsSync(join(tmp, "shared-bank", "kv-cache-quant.md"))).toBe(true);

    const shown = memoryShow({ slug: "kv-cache-quant", space: "shared" }, { env });
    expect(shown.ok).toBe(true);
    expect((shown.matches as any[])[0].metadata.evidence).toBe("verified");
  });

  it("MEM-04: anclas L2 en ledger (memory_add kind=todo -> memory_context -> memory_update close)", () => {
    const added = memoryAdd(
      {
        space: "shared",
        agent: "chatgpt",
        project: "isymcp",
        kind: "todo",
        text: "Probar persistencia real entre dos chats de ChatGPT",
        evidence: "observed",
      },
      { env },
    );
    expect(added.ok).toBe(true);
    const idMatch = String(added.output).match(/@todo#([0-9a-f]{4,8})/i);
    expect(idMatch).not.toBeNull();
    const anchorId = idMatch![1]!;

    const ctx = memoryContext({ project: "isymcp", kinds: ["open"], space: "shared" }, { env });
    expect(ctx.ok).toBe(true);
    expect((ctx.spaces as any).shared.anchors).toContain(`@todo#${anchorId}`);

    const closed = memoryUpdate(
      {
        space: "shared",
        agent: "codex",
        mode: "close",
        anchor_id: anchorId,
        note: "verificado en CI",
      },
      { env },
    );
    expect(closed.ok).toBe(true);
    expect(String(closed.output)).toContain(`@done#${anchorId}`);

    const projList = memoryProjects({ space: "shared" }, { env });
    expect(projList.ok).toBe(true);
    expect((projList.spaces as any).shared.projects.some((p: any) => p.project === "isymcp")).toBe(true);
  });

  it("MEM-05: memory_forget archiva (no borra) en agent, deniega shared por defecto y deja historial", () => {
    memoryAdd(
      {
        space: "agent",
        agent: "chatgpt",
        slug: "nota-temporal",
        name: "Nota temporal",
        desc: "Borrador que luego archivaremos",
        body: "Contenido inicial.",
      },
      { env },
    );
    memoryUpdate(
      {
        space: "agent",
        agent: "chatgpt",
        slug: "nota-temporal",
        body: "Segunda revisión para generar snapshot.",
      },
      { env },
    );

    const forgot = memoryForget({ slug: "nota-temporal", space: "agent", agent: "chatgpt", reason: "obsoleta" }, { env });
    expect(forgot.ok).toBe(true);
    expect(forgot.action).toBe("archived_non_destructive");
    expect(existsSync(join(tmp, "agents", "chatgpt", "bank", "nota-temporal.md"))).toBe(false);
    const archDir = join(tmp, "agents", "chatgpt", "state", "archive");
    expect(readdirSync(archDir).some((f) => f.startsWith("nota-temporal."))).toBe(true);

    const hist = memoryHistory({ slug: "nota-temporal", space: "agent", agent: "chatgpt" }, { env });
    expect(hist.ok).toBe(true);
    expect(String((hist.spaces as any)["agent:chatgpt"].snapshots)).toContain("archived");

    // En shared, forget está DENEGADO por defecto
    memoryAdd(
      {
        space: "shared",
        slug: "hecho-compartido",
        name: "Hecho compartido",
        desc: "No debe archivarse sin permiso",
        body: "Dato verificado.",
      },
      { env },
    );
    const denied = memoryForget({ slug: "hecho-compartido", space: "shared", agent: "chatgpt" }, { env });
    expect(denied.ok).toBe(false);
    expect(String(denied.error)).toContain("DENIED");
    expect(existsSync(join(tmp, "shared-bank", "hecho-compartido.md"))).toBe(true);

    // Si el operador habilita forget_shared explícitamente, archiva (nunca borra)
    writeMemoryPolicy({ forget_shared: true }, env);
    const allowed = memoryForget({ slug: "hecho-compartido", space: "shared", agent: "chatgpt" }, { env });
    expect(allowed.ok).toBe(true);
  });

  it("MEM-06: política revocable en vivo, rechazo de secretos, anti-traversal y auditoría", () => {
    // 1. Secretos rechazados por ISyMem (construido en runtime para no incluir literales en el repo)
    const fakeSecret = ["sk", "ant", "1234567890abcdefghijklmno"].join("-");
    const secretRes = memoryAdd(
      {
        space: "agent",
        agent: "chatgpt",
        slug: "leak-attempt",
        name: "Leak",
        desc: "No debería guardarse",
        body: `token = ${fakeSecret}`,
      },
      { env },
    );
    expect(secretRes.ok).toBe(false);
    expect(String(secretRes.error)).toContain("REFUSED");

    // 2. Traversal rechazado
    expect(() => memoryShow({ slug: "../../etc/passwd" }, { env })).toThrow(/inválido/);
    expect(() => memoryContext({ project: "../secret" }, { env })).toThrow(/inválido/);

    // 3. Revocación de write_shared en vivo
    writeMemoryPolicy({ write_shared: false }, env);
    const deniedShared = memoryAdd(
      { space: "shared", slug: "blocked", name: "Blocked", desc: "Blocked", body: "x" },
      { env },
    );
    expect(deniedShared.ok).toBe(false);
    expect(String(deniedShared.error)).toContain("DENIED");

    // 4. Apagado global en vivo
    writeMemoryPolicy({ enabled: false }, env);
    const deniedAll = memoryProjects({ space: "all" }, { env });
    expect(deniedAll.ok).toBe(false);
    expect(String(deniedAll.error)).toContain("DENIED");

    // 5. Auditoría registró las llamadas y las denegaciones sin filtrar el secreto
    const audit = readMemoryAudit(50, env);
    expect(audit.length).toBeGreaterThanOrEqual(3);
    expect(audit.some((a) => a.tool === "memory_add" && a.decision === "deny" && a.reason === "write_shared_disabled")).toBe(true);
    expect(audit.some((a) => a.tool === "memory_projects" && a.decision === "deny" && a.reason === "memory_disabled")).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(fakeSecret);
  });

  it("MEM-07: familia memory expuesta en el Universal Gateway y servidor stdio isymcp-memory sin annotations", async () => {
    expect(ISYMCP_GLOSSARY.families.memory).toBeDefined();
    expect(Object.keys(ISYMCP_GLOSSARY.families.memory!.actions)).toEqual([
      "memory.projects",
      "memory.context",
      "memory.recall",
      "memory.show",
      "memory.add",
      "memory.update",
      "memory.history",
      "memory.forget",
    ]);

    const desc = await dispatchIsyMcpAction("describe", { name: "memory_recall" });
    expect(desc.ok).toBe(true);
    expect((desc.result as any).action).toBe("memory.recall");

    // Sonda MCP stdio directa sobre src/mcp/memory.ts: 8 tools exactas y CERO annotations (@rule#2ede).
    const initMsg = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
    });
    const listMsg = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const proc = spawnSync("bun", ["run", "src/mcp/memory.ts"], {
      cwd: join(import.meta.dir, ".."),
      input: `${initMsg}\n${listMsg}\n`,
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(proc.status).toBe(0);
    const lines = proc.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l));
    const listResp = lines.find((m) => m.id === 2);
    expect(listResp).toBeDefined();
    const tools = listResp.result.tools as Array<Record<string, unknown>>;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "memory_add",
      "memory_context",
      "memory_forget",
      "memory_history",
      "memory_projects",
      "memory_recall",
      "memory_show",
      "memory_update",
    ]);
    // Garantizar que ninguna tool anuncia `annotations` (ChatGPT las descartaría silenciosamente).
    expect(tools.every((t) => !("annotations" in t))).toBe(true);
  });
});
