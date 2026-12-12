// tests/memory-destination.test.ts — Contrato de destino de memory_add (visibilidad ≠ persistencia).
// Integración: `ISYMEM_BIN=<worktree ISyMem>/agent_memory.py bun test tests/memory-destination.test.ts`
// (sin ISYMEM_BIN usa el CLI instalado; los recibos del CLI solo aparecen con el CLI que los implementa).
import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalPath,
  classifyDestination,
  destinationMismatch,
  destinationWarnings,
  isEphemeralPath,
  isWithin,
  parseIndexed,
} from "../src/memory/destination";
import { memoryAdd, memoryRecall, resolveIsymemBin, showsExactSlug } from "../src/memory/service";

const hasIsymem = (() => {
  try {
    return Boolean(resolveIsymemBin());
  } catch {
    return false;
  }
})();

// El CLI de ISyMem define "compartido" como <ProjectRoot>/docs/agent/memory (REPO_MEM_LINK), no como
// cualquier ISYMEM_DIR: un banco temporal vía ISYMEM_DIR se clasifica como private_custom. Por eso el
// banco compartido aislado es <root>/proj/docs/agent/memory y se fija con ISYMEM_PROJECT_ROOT.
function isolatedEnv(root: string): Record<string, string | undefined> {
  const projectRoot = join(root, "proj");
  const sharedDir = join(projectRoot, "docs", "agent", "memory");
  const sharedState = join(root, "shared-state");
  const bridgeHome = join(root, "bridge-home");
  for (const d of [sharedDir, sharedState, bridgeHome]) mkdirSync(d, { recursive: true });
  return {
    ...process.env,
    CODEX_WEB_HTTP_HOME: bridgeHome,
    ISYMEM_PROJECT_ROOT: projectRoot,
    ISYMEM_STATE_DIR: sharedState,
    ISYMEM_AGENTS_DIR: join(root, "agents"),
    NODE_ENV: "test",
  };
}

// Base persistente (fuera de tmp) para casos que deben clasificarse como persistentes. En el runner de
// Windows ~/.cache no existe: crearlo antes evita ENOENT en mkdtemp.
function persistentTmp(prefix: string): string {
  const parent = join(homedir(), ".cache");
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, prefix));
}

