// src/figma/extract.ts — Inteligencia local sobre árboles Figma:
// poda semántica, búsqueda instantánea y extracción de design tokens (JSON/CSS/Tailwind/SwiftUI).
import type { FigmaColor, FigmaFileResponse, FigmaNode } from "./client";

function clamp255(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n * 255)));
}

export function colorToHex(c: FigmaColor, opacityOverride?: number): string {
  const r = clamp255(c.r).toString(16).padStart(2, "0");
  const g = clamp255(c.g).toString(16).padStart(2, "0");
  const b = clamp255(c.b).toString(16).padStart(2, "0");
  const alpha = (c.a ?? 1) * (opacityOverride ?? 1);
  if (alpha >= 0.995) return `#${r}${g}${b}`.toUpperCase();
  const a = clamp255(alpha).toString(16).padStart(2, "0");
  return `#${r}${g}${b}${a}`.toUpperCase();
}

export interface CompactNode {
  id: string;
  name: string;
  type: string;
  box?: { x: number; y: number; w: number; h: number };
  layout?: Record<string, unknown>;
  text?: string;
  typography?: Record<string, unknown>;
  fills?: string[];
  strokes?: { colors: string[]; weight?: number };
  radius?: number | number[];
  shadows?: string[];
  component_id?: string;
  children?: CompactNode[];
  truncated_children?: number;
}

