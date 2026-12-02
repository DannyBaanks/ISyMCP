// src/design/review.ts — Revisión estática de una interfaz contra el playbook.
//
// Son heurísticas de texto: encuentran sospechosos para la rúbrica (§8), no la sustituyen.
// Lo visual (captura, contraste real, a11y-XL, medidas en dispositivo) queda NO VERIFICADO (R10).
import { extname } from "node:path";
import type { Playbook, Tier } from "./playbook";
import { tierOf } from "./playbook";

export interface Finding {
  rule: string; // "R3", "R14", "§6-dom-null"...
  tier: Tier;
  line: number;
  snippet: string;
  message: string;
}

export interface ReviewResult {
  kind: "swift" | "web" | "unknown";
  findings: Finding[];
  counts: Record<string, number>;
  truncated: boolean;
  not_verified: string[];
}

type Lang = ReviewResult["kind"];

export function langOf(filename: string): Lang {
  const ext = extname(filename).toLowerCase();
  if (ext === ".swift") return "swift";
  if ([".js", ".mjs", ".ts", ".tsx", ".jsx", ".html", ".htm", ".css", ".scss", ".vue", ".svelte"].includes(ext)) return "web";
  return "unknown";
}

interface LineCheck {
  rule: string;
  re: RegExp;
  message: (m: RegExpExecArray, line: string) => string | null;
}

const num = (s: string | undefined) => Number.parseFloat(s ?? "NaN");

