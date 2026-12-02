import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parsePlaybook, platformGuide, playbookPath, section, tierOf } from "../src/design/playbook";
import { review } from "../src/design/review";
import { runDesign } from "../src/design/register";
import { getJob, startTypecheck, waitJob } from "../src/design/typecheck";

const MD = `# Teacher Claude · ISyCo Design Playbook (v9.9)

## 0. Procedencia
Texto de procedencia.

## 1. Checklist (4 reglas, por prioridad)

**MUST — accesibilidad.**

3. **Todo texto escala.** \`CORREGIDO\`
4. **Objetivos ≥ 44 pt.** \`DEMOSTRADO\`

**SHOULD — prácticas.**

13. **Tokens, no números sueltos.** \`DEMOSTRADO\`
14. **Shape lock.** \`CORREGIDO\`

**[PREF-DANNY] — revisable.**

25. **Español claro.** \`DEMOSTRADO\`

## 2. Las reglas, ampliadas

### R3. Todo texto escala
- Cómo: text styles.

### R4. Objetivos ≥ 44 pt
- Cómo: frame minHeight 44.

## 4. Plantilla para editar una interfaz existente
PROBLEMA / PARCHE.

## 5. iOS / SwiftUI
Controles del sistema.

## 6. Otras plataformas
Los principios viajan.

**Web / PWA** — algo:
- rem y tokens.

**TUI** — otro:
- 80 columnas.

## 8. Rúbrica de revisión
| Eje | PASA si… |
`;

const pb = parsePlaybook(MD, "fixture.md");

describe("playbook parser", () => {
  test("versión, secciones, reglas y checklist con tier", () => {
    expect(pb.version).toBe("9.9");
    expect(pb.sections.map((s) => s.key)).toEqual(["0", "1", "2", "4", "5", "6", "8"]);
    expect([...pb.rules.keys()]).toEqual([3, 4]);
    expect(pb.checklist.map((c) => [c.n, c.tier, c.evidence])).toEqual([
      [3, "MUST", "CORREGIDO"],
      [4, "MUST", "DEMOSTRADO"],
      [13, "SHOULD", "DEMOSTRADO"],
      [14, "SHOULD", "CORREGIDO"],
      [25, "PREF", "DEMOSTRADO"],
    ]);
    expect(tierOf(pb, 14)).toBe("SHOULD");
    expect(section(pb, "§8")?.title).toContain("Rúbrica");
    expect(section(pb, "plantilla")?.key).toBe("4");
  });

  test("guía de plataforma: bloque propio + principios comunes, sin mezclar otras", () => {
    const web = platformGuide(pb, "web")!;
    expect(web).toContain("Los principios viajan");
    expect(web).toContain("rem y tokens");
    expect(web).not.toContain("80 columnas");
    expect(platformGuide(pb, "ios")).toContain("Controles del sistema");
    expect(platformGuide(pb, "android")).toBeNull();
  });
});

describe("review", () => {
  test("Swift: fuente fija < 11, radio crudo, botón < 44, onTapGesture, bucle sin Reduce Motion", () => {
    const swift = [
      'Text("hola").font(.system(size: 9))',
      "RoundedRectangle(cornerRadius: 12)",
      "Button(action: x) { Image(systemName: \"x\") }.frame(width: 30, height: 30)",
      "HStack { }.onTapGesture { go() }",
      "// .font(.system(size: 6)) en un comentario no cuenta",
      "withAnimation(.easeInOut.repeatForever()) { }",
      ".font(OCTypography.body)",
    ].join("\n");
    const r = review(pb, swift, "View.swift");
    const rules = r.findings.map((f) => `${f.rule}@${f.line}`);
    expect(rules).toContain("R3@1");
    expect(rules).toContain("R14@2");
    expect(rules).toContain("R4@3");
    expect(rules).toContain("R5@4");
    expect(rules).toContain("R6@6");
    expect(rules.some((x) => x.endsWith("@5") || x.endsWith("@7"))).toBe(false);
    expect(r.findings[0]!.tier).toBe("MUST");
    expect(r.findings.find((f) => f.rule === "R3")!.message).toContain("< 11");
  });

  test("Web: replaceChildren con null, px, hex suelto, outline sin focus-visible", () => {
    const js = "el.replaceChildren(title, ok ? badge : null);\nel.replaceChildren(a, b);";
    const r1 = review(pb, js, "app.js");
    expect(r1.findings.map((f) => `${f.rule}@${f.line}`)).toEqual(["§6-dom-null@1"]);
    const css = [":root { --brand: #0a7; }", ".a { font-size: 10px; color: #fff; }", ".b:focus { outline: none; }"].join("\n");
    const r2 = review(pb, css, "app.css");
    const rules = r2.findings.map((f) => `${f.rule}@${f.line}`);
    expect(rules).toContain("R3@2");
    expect(rules).toContain("R13@2");
    expect(rules).toContain("R7@3");
    expect(rules).not.toContain("R13@1");
  });

  test("tope de hallazgos y lista de NO VERIFICADO", () => {
    const many = Array.from({ length: 10 }, () => ".font(.system(size: 8))").join("\n");
    const r = review(pb, many, "A.swift", 3);
    expect(r.findings.length).toBe(3);
    expect(r.truncated).toBe(true);
    expect(r.counts.R3).toBe(10);
    expect(r.not_verified.join(" ")).toContain("R10");
  });
});