export function compactTree(
  node: FigmaNode,
  opts?: { max_depth?: number; max_nodes?: number; include_hidden?: boolean },
): { tree: CompactNode | null; nodes_emitted: number; truncated: boolean } {
  const maxDepth = opts?.max_depth ?? 6;
  const maxNodes = opts?.max_nodes ?? 250;
  const includeHidden = opts?.include_hidden ?? false;
  let count = 0;
  let truncated = false;

  const walk = (n: FigmaNode, depth: number): CompactNode | null => {
    if (!includeHidden && n.visible === false) return null;
    if (count >= maxNodes) {
      truncated = true;
      return null;
    }
    count += 1;

    const out: CompactNode = { id: n.id, name: n.name, type: n.type };

    if (n.absoluteBoundingBox) {
      out.box = {
        x: Math.round(n.absoluteBoundingBox.x),
        y: Math.round(n.absoluteBoundingBox.y),
        w: Math.round(n.absoluteBoundingBox.width),
        h: Math.round(n.absoluteBoundingBox.height),
      };
    }

    if (n.layoutMode && n.layoutMode !== "NONE") {
      const layout: Record<string, unknown> = { mode: n.layoutMode };
      if (n.itemSpacing !== undefined) layout.gap = n.itemSpacing;
      if (n.primaryAxisAlignItems) layout.justify = n.primaryAxisAlignItems;
      if (n.counterAxisAlignItems) layout.align = n.counterAxisAlignItems;
      const pad = [n.paddingTop ?? 0, n.paddingRight ?? 0, n.paddingBottom ?? 0, n.paddingLeft ?? 0];
      if (pad.some((v) => v !== 0)) layout.padding = pad;
      out.layout = layout;
    }

    if (typeof n.characters === "string" && n.characters.length > 0) {
      out.text = n.characters.length > 240 ? `${n.characters.slice(0, 240)}…` : n.characters;
    }

    if (n.style && (n.style.fontFamily || n.style.fontSize)) {
      out.typography = {
        font: n.style.fontFamily,
        weight: n.style.fontWeight,
        size: n.style.fontSize,
        lineHeight: n.style.lineHeightPx ? Math.round(n.style.lineHeightPx * 10) / 10 : undefined,
        letterSpacing: n.style.letterSpacing ? Math.round(n.style.letterSpacing * 100) / 100 : undefined,
      };
    }

    const solidFills = (n.fills ?? [])
      .filter((f) => f.visible !== false && f.type === "SOLID" && f.color)
      .map((f) => colorToHex(f.color!, f.opacity));
    if (solidFills.length > 0) out.fills = solidFills;

    const solidStrokes = (n.strokes ?? [])
      .filter((s) => s.visible !== false && s.type === "SOLID" && s.color)
      .map((s) => colorToHex(s.color!, s.opacity));
    if (solidStrokes.length > 0) {
      out.strokes = { colors: solidStrokes, ...(n.strokeWeight ? { weight: n.strokeWeight } : {}) };
    }

    if (n.rectangleCornerRadii && n.rectangleCornerRadii.some((r) => r > 0)) {
      out.radius = n.rectangleCornerRadii;
    } else if (typeof n.cornerRadius === "number" && n.cornerRadius > 0) {
      out.radius = n.cornerRadius;
    }

    const shadows = (n.effects ?? [])
      .filter((e) => e.visible !== false && (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") && e.color)
      .map((e) => {
        const x = Math.round(e.offset?.x ?? 0);
        const y = Math.round(e.offset?.y ?? 0);
        const r = Math.round(e.radius ?? 0);
        const sp = Math.round(e.spread ?? 0);
        const prefix = e.type === "INNER_SHADOW" ? "inset " : "";
        return `${prefix}${x}px ${y}px ${r}px ${sp}px ${colorToHex(e.color!)}`;
      });
    if (shadows.length > 0) out.shadows = shadows;

    if (n.componentId) out.component_id = n.componentId;

    if (n.children && n.children.length > 0) {
      if (depth >= maxDepth) {
        out.truncated_children = n.children.length;
        truncated = true;
      } else {
        const kids: CompactNode[] = [];
        let skipped = 0;
        for (const child of n.children) {
          if (count >= maxNodes) {
            skipped += 1;
            truncated = true;
            continue;
          }
          const c = walk(child, depth + 1);
          if (c) kids.push(c);
        }
        if (kids.length > 0) out.children = kids;
        if (skipped > 0) out.truncated_children = skipped;
      }
    }

    return out;
  };

  return { tree: walk(node, 0), nodes_emitted: count, truncated };
}

export function buildFileOutline(file: FigmaFileResponse) {
  const pages = (file.document.children ?? []).map((page) => ({
    id: page.id,
    name: page.name,
    frames: (page.children ?? []).slice(0, 60).map((f) => ({
      id: f.id,
      name: f.name,
      type: f.type,
      box: f.absoluteBoundingBox
        ? {
            w: Math.round(f.absoluteBoundingBox.width),
            h: Math.round(f.absoluteBoundingBox.height),
          }
        : undefined,
    })),
    total_top_nodes: page.children?.length ?? 0,
  }));

  return {
    name: file.name,
    version: file.version,
    last_modified: file.lastModified,
    page_count: pages.length,
    component_count: Object.keys(file.components ?? {}).length,
    style_count: Object.keys(file.styles ?? {}).length,
    pages,
  };
}

export interface NodeMatch {
  id: string;
  name: string;
  type: string;
  page?: string;
  text?: string;
  box?: { w: number; h: number };
}

export function searchNodes(
  root: FigmaNode,
  opts: { query?: string; types?: string[]; text_only?: boolean; limit?: number },
): NodeMatch[] {
  const limit = opts.limit ?? 50;
  const q = opts.query?.trim().toLowerCase();
  const typeSet = opts.types && opts.types.length > 0 ? new Set(opts.types.map((t) => t.toUpperCase())) : null;
  const matches: NodeMatch[] = [];

  const walk = (node: FigmaNode, currentPage?: string) => {
    if (matches.length >= limit) return;
    if (node.visible === false) return;
    const page = node.type === "CANVAS" ? node.name : currentPage;

    const typeOk = !typeSet || typeSet.has(node.type.toUpperCase());
    const textOk = !opts.text_only || (typeof node.characters === "string" && node.characters.length > 0);
    const queryOk =
      !q ||
      node.name.toLowerCase().includes(q) ||
      (typeof node.characters === "string" && node.characters.toLowerCase().includes(q));

    if (node.type !== "DOCUMENT" && typeOk && textOk && queryOk) {
      matches.push({
        id: node.id,
        name: node.name,
        type: node.type,
        ...(page ? { page } : {}),
        ...(node.characters ? { text: node.characters.slice(0, 140) } : {}),
        ...(node.absoluteBoundingBox
          ? {
              box: {
                w: Math.round(node.absoluteBoundingBox.width),
                h: Math.round(node.absoluteBoundingBox.height),
              },
            }
          : {}),
      });
    }

    for (const child of node.children ?? []) {
      if (matches.length >= limit) break;
      walk(child, page);
    }
  };

  walk(root);
  return matches;
}

export interface ExtractedTokens {
  colors: Array<{ hex: string; count: number; samples: string[] }>;
  typography: Array<{
    key: string;
    fontFamily: string;
    fontWeight: number;
    fontSize: number;
    lineHeightPx?: number;
    count: number;
  }>;
  radii: number[];
  spacings: number[];
  shadows: Array<{ css: string; count: number }>;
}

export function extractTokens(root: FigmaNode): ExtractedTokens {
  const colors = new Map<string, { count: number; samples: Set<string> }>();
  const typo = new Map<
    string,
    { fontFamily: string; fontWeight: number; fontSize: number; lineHeightPx?: number; count: number }
  >();
  const radii = new Set<number>();
  const spacings = new Set<number>();
  const shadows = new Map<string, number>();

  const addColor = (hex: string, sample: string) => {
    const cur = colors.get(hex) ?? { count: 0, samples: new Set<string>() };
    cur.count += 1;
    if (cur.samples.size < 3) cur.samples.add(sample);
    colors.set(hex, cur);
  };

  const walk = (n: FigmaNode) => {
    if (n.visible === false) return;
    for (const f of n.fills ?? []) {
      if (f.visible !== false && f.type === "SOLID" && f.color) addColor(colorToHex(f.color, f.opacity), n.name);
    }
    for (const s of n.strokes ?? []) {
      if (s.visible !== false && s.type === "SOLID" && s.color) addColor(colorToHex(s.color, s.opacity), n.name);
    }
    if (n.style?.fontFamily && n.style.fontSize) {
      const weight = n.style.fontWeight ?? 400;
      const lh = n.style.lineHeightPx ? Math.round(n.style.lineHeightPx) : undefined;
      const key = `${n.style.fontFamily}|${weight}|${n.style.fontSize}|${lh ?? "auto"}`;
      const cur = typo.get(key) ?? {
        fontFamily: n.style.fontFamily,
        fontWeight: weight,
        fontSize: n.style.fontSize,
        lineHeightPx: lh,
        count: 0,
      };
      cur.count += 1;
      typo.set(key, cur);
    }
    if (typeof n.cornerRadius === "number" && n.cornerRadius > 0) radii.add(Math.round(n.cornerRadius));
    if (typeof n.itemSpacing === "number" && n.itemSpacing > 0) spacings.add(Math.round(n.itemSpacing));
    for (const p of [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft]) {
      if (typeof p === "number" && p > 0) spacings.add(Math.round(p));
    }
    for (const e of n.effects ?? []) {
      if (e.visible !== false && (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") && e.color) {
        const prefix = e.type === "INNER_SHADOW" ? "inset " : "";
        const css = `${prefix}${Math.round(e.offset?.x ?? 0)}px ${Math.round(e.offset?.y ?? 0)}px ${Math.round(e.radius ?? 0)}px ${Math.round(e.spread ?? 0)}px ${colorToHex(e.color)}`;
        shadows.set(css, (shadows.get(css) ?? 0) + 1);
      }
    }
    for (const c of n.children ?? []) walk(c);
  };

  walk(root);

  return {
    colors: [...colors.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 40)
      .map(([hex, v]) => ({ hex, count: v.count, samples: [...v.samples] })),
    typography: [...typo.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 25)
      .map(([key, v]) => ({ key, ...v })),
    radii: [...radii].sort((a, b) => a - b),
    spacings: [...spacings].sort((a, b) => a - b),
    shadows: [...shadows.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([css, count]) => ({ css, count })),
  };
}

export function formatTokens(tokens: ExtractedTokens, format: "json" | "css" | "tailwind" | "swiftui"): string {
  if (format === "json") return JSON.stringify(tokens, null, 2);
  if (format === "css") {
    const lines = [":root {"];
    tokens.colors.forEach((c, i) => lines.push(`  --figma-color-${i + 1}: ${c.hex}; /* ${c.count}x */`));
    tokens.radii.forEach((r) => lines.push(`  --figma-radius-${r}: ${r}px;`));
    tokens.spacings.forEach((s) => lines.push(`  --figma-space-${s}: ${s}px;`));
    tokens.shadows.forEach((sh, i) => lines.push(`  --figma-shadow-${i + 1}: ${sh.css};`));
    lines.push("}");
    return lines.join("\n");
  }
  if (format === "tailwind") {
    const colorsObj: Record<string, string> = {};
    tokens.colors.forEach((c, i) => {
      colorsObj[`figma-${i + 1}`] = c.hex;
    });
    const spacingObj: Record<string, string> = {};
    tokens.spacings.forEach((s) => {
      spacingObj[`figma-${s}`] = `${s}px`;
    });
    const radiusObj: Record<string, string> = {};
    tokens.radii.forEach((r) => {
      radiusObj[`figma-${r}`] = `${r}px`;
    });
    return JSON.stringify(
      { theme: { extend: { colors: colorsObj, spacing: spacingObj, borderRadius: radiusObj } } },
      null,
      2,
    );
  }
  // swiftui
  const lines = ["import SwiftUI", "", "enum FigmaTokens {"];
  tokens.colors.forEach((c, i) => {
    const hex = c.hex.replace(/^#/, "");
    lines.push(`    static let color${i + 1} = Color(hex: 0x${hex.slice(0, 6)}) // ${c.hex} (${c.count}x)`);
  });
  tokens.radii.forEach((r) => lines.push(`    static let radius${r}: CGFloat = ${r}`));
  tokens.spacings.forEach((s) => lines.push(`    static let space${s}: CGFloat = ${s}`));
  lines.push("}");
  return lines.join("\n");
}
