import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { MediaService } from "../media/service";
import { mediaSource } from "../media/video-url";

export const CONTROL_CENTER_URI = "ui://isymcp/control-center";
export const VIDEO_LIBRARY_TOOL = "isymcp_video_library";
export const VIDEO_PREVIEW_TOOL = "isymcp_video_preview";

const libraryInput = z.object({ offset: z.number().int().min(0).optional() });
const previewInput = z.object({
  asset_id: z.string().regex(/^media_[a-f0-9-]{36}$/).optional(),
  url: z.string().url().max(2048).optional(),
  start_seconds: z.number().min(0).optional(),
});
const PAGE_SIZE = 20;
const WINDOW_SECONDS = 36;
let media: MediaService | undefined;
const service = () => media ??= new MediaService();

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

export function videoLibrary(offset = 0): CallToolResult {
  try {
    const videos = service().catalog.list()
      .filter(({ name }) => /\.(mp4|mov|webm|mkv|ogg)$/i.test(name))
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const assets = videos.slice(offset, offset + PAGE_SIZE);
    return {
      content: [{ type: "text", text: "Videos registrados" }],
      structuredContent: { assets, next_offset: offset + assets.length < videos.length ? offset + assets.length : null },
    };
  } catch {
    return failure("No se pudo abrir la biblioteca de videos.");
  }
}

function readMediaResult(result: Awaited<ReturnType<MediaService["call"]>>) {
  return JSON.parse(result.content.find((item) => item.type === "text")?.text ?? "{}");
}

export async function videoPreview(input: z.infer<typeof previewInput>): Promise<CallToolResult> {
  let assetId = input.asset_id;
  try {
    if (!assetId && input.url) {
      const url = mediaSource(input.url).source_url;
      assetId = service().catalog.findBySourceUrl(url)?.id;
    }
  } catch {
    return failure("Usa el enlace HTTPS de un video guardado en ISyMCP.");
  }
  if (!assetId) return failure("Ese enlace no está en tu biblioteca. Guarda el video en ISyMCP y vuelve a buscarlo.");
  try {
    const asset = service().catalog.list().find(({ id }) => id === assetId);
    if (!asset) return failure("Este video ya no está en tu biblioteca.");
    const info = await service().call("media_info", { asset_id: assetId }, { taint: false });
    if (info.isError) return failure(readMediaResult(info).error_code === "media_busy"
      ? "ISyMCP está preparando otro archivo. Inténtalo de nuevo en unos segundos."
      : "El video no está disponible. Comprueba que el archivo siga en tu equipo.");
    const { duration_seconds: duration, streams } = readMediaResult(info).result ?? {};
    if (!Number.isFinite(duration) || duration <= 0 || !streams?.some((stream: { codec_type?: string }) => stream.codec_type === "video")) {
      return failure("El archivo no contiene un video que se pueda mostrar.");
    }
    const start = input.start_seconds ?? 0;
    if (start >= duration) return failure("El tramo elegido está después del final del video.");
    const end = Math.min(start + WINDOW_SECONDS, duration);
    const sheet = await service().call("video_contact_sheet", {
      asset_id: assetId, start_seconds: start, end_seconds: end, columns: 3,
    }, { taint: false });
    if (sheet.isError) {
      return failure(readMediaResult(sheet).error_code === "media_busy"
        ? "ISyMCP está preparando otro archivo. Inténtalo de nuevo en unos segundos."
        : "No se pudieron extraer imágenes de este tramo. Prueba con otro video.");
    }
    const image = sheet.content.find((item) => item.type === "image" && item.mimeType === "image/jpeg");
    const { samples } = readMediaResult(sheet).result ?? {};
    if (!image?.data || !Array.isArray(samples) || samples.length !== 9) {
      return failure("No se recibió la vista previa del video.");
    }
    return {
      content: [{ type: "text", text: "Vista previa del tramo seleccionado" }],
      structuredContent: { asset_id: assetId, name: asset.name, duration, start, end, previous_start: Math.max(0, start - WINDOW_SECONDS), samples },
      _meta: { image: image.data },
    };
  } catch {
    return failure("No se pudo preparar la vista previa. Inténtalo de nuevo.");
  }
}

export function registerVideoCardTools(server: McpServer): void {
  server.resource("isymcp_control_center_ui", CONTROL_CENTER_URI, {
    mimeType: "text/html;profile=mcp-app",
    description: "Panel interactivo de ISyMCP",
  }, async () => {
    const { renderControlCenterEmbeddedHtml } = await import("./ui");
    return { contents: [{ uri: CONTROL_CENTER_URI, mimeType: "text/html;profile=mcp-app", text: renderControlCenterEmbeddedHtml() }] };
  });

  const metadata = {
    ui: { resourceUri: CONTROL_CENTER_URI, visibility: ["app"] },
    "openai/widgetAccessible": true,
  };
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  server.registerTool(VIDEO_LIBRARY_TOOL, {
    description: "Lista los videos registrados para el selector de la tarjeta de video.",
    inputSchema: libraryInput,
    annotations,
    _meta: metadata,
  }, ({ offset }) => videoLibrary(offset));
  server.registerTool(VIDEO_PREVIEW_TOOL, {
    description: "Genera una cuadrícula de capturas de un video registrado para la tarjeta de video.",
    inputSchema: previewInput,
    annotations,
    _meta: metadata,
  }, videoPreview);
}

export async function handleVideoCardApi(req: Request, library: boolean): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const body: unknown = await req.json().catch(() => null);
  const parsedLibrary = library ? libraryInput.safeParse(body) : null;
  const parsedPreview = library ? null : previewInput.safeParse(body);
  const result = parsedLibrary?.success ? videoLibrary(parsedLibrary.data.offset)
    : parsedPreview?.success ? await videoPreview(parsedPreview.data) : null;
  if (!result) return Response.json(failure("Revisa el video o el tramo seleccionado."), { status: 400 });
  return Response.json(result, { headers: { "cache-control": "no-store" } });
}