// ─── Unitarios del módulo puro ───────────────────────────────────────────────
describe("destination.ts (puro)", () => {
  it("isWithin compara por componentes, no por prefijo de texto", () => {
    expect(isWithin("/a/b/c", "/a/b")).toBe(true);
    expect(isWithin("/a/b", "/a/b")).toBe(true);
    expect(isWithin("/a/bc", "/a/b")).toBe(false); // hermano con prefijo común: NO dentro
    expect(isWithin("/a/../etc", "/a/b")).toBe(false);
  });

  it("una ruta bajo tmp es efímera; un nombre con 'tmp' en una ruta persistente no lo es", () => {
    const env = {};
    expect(isEphemeralPath(join(tmpdir(), "x-bank"), env)).toBe(true);
    expect(isEphemeralPath("/home/someone/tmp-notes-bank", {})).toBe(false);
  });

  it("classifyDestination: banco compartido por symlink se reconoce como shared (canónico)", () => {
    const base = persistentTmp("isymcp-dest-unit-");
    try {
      const shared = join(base, "shared");
      mkdirSync(shared);
      const alias = join(base, "alias");
      symlinkSync(shared, alias, "junction"); // junction: dir link sin privilegios en Windows; en POSIX se ignora
      const r = classifyDestination({ space: "agent", logicalBank: "agent:x", bankDir: alias, sharedDir: shared, env: {} });
      expect(r.visibility).toBe("shared");
      expect(r.discoverable_by_others).toBe(true);
      expect(r.persistence).toBe("persistent");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("classifyDestination: sharedDir null nunca compara contra el cwd", () => {
    const r = classifyDestination({ space: "agent", logicalBank: "agent:x", bankDir: process.cwd(), sharedDir: null, env: {} });
    expect(r.visibility).toBe("agent_private");
    expect(r.discoverable_by_others).toBe(false);
  });

  it("privado persistente: visibilidad privada y persistencia persistente son ejes independientes", () => {
    const base = persistentTmp("isymcp-dest-unit-");
    try {
      const r = classifyDestination({ space: "agent", logicalBank: "agent:chatgpt", bankDir: base, sharedDir: null, env: {} });
      expect(r).toMatchObject({ visibility: "agent_private", persistence: "persistent", discoverable_by_others: false });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("destinationMismatch fija el contrato sin escribir", () => {
    expect(destinationMismatch("shared", "agent")).toContain("DESTINATION_MISMATCH expected=shared actual=agent");
    expect(destinationMismatch("private", "shared")).toContain("expected=private actual=shared");
    expect(destinationMismatch("shared", "shared")).toBeNull();
    expect(destinationMismatch(undefined, "agent")).toBeNull();
  });

  it("destinationWarnings: DESTINATION_IMPLICIT solo para destino implícito de nota de proyecto no compartida", () => {
    const priv = { space: "agent", logical_bank: "agent:chatgpt", visibility: "agent_private", persistence: "persistent", discoverable_by_others: false } as const;
    const implicit = destinationWarnings({ receipt: priv, implicitSpace: true, projectNote: true });
    expect(implicit.map((w) => w.code)).toEqual(["DESTINATION_IMPLICIT"]);
    expect(implicit[0].ask).toContain("¿Guardar en shared o mantener privada en agent:chatgpt?");
    expect(destinationWarnings({ receipt: priv, implicitSpace: false, projectNote: true })).toEqual([]);
    expect(destinationWarnings({ receipt: priv, implicitSpace: true, projectNote: false })).toEqual([]);
    const shared = { ...priv, logical_bank: "shared", visibility: "shared", discoverable_by_others: true } as const;
    expect(destinationWarnings({ receipt: shared, implicitSpace: true, projectNote: true })).toEqual([]);
  });

  it("showsExactSlug: solo el archivo exacto cuenta como existente, no un prefijo resuelto por show", () => {
    expect(showsExactSlug("# File: /b/hub-intent-gus.md\n# type=project", "hub-intent")).toBe(false);
    expect(showsExactSlug("# File: /b/hub-intent-gus.md\n# type=project", "hub-intent-gus")).toBe(true);
    expect(showsExactSlug("Memory 'x' not found", "x")).toBe(false);
  });

  it("parseIndexed lee el recibo del CLI; ausente en CLIs anteriores", () => {
    expect(parseIndexed("MEMORY CREATED\nDESTINATION: visibility=shared persistence=persistent discoverable_by_others=yes indexed=yes bank=/x")).toBe("yes");
    expect(parseIndexed("MEMORY CREATED\n")).toBeNull();
  });
});

// ─── Integración con ISyMem ──────────────────────────────────────────────────
describe.skipIf(!hasIsymem)("memory_add destino × ISyMem", () => {
  let tmp: string;
  let env: Record<string, string | undefined>;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "isymcp-dest-test-"));
    env = isolatedEnv(tmp);
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const intentGus = (extra: Record<string, unknown> = {}) => ({
    agent: "chatgpt",
    slug: "intent-gus",
    name: "Intent GUS",
    desc: "Hipótesis de núcleo neuronal ~1M con IntentLang",
    project: "intent-gus",
    type: "project" as const,
    body: "Propuesta de modelo ~1M sobre IntentLang e ISyInfer. Hipótesis, sin resultados.",
    evidence: "hypothesis" as const,
    source: "Conversación 2026-12-10",
    ...extra,
  });

  it("INCIDENTE Intent GUS: nota de proyecto sin space queda privada, avisa DESTINATION_IMPLICIT y otro agente no la encuentra", () => {
    const res = memoryAdd(intentGus(), { env });
    expect(res.ok).toBe(true);
    expect(res.space).toBe("agent"); // compatibilidad: el default no cambia
    const dest = res.destination as Record<string, unknown>;
    expect(dest).toMatchObject({ visibility: "agent_private", discoverable_by_others: false, logical_bank: "agent:chatgpt" });
    const warnings = res.warnings as Array<{ code: string }>;
    expect(warnings.map((w) => w.code)).toContain("DESTINATION_IMPLICIT");
    // La nota está en el banco del agente, no en el compartido.
    const agentNote = join(tmp, "agents", "chatgpt", "bank", "intent-gus.md");
    expect(existsSync(agentNote)).toBe(true);
    expect(existsSync(join(tmp, "proj", "docs", "agent", "memory", "intent-gus.md"))).toBe(false);
    // Adversarial negativo: otro agente (astra) no la ve por título ni por término.
    const other = memoryRecall({ query: "Intent GUS IntentLang neuronal", agent: "astra" }, { env });
    expect(JSON.stringify(other)).not.toContain("intent-gus");
  });

  it("publicación explícita: space='shared' + destination='shared' queda descubrible por otro agente", () => {
    const res = memoryAdd(intentGus({ space: "shared", destination: "shared", slug: "intent-gus-shared" }), { env });
    expect(res.ok).toBe(true);
    expect(res.destination).toMatchObject({ visibility: "shared", discoverable_by_others: true });
    expect((res.warnings as Array<{ code: string }>).map((w) => w.code)).not.toContain("DESTINATION_IMPLICIT");
    expect(existsSync(join(tmp, "proj", "docs", "agent", "memory", "intent-gus-shared.md"))).toBe(true);
    const other = memoryRecall({ query: "Intent GUS IntentLang neuronal", agent: "astra" }, { env });
    expect(JSON.stringify(other)).toContain("intent-gus-shared");
  });

  it("contrato destination='shared' sin space compartido: rechaza y no escribe nada", () => {
    const res = memoryAdd(intentGus({ destination: "shared" }), { env });
    expect(res.ok).toBe(false);
    expect(String(res.error)).toContain("DESTINATION_MISMATCH expected=shared actual=agent");
    expect(existsSync(join(tmp, "agents", "chatgpt", "bank", "intent-gus.md"))).toBe(false);
    expect(existsSync(join(tmp, "proj", "docs", "agent", "memory", "intent-gus.md"))).toBe(false);
  });

  it("contrato destination='private' sobre space='shared': rechaza y no escribe en el compartido", () => {
    const res = memoryAdd(intentGus({ space: "shared", destination: "private", slug: "no-publicar" }), { env });
    expect(res.ok).toBe(false);
    expect(String(res.error)).toContain("expected=private actual=shared");
    expect(existsSync(join(tmp, "proj", "docs", "agent", "memory", "no-publicar.md"))).toBe(false);
  });

  it("agente explícito (space='agent') no dispara DESTINATION_IMPLICIT: privado por decisión, sin promoción", () => {
    const res = memoryAdd(intentGus({ space: "agent", slug: "intent-gus-explicit" }), { env });
    expect(res.ok).toBe(true);
    expect((res.warnings as Array<{ code: string }>).map((w) => w.code)).not.toContain("DESTINATION_IMPLICIT");
    expect(res.destination).toMatchObject({ visibility: "agent_private", discoverable_by_others: false });
    expect(existsSync(join(tmp, "proj", "docs", "agent", "memory", "intent-gus-explicit.md"))).toBe(false);
  });

  it("persistencia separada de visibilidad: banco privado en una ruta no temporal es persistente", () => {
    const persistentRoot = mkdtempSync(join(homedir(), ".cache", "isymcp-dest-int-"));
    try {
      const penv = isolatedEnv(persistentRoot);
      const res = memoryAdd(intentGus({ slug: "persist-check" }), { env: penv });
      expect(res.ok).toBe(true);
      expect(res.destination).toMatchObject({ visibility: "agent_private", persistence: "persistent" });
      expect((res.warnings as Array<{ code: string }>).map((w) => w.code)).not.toContain("DESTINATION_EPHEMERAL");
    } finally {
      rmSync(persistentRoot, { recursive: true, force: true });
    }
  });

  it("banco privado bajo tmp: DESTINATION_EPHEMERAL aunque sea privado (y viceversa en compartido)", () => {
    const res = memoryAdd(intentGus({ slug: "tmp-check" }), { env });
    expect(res.ok).toBe(true);
    expect(res.destination).toMatchObject({ persistence: "ephemeral" });
    expect((res.warnings as Array<{ code: string }>).map((w) => w.code)).toContain("DESTINATION_EPHEMERAL");
  });

  it("el indexado se reporta desde el recibo del CLI cuando está disponible", () => {
    const res = memoryAdd(intentGus({ space: "shared", destination: "shared", slug: "indexed-check" }), { env });
    expect(res.ok).toBe(true);
    const indexed = (res.destination as { indexed: string | null }).indexed;
    expect(indexed === null || indexed === "yes" || indexed === "via-hub" || indexed === "ledger").toBe(true);
  });

  it("symlink que apunta a tmp: la ruta persistente aparente se clasifica efímera", () => {
    const persistentRoot = mkdtempSync(join(homedir(), ".cache", "isymcp-dest-link-"));
    const target = mkdtempSync(join(tmpdir(), "isymcp-dest-target-"));
    try {
      const penv = isolatedEnv(persistentRoot);
      const agentsLink = join(persistentRoot, "agents-link");
      symlinkSync(target, agentsLink);
      penv.ISYMEM_AGENTS_DIR = agentsLink;
      const res = memoryAdd(intentGus({ slug: "linked" }), { env: penv });
      expect(res.ok).toBe(true);
      expect(res.destination).toMatchObject({ persistence: "ephemeral" });
    } finally {
      rmSync(persistentRoot, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("idempotencia: reintentar la misma nota compartida no reescribe ni duplica el cuerpo", () => {
    const first = memoryAdd(intentGus({ space: "shared", destination: "shared", slug: "idem-1" }), { env });
    expect(first.ok).toBe(true);
    const again = memoryAdd(intentGus({ space: "shared", destination: "shared", slug: "idem-1" }), { env });
    expect(again.ok).toBe(true);
    expect(again.idempotent).toBe(true);
    const raw = readFileSync(join(tmp, "proj", "docs", "agent", "memory", "idem-1.md"), "utf8");
    expect(raw.split("Propuesta de modelo").length - 1).toBe(1);
  });

  it("conflicto: mismo slug con contenido distinto devuelve error explícito y no sobrescribe", () => {
    const first = memoryAdd(intentGus({ space: "shared", destination: "shared", slug: "idem-2" }), { env });
    expect(first.ok).toBe(true);
    const other = memoryAdd(
      intentGus({ space: "shared", destination: "shared", slug: "idem-2", body: "Texto completamente distinto." }),
      { env },
    );
    expect(other.ok).toBe(false);
    expect(String(other.error)).toContain("CONFLICTO");
    const raw = readFileSync(join(tmp, "proj", "docs", "agent", "memory", "idem-2.md"), "utf8");
    expect(raw).not.toContain("Texto completamente distinto.");
  });

  it("slug nuevo que es prefijo de uno existente: se escribe, sin CONFLICTO ni falso idempotente", () => {
    const largo = memoryAdd(intentGus({ space: "shared", destination: "shared", slug: "prefijo-largo" }), { env });
    expect(largo.ok).toBe(true);
    const corto = memoryAdd(intentGus({ space: "shared", destination: "shared", slug: "prefijo" }), { env });
    expect(corto.ok).toBe(true);
    expect(corto.idempotent).toBeUndefined();
    expect(existsSync(join(tmp, "proj", "docs", "agent", "memory", "prefijo.md"))).toBe(true);
  });

  it("canonicalPath no lanza con rutas inexistentes", () => {
    expect(typeof canonicalPath(join(tmp, "no-existe"))).toBe("string");
    writeFileSync(join(tmp, "x"), "");
  });
});
