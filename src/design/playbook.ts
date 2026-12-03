// src/design/playbook.ts — Lee el playbook "Teacher Claude" (Claude Design) desde su .md.
//
// La fuente de verdad es el Markdown del monorepo ISyCo: aquí no se copia texto, se parsea
// en cada llamada para que una edición del playbook llegue a la tool sin tocar este código.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export type Tier = "MUST" | "SHOULD" | "PREF";

export interface ChecklistItem {
  n: number;
  tier: Tier;
  text: string;
  evidence: string | null;
}

export interface Rule {
  n: number;
  title: string;
  body: string;
}

export interface Section {
  key: string;
  title: string;
  body: string;
}

export interface Playbook {
  path: string;
  sha256: string;
  version: string | null;
  title: string;
  sections: Section[];
  rules: Map<number, Rule>;
  checklist: ChecklistItem[];
}

export function playbookPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.ISYMCP_DESIGN_PLAYBOOK?.trim() || join(homedir(), "Development/ISyCo/docs/design/TEACHER_CLAUDE_PLAYBOOK.md");
}

export function parsePlaybook(text: string, path = "<memoria>"): Playbook {
  const lines = text.split("\n");
  const title = (lines.find((l) => l.startsWith("# ")) ?? "# Claude Design").slice(2).trim();
  const version = /\(v([\d.]+)\)/.exec(title)?.[1] ?? null;

  const sections: Section[] = [];
  let current: { key: string; title: string; start: number } | null = null;
  const close = (end: number) => {
    if (current) sections.push({ key: current.key, title: current.title, body: lines.slice(current.start, end).join("\n").trim() });
  };
  lines.forEach((line, i) => {
    const m = /^## (\w+)\.\s+(.*)$/.exec(line);
    if (m) {
      close(i);
      current = { key: m[1]!.toLowerCase(), title: m[2]!.trim(), start: i };
    }
  });
  close(lines.length);

  const rules = new Map<number, Rule>();
  const rulesSection = sections.find((s) => s.key === "2");
  if (rulesSection) {
    const parts = rulesSection.body.split(/\n(?=### R\d+\.)/);
    for (const part of parts) {
      const m = /^### R(\d+)\.\s+(.*)$/m.exec(part);
      if (m && part.startsWith("### R")) rules.set(Number(m[1]), { n: Number(m[1]), title: m[2]!.trim(), body: part.trim() });
    }
  }

  const checklist: ChecklistItem[] = [];
  const checklistSection = sections.find((s) => s.key === "1");
  if (checklistSection) {
    let tier: Tier = "MUST";
    for (const line of checklistSection.body.split("\n")) {
      if (/^\*\*MUST/.test(line)) tier = "MUST";
      else if (/^\*\*SHOULD/.test(line)) tier = "SHOULD";
      else if (/^\*\*\[PREF/.test(line)) tier = "PREF";
      const m = /^(\d+)\.\s+(.*)$/.exec(line);
      if (!m) continue;
      const evidence = /`([A-Z_]+)`\s*$/.exec(m[2]!)?.[1] ?? null;
      checklist.push({ n: Number(m[1]), tier, text: m[2]!.trim(), evidence });
    }
  }

  return { path, sha256: createHash("sha256").update(text).digest("hex"), version, title, sections, rules, checklist };
}

export function loadPlaybook(path = playbookPath()): Playbook {
  return parsePlaybook(readFileSync(path, "utf8"), path);
}

export function section(pb: Playbook, key: string): Section | undefined {
  const k = key.trim().toLowerCase().replace(/^§/, "");
  return pb.sections.find((s) => s.key === k) ?? pb.sections.find((s) => s.title.toLowerCase().includes(k));
}

export function tierOf(pb: Playbook, rule: number): Tier | null {
  return pb.checklist.find((c) => c.n === rule)?.tier ?? null;
}

export const PLATFORMS = ["ios", "web", "desktop", "android", "tui"] as const;
export type Platform = (typeof PLATFORMS)[number];

// §5 es iOS entero; §6 trae un bloque por plataforma que empieza con **Nombre** al inicio de línea.
export function platformGuide(pb: Playbook, platform: Platform): string | null {
  if (platform === "ios") return section(pb, "5")?.body ?? null;
  const other = section(pb, "6");
  if (!other) return null;
  const heads: Record<Exclude<Platform, "ios">, RegExp> = {
    web: /^\*\*Web/,
    desktop: /^\*\*Desktop/,
    android: /^\*\*Android/,
    tui: /^\*\*TUI/,
  };
  const lines = other.body.split("\n");
  const start = lines.findIndex((l) => heads[platform].test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\*\*[A-Z]/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  // Los principios comunes (primer párrafo de §6) acompañan siempre a la guía de plataforma.
  const intro = lines.slice(1, lines.findIndex((l) => /^\*\*[A-Z]/.test(l))).join("\n").trim();
  return `${intro}\n\n${lines.slice(start, end).join("\n").trim()}`;
}
