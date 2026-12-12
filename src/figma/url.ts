// src/figma/url.ts — Parser y normalizador de URLs e IDs de Figma.

export interface ParsedFigmaRef {
  file_key: string;
  node_id?: string;
  kind?: "design" | "file" | "proto" | "board" | "slides" | "raw";
  branch_key?: string;
  title?: string;
}

const FIGMA_PATH_RE =
  /^\/(design|file|proto|board|slides)\/([A-Za-z0-9_-]{8,})(?:\/branch\/([A-Za-z0-9_-]{8,}))?(?:\/([^/?#]+))?/;

export function normalizeNodeId(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = decodeURIComponent(raw.trim());
  if (!cleaned) return undefined;
  // En URLs de Figma los node-id vienen con guión (12-34 o I12-34;56-78); la REST API usa ':'.
  if (cleaned.includes(":")) return cleaned;
  return cleaned.replace(/-/g, ":");
}

export function parseFigmaTarget(input: string, explicitNodeId?: string): ParsedFigmaRef {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Se requiere `target` (URL de Figma o file_key).");
  }

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`URL de Figma inválida: ${trimmed}`);
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== "figma.com" && !host.endsWith(".figma.com")) {
      throw new Error(`El host no pertenece a figma.com: ${parsed.hostname}`);
    }
    const m = parsed.pathname.match(FIGMA_PATH_RE);
    if (!m) {
      throw new Error(`No se pudo extraer file_key de la ruta: ${parsed.pathname}`);
    }
    const kind = m[1] as ParsedFigmaRef["kind"];
    const baseKey = m[2];
    const branchKey = m[3];
    const title = m[4] ? decodeURIComponent(m[4]) : undefined;
    const urlNode = normalizeNodeId(parsed.searchParams.get("node-id"));
    const node_id = normalizeNodeId(explicitNodeId) ?? urlNode;
    return {
      file_key: branchKey ?? baseKey,
      ...(branchKey ? { branch_key: branchKey } : {}),
      ...(node_id ? { node_id } : {}),
      kind,
      ...(title ? { title } : {}),
    };
  }

  if (!/^[A-Za-z0-9_-]{8,}$/.test(trimmed)) {
    throw new Error(`file_key de Figma inválido: ${trimmed}`);
  }
  const node_id = normalizeNodeId(explicitNodeId);
  return {
    file_key: trimmed,
    ...(node_id ? { node_id } : {}),
    kind: "raw",
  };
}