describe("runDesign", () => {
  const dir = mkdtempSync(join(tmpdir(), "design-test-"));
  const path = join(dir, "PLAYBOOK.md");
  writeFileSync(path, MD);
  const textOf = (r: { content: { text: string }[] }) => r.content[0]!.text;

  test("rule, rubric, platform y errores claros", async () => {
    const rule = await runDesign({ action: "rule", rule: 4 }, path);
    expect(textOf(rule)).toContain("[MUST]");
    expect(textOf(rule)).toContain("minHeight 44");
    expect(textOf(await runDesign({ action: "rubric" }, path))).toContain("PASA si");
    expect(textOf(await runDesign({ action: "platform", platform: "tui" }, path))).toContain("80 columnas");
    const missing = await runDesign({ action: "rule", rule: 99 }, path);
    expect((missing as { isError?: boolean }).isError).toBe(true);
    const nofile = await runDesign({ action: "overview" }, join(dir, "no.md"));
    expect((nofile as { isError?: boolean }).isError).toBe(true);
  });

  test("review por content devuelve JSON con sha del playbook", async () => {
    const out = JSON.parse(textOf(await runDesign({ action: "review", content: ".font(.system(size: 7))", filename: "X.swift" }, path)));
    expect(out.ok).toBe(true);
    expect(out.playbook.sha256).toHaveLength(64);
    expect(out.findings[0].rule).toBe("R3");
  });

  test("typecheck sin Sources/ falla cerrado", async () => {
    const out = await runDesign({ action: "typecheck", worktree: dir }, path);
    expect((out as { isError?: boolean }).isError).toBe(true);
    expect(JSON.parse(textOf(out)).note).toContain("Sources/");
  });
});

test("typecheck lento devuelve job_id y luego el resultado", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const job = startTypecheck("/x", async (w) => {
    await gate;
    return { ok: true, worktree: w, errors: [], error_count: 0, files: 1, duration_ms: 1 };
  });
  await waitJob(job, 300);
  expect(job.result).toBeNull();
  expect(getJob(job.id)).toBe(job);
  release();
  await waitJob(job, 2000);
  expect(job.result?.ok).toBe(true);
});

// Solo en la máquina de Danny: cada regla de la checklist tiene su ampliación, numeradas 1..N sin huecos.
const real = playbookPath();
test.skipIf(!existsSync(real))("playbook real: checklist y reglas ampliadas coinciden", () => {
  const { loadPlaybook } = require("../src/design/playbook");
  const p = loadPlaybook(real);
  const nums = p.checklist.map((c: { n: number }) => c.n);
  expect(nums.length).toBeGreaterThan(0);
  expect(nums).toEqual(nums.map((_: number, i: number) => i + 1));
  expect([...p.rules.keys()].sort((a, b) => a - b)).toEqual(nums);
  for (const k of ["1", "4", "5", "6", "7", "8"]) expect(section(p, k)).toBeDefined();
  for (const plat of ["ios", "web", "desktop", "android", "tui"] as const) expect(platformGuide(p, plat)).toBeTruthy();
});