const SWIFT: LineCheck[] = [
  {
    rule: "R3",
    re: /\.font\(\.system\(size:\s*([\d.]+)/,
    message: (m) =>
      num(m[1]) < 11
        ? `Tamaño fijo de ${m[1]} pt (< 11 pt) y no escala con Dynamic Type: usa un text style (caption2…).`
        : `Tamaño fijo de ${m[1]} pt: no escala con Dynamic Type; usa un token de OCTypography o un text style.`,
  },
  {
    rule: "R14",
    re: /(?:\.cornerRadius\(\s*|cornerRadius:\s*)(\d[\d.]*)/,
    message: (m) => `Radio crudo ${m[1]}: usa la escala OCRadius / OCRoundRect (shape lock).`,
  },
  {
    rule: "R4",
    re: /\.frame\([^)]*\b(?:height|minHeight|width|minWidth):\s*(\d[\d.]*)/,
    message: (m, line) =>
      num(m[1]) < 44 && /Button|button|\.onTapGesture/.test(line)
        ? `Control con lado ${m[1]} pt (< 44): el área tocable debe ser ≥ 44×44 pt (crece la fila, no el icono).`
        : null,
  },
  {
    rule: "R5",
    re: /\.onTapGesture\b/,
    message: () => "onTapGesture: si esto es una acción, debe ser un Button real con etiqueta de accesibilidad combinada.",
  },
  {
    rule: "R13",
    re: /\b(?:UI)?Color\(\s*(?:red:|hex:|"#|#)/,
    message: () => "Color literal: usa los tokens de color del proyecto.",
  },
  {
    rule: "R13",
    re: /\.padding\((?:\.\w+,\s*)?(\d[\d.]*)\)|spacing:\s*(\d[\d.]*)/,
    message: (m) => {
      const v = num(m[1] ?? m[2]);
      return v > 0 ? `Espaciado suelto ${v}: usa OCSpacing.` : null;
    },
  },
  {
    rule: "R20",
    re: /\.(?:linear|easeIn)\b(?!Out)/,
    message: () => "Curva linear/easeIn: las entradas van en ease-out; springs para gestos (una curva de movimiento).",
  },
  {
    rule: "R8",
    re: /\.lineLimit\(1\)/,
    message: () => "lineLimit(1): comprueba que no corta un dato importante con texto largo, a11y-XL u otro idioma.",
  },
];

const WEB: LineCheck[] = [
  {
    rule: "§6-dom-null",
    re: /\.replaceChildren\(([^;]*)/,
    message: (m) =>
      /\bnull\b|\?|&&|\|\|/.test(m[1] ?? "")
        ? "replaceChildren con hijos que pueden ser null/false: pinta el texto «null». Filtra los hijos (fill() en ISyMarket be94966)."
        : null,
  },
  {
    rule: "R3",
    re: /font-size:\s*([\d.]+)px/,
    message: (m) =>
      num(m[1]) < 11
        ? `font-size ${m[1]}px (< 11): ilegible y no escala; usa rem.`
        : `font-size en px (${m[1]}px): usa rem para que el texto escale.`,
  },
  {
    rule: "R5",
    re: /<(?:div|span|li)\b[^>]*\bonclick=/i,
    message: () => "Elemento no interactivo con onclick: usa <button> (teclado, foco y lector de pantalla gratis).",
  },
  {
    rule: "R13",
    re: /^(?!\s*--[\w-]+\s*:).*?(?:color|background|border)[\w-]*\s*:\s*[^;]*#[0-9a-fA-F]{3,8}\b/,
    message: () => "Color hex suelto fuera de una custom property: define el token en :root y úsalo con var().",
  },
  {
    rule: "R14",
    re: /border-radius:\s*(\d[\d.]*)px/,
    message: (m) => `border-radius ${m[1]}px suelto: usa la escala de radios (var(--radius-*)).`,
  },
];

interface FileCheck {
  rule: string;
  when: (text: string) => boolean;
  message: string;
  anchor: RegExp;
}

const SWIFT_FILE: FileCheck[] = [
  {
    rule: "R6",
    when: (t) => /repeatForever/.test(t) && !/accessibilityReduceMotion|reduceMotion/i.test(t),
    message: "Animación en bucle sin guardia de Reduce Motion (@Environment(\\.accessibilityReduceMotion)).",
    anchor: /repeatForever/,
  },
  {
    rule: "R9",
    when: (t) => /"(?:Eliminar|Borrar|Desconectar|Delete|Remove|Cerrar sesión)[^"]*"/.test(t) && !/\.destructive/.test(t),
    message: "Hay una acción destructiva sin role: .destructive ni confirmación visible en este archivo.",
    anchor: /"(?:Eliminar|Borrar|Desconectar|Delete|Remove|Cerrar sesión)/,
  },
];

const WEB_FILE: FileCheck[] = [
  {
    rule: "R6",
    when: (t) => /@keyframes|animation:|requestAnimationFrame|from\s+["']three["']/.test(t) && !/prefers-reduced-motion/.test(t),
    message: "Animación/3D sin rama prefers-reduced-motion.",
    anchor: /@keyframes|animation:|requestAnimationFrame|from\s+["']three["']/,
  },
  {
    rule: "R7",
    when: (t) => /outline:\s*(?:none|0)\b/.test(t) && !/:focus-visible/.test(t),
    message: "Se quita el outline sin estilo :focus-visible: el foco de teclado queda invisible.",
    anchor: /outline:\s*(?:none|0)\b/,
  },
  {
    rule: "R12",
    when: (t) => (t.match(/\b(?:btn-primary|button--primary|class="[^"]*\bprimary\b)/g) ?? []).length > 1,
    message: "Varias acciones con estilo primario en el mismo archivo: una sola acción principal por pantalla.",
    anchor: /\b(?:btn-primary|button--primary|class="[^"]*\bprimary\b)/,
  },
];

export function review(pb: Playbook, text: string, filename: string, maxFindings = 60): ReviewResult {
  const kind = langOf(filename);
  const lineChecks = kind === "swift" ? SWIFT : kind === "web" ? WEB : [];
  const fileChecks = kind === "swift" ? SWIFT_FILE : kind === "web" ? WEB_FILE : [];
  const tier = (rule: string): Tier => {
    const n = /^R(\d+)$/.exec(rule)?.[1];
    return (n ? tierOf(pb, Number(n)) : null) ?? "SHOULD";
  };
  const all: Finding[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (/^\s*(?:\/\/|\*|<!--)/.test(line)) return;
    for (const check of lineChecks) {
      const m = check.re.exec(line);
      if (!m) continue;
      const message = check.message(m, line);
      if (message) all.push({ rule: check.rule, tier: tier(check.rule), line: i + 1, snippet: line.trim().slice(0, 160), message });
    }
  });
  for (const check of fileChecks) {
    if (!check.when(text)) continue;
    const idx = lines.findIndex((l) => check.anchor.test(l));
    all.push({
      rule: check.rule,
      tier: tier(check.rule),
      line: idx + 1,
      snippet: idx >= 0 ? lines[idx]!.trim().slice(0, 160) : "",
      message: check.message,
    });
  }
  const order: Record<Tier, number> = { MUST: 0, SHOULD: 1, PREF: 2 };
  all.sort((a, b) => order[a.tier] - order[b.tier] || a.line - b.line);
  const counts: Record<string, number> = {};
  for (const f of all) counts[f.rule] = (counts[f.rule] ?? 0) + 1;
  return {
    kind,
    findings: all.slice(0, maxFindings),
    counts,
    truncated: all.length > maxFindings,
    not_verified: [
      "R1 pantalla real (call site + captura actual)",
      "R7 contraste medido en claro y oscuro",
      "R4 medidas pintadas en dispositivo",
      "R8 a11y-XL / texto largo / otro idioma",
      "R2 inventario de acciones antes == después",
      "R10 nada de esto es una captura ni una prueba en dispositivo",
    ],
  };
}
