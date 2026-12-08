import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chromium } from "playwright-core";
import { defaultBrowserExecutable } from "../src/platform/browser";
import { createReadOnlyMcpServer } from "../src/mcp/readonly";
import { MediaCatalog } from "../src/media/catalog";
import { run } from "../src/media/process";

const fixture = mkdtempSync(join(tmpdir(), "isymcp-video-card-"));
const originalMediaHome = process.env.ISYMCP_MEDIA_HOME;
const client = new Client({ name: "video-card-test", version: "1" });
const mcp = createReadOnlyMcpServer();
let assetId: string;
let html: string;
const source = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";

beforeAll(async () => {
  process.env.ISYMCP_MEDIA_HOME = fixture;
  const path = join(fixture, "Prueba visual.mp4");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=4:d=40", "-c:v", "mpeg4", path]);
  assetId = (await new MediaCatalog(fixture).add(path, source)).id;
  const [cli, server] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(cli), mcp.connect(server)]);
  const view = await client.readResource({ uri: "ui://isymcp/control-center" });
  const widget = view.contents[0];
  if (!widget || !("text" in widget)) throw new Error("Falta el HTML del panel");
  html = widget.text;
}, 15000);

afterAll(async () => {
  await client.close();
  await mcp.close();
  if (originalMediaHome === undefined) delete process.env.ISYMCP_MEDIA_HOME;
  else process.env.ISYMCP_MEDIA_HOME = originalMediaHome;
  rmSync(fixture, { recursive: true, force: true });
});

test("la tarjeta recibe JPEG y tiempos reales a través de MCP", async () => {
  const library = await client.callTool({ name: "isymcp_video_library", arguments: {} });
  expect(library.structuredContent).toMatchObject({ assets: [{ id: assetId, name: "Prueba visual.mp4" }] });
  const preview = await client.callTool({ name: "isymcp_video_preview", arguments: { url: source, start_seconds: 36 } });
  expect(preview.structuredContent).toMatchObject({ asset_id: assetId, start: 36, end: 40, previous_start: 0 });
  const data = preview.structuredContent as { samples: unknown[] };
  expect(data.samples).toHaveLength(9);
  expect(Buffer.from(String(preview._meta?.image), "base64").subarray(0, 3)).toEqual(Buffer.from([255, 216, 255]));
  const missing = await client.callTool({ name: "isymcp_video_preview", arguments: { url: "https://example.com/desconocido.mp4" } });
  expect(missing.isError).toBe(true);
  expect(missing.content).toEqual([{ type: "text", text: expect.stringContaining("no está en tu biblioteca") }]);
}, 15000);

const executablePath = defaultBrowserExecutable();
test.skipIf(!existsSync(executablePath))("selecciona video, amplía una imagen y envía la captura con la pregunta", async () => {
  let submitted: unknown;
  const host = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/widget") return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (path === "/rpc" && req.method === "POST") {
        const { method, params } = await req.json() as {
          method: string; params: { name: string; arguments: Record<string, unknown>; content?: unknown };
        };
        if (method === "ui/initialize") return Response.json({ protocolVersion: "2026-01-26" });
        if (method === "ui/message") {
          submitted = params.content;
          return Response.json({});
        }
        return Response.json(await client.callTool(params));
      }
      if (path !== "/") return new Response(null, { status: 404 });
      return new Response(`<iframe title="ISyMCP" src="/widget" style="width:395px;height:850px"></iframe>
        <script>window.addEventListener('message', async (event) => {
          if (event.data?.jsonrpc !== '2.0' || !event.data.id) return;
          const response = await fetch('/rpc', {method:'POST',body:JSON.stringify(event.data)});
          event.source.postMessage({jsonrpc:'2.0',id:event.data.id,result:await response.json()},'*');
        });</script>`, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  const browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.goto(host.url.href);
    const widget = page.frameLocator('iframe[title="ISyMCP"]');
    await widget.getByRole("button", { name: "Analizar un video" }).click();
    await widget.getByRole("button", { name: "Ver capturas" }).click();
    await widget.getByRole("heading", { name: "Prueba visual.mp4 · 0:40" }).waitFor();
    expect(await widget.locator(".video-sample").count()).toBe(9);
    await widget.getByRole("button", { name: "Siguiente tramo" }).click();
    await widget.getByText("Capturas de 0:36 a 0:40").waitFor();
    await widget.getByRole("button", { name: "Ampliar captura de 0:36", exact: true }).first().click();
    const detail = widget.getByRole("dialog", { name: "Captura de 0:36" });
    await detail.getByRole("textbox").fill("¿Qué colores se ven?");
    await detail.getByRole("button", { name: "Preguntar a ChatGPT" }).click();
    await detail.getByText("Captura enviada a ChatGPT.").waitFor();
    expect(submitted).toEqual([
      { type: "text", text: "Captura de 0:36 de Prueba visual.mp4\n¿Qué colores se ven?" },
      { type: "image", mimeType: "image/jpeg", data: expect.stringMatching(/^\/9j\//) },
    ]);
  } finally {
    await browser.close();
    host.stop(true);
  }
}, 30000);
