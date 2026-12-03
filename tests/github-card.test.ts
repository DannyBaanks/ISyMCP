import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chromium } from "playwright-core";
import { createGitHubExplorer, GITHUB_EXPLORE_TOOL, registerGitHubCardTool } from "../src/control-center/github";
import { registerControlCenterMcpTools } from "../src/mcp/gateway";
import type { callGitHubApi, GitHubApiResponse } from "../src/github/client";
import { defaultBrowserExecutable } from "../src/platform/browser";
import { startPanel } from "../src/panel";

const repository = "equipo/proyecto";
const head = "a".repeat(40);
const pull = { number: 42, title: "Actualiza la portada", state: "open", draft: false, user: { login: "ana" },
  head: { sha: head, ref: "portada" }, base: { ref: "main" }, changed_files: 1, mergeable: true, mergeable_state: "blocked" };
const repoPath = `/repos/${repository}`;

function testExplorer() {
  let credential = "test-personal-token";
  const calls: Array<{ endpoint: string; credential: string | undefined; method: string | undefined }> = [];
  const read: typeof callGitHubApi = async <T>(endpoint: string, options?: Parameters<typeof callGitHubApi>[1]): Promise<GitHubApiResponse<T>> => {
    calls.push({ endpoint, credential: options?.customToken, method: options?.method });
    if (endpoint === `${repoPath}/commits/${head}/status`) return { ok: false, status: 403, rateLimitRemaining: 4000 };
    const data: Record<string, unknown> = {
      "/user": { login: "ana" },
      "/user/repos": [{ full_name: repository, description: "Proyecto de prueba", private: true }],
      [`${repoPath}/pulls`]: [pull],
      [`${repoPath}/pulls/42`]: pull,
      [`${repoPath}/pulls/42/reviews`]: [{ user: { login: "luz" }, state: "APPROVED", submitted_at: null }],
      [`${repoPath}/pulls/42/files`]: [{ filename: "Inicio.ts", status: "modified", additions: 6, deletions: 2 }],
      [`${repoPath}/commits/${head}/check-runs`]: { check_runs: [{ name: "Pruebas de interfaz", status: "completed", conclusion: "failure" }] },
    };
    if (!Object.hasOwn(data, endpoint)) return { ok: false, status: 404 };
    return { ok: true, status: 200, data: data[endpoint] as T };
  };
  const handler = createGitHubExplorer(read, async () => ({
    token: credential, alias: "prueba", source: "stored", scopes: [], expires_at: null, is_expired: false,
  }));
  return { handler, calls, rotate: () => { credential = "another-account-token"; } };
}

test("la tarjeta mantiene la credencial verificada y presenta resultados parciales por permiso", async () => {
  const { handler, calls, rotate } = testExplorer();
  const linked = await handler({ view: "connect" });
  const data = linked._meta?.github as { login: string; connection: string };
  expect(data.login).toBe("ana");
  const args = { view: "pull", connection: data.connection, repository, number: 42 } as const;
  const detail = await handler(args);

  expect(detail._meta?.github).toMatchObject({
    pull: { title: pull.title, mergeable_state: "blocked" },
    reviews: { items: [{ author: "luz", state: "APPROVED" }], error: null },
    files: { items: [{ name: "Inicio.ts", additions: 6, deletions: 2 }], error: null },
    checks: {
      items: [{ name: "Pruebas de interfaz", conclusion: "failure" }],
      errors: ["GitHub no permite consultar los estados de la revisión con esta conexión."],
    },
  });
  expect(JSON.stringify(detail)).not.toContain("test-personal-token");
  expect(calls.every((call) => call.credential === "test-personal-token" && call.method === undefined)).toBe(true);
  const count = calls.length;
  rotate();
  const changed = await handler(args);
  expect(changed.isError).toBe(true);
  expect(changed.content).toEqual([{ type: "text", text: expect.stringContaining("conexión de GitHub cambió") }]);
  expect(calls).toHaveLength(count);
});

test("la herramienta MCP rechaza un repositorio inválido y devuelve repositorios con la cuenta verificada", async () => {
  const { handler, calls } = testExplorer();
  const mcp = new McpServer({ name: "test-github-card", version: "1" });
  registerGitHubCardTool(mcp, handler);
  const client = new Client({ name: "test-view", version: "1" });
  const [view, server] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(view), mcp.connect(server)]);
    const linked = await client.callTool({ name: GITHUB_EXPLORE_TOOL, arguments: { request: { view: "connect" } } });
    const { connection } = linked._meta?.github as { connection: string };
    const repos = await client.callTool({ name: GITHUB_EXPLORE_TOOL, arguments: { request: { view: "repositories", connection } } });
    expect(repos._meta?.github).toMatchObject({ repositories: [{ name: repository, private: true }] });
    const pulls = await client.callTool({ name: GITHUB_EXPLORE_TOOL, arguments: { request: { view: "pulls", repository, connection } } });
    expect(pulls._meta?.github).toMatchObject({ pulls: [{ title: pull.title }] });
    const count = calls.length;
    await expect(client.callTool({
      name: GITHUB_EXPLORE_TOOL, arguments: { request: { view: "pulls", repository: "repo inexistente", connection } },
    })).resolves.toMatchObject({ isError: true });
    expect(calls).toHaveLength(count);
  } finally {
    await client.close();
    await mcp.close();
  }
});

test("la ruta local de GitHub exige autenticación también en el modo de compatibilidad del panel", async () => {
  const previous = process.env.CODEX_WEB_HTTP_PANEL_AUTH;
  process.env.CODEX_WEB_HTTP_PANEL_AUTH = "off";
  const panel = startPanel(0, "59999");
  try {
    const res = await fetch(new URL("/api/control-center/github", panel.url), {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(res.status).toBe(401);
  } finally {
    panel.stop(true);
    if (previous === undefined) delete process.env.CODEX_WEB_HTTP_PANEL_AUTH;
    else process.env.CODEX_WEB_HTTP_PANEL_AUTH = previous;
  }
});

const executablePath = defaultBrowserExecutable();
test.skipIf(!existsSync(executablePath))("busca un repositorio y abre un PR con pruebas, revisiones y archivos en Chromium", async () => {
  const mcp = new McpServer({ name: "test-github-card", version: "1" });
  registerControlCenterMcpTools(mcp);
  registerGitHubCardTool(mcp, testExplorer().handler);
  const client = new Client({ name: "test-view", version: "1" });
  const [view, server] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(view), mcp.connect(server)]);
  const resource = await client.readResource({ uri: "ui://isymcp/control-center" });
  const widget = resource.contents[0];
  if (!widget || !("text" in widget)) throw new Error("Falta el HTML del panel");
  const host = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/widget") return new Response(widget.text, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (path === "/rpc" && req.method === "POST") {
        const { method, params } = await req.json() as { method: string; params: { name: string; arguments: Record<string, unknown> } };
        if (method === "ui/initialize") return Response.json({ protocolVersion: "2026-01-26" });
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
  try {
    const browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.goto(host.url.href);
      const frame = page.frameLocator('iframe[title="ISyMCP"]');
      await frame.getByRole("button", { name: "🐙 GitHub", exact: true }).click();
      await frame.getByRole("button", { name: "Conectar con GitHub" }).click();
      await frame.getByText("Cuenta verificada · @ana").waitFor();
      const search = frame.getByRole("searchbox", { name: "Buscar repositorio" });
      await search.fill("nada");
      await frame.getByText("No hay coincidencias entre los repositorios cargados.").waitFor();
      await search.fill("proyecto");
      await frame.getByRole("button", { name: /equipo\/proyecto/ }).click();
      await frame.getByRole("button", { name: /#42 Actualiza la portada/ }).click();
      await frame.getByText("Pruebas de interfaz · Falló").waitFor();
      await frame.getByText("@luz · Aprobado").waitFor();
      await frame.getByText("GitHub no permite consultar los estados de la revisión con esta conexión.").waitFor();
      await frame.getByText("Archivos modificados").click();
      await frame.getByText("Inicio.ts · +6 / −2").waitFor();
      expect(await frame.getByRole("link", { name: "Abrir en GitHub" }).getAttribute("href")).toBe("https://github.com/equipo/proyecto/pull/42");
    } finally {
      await browser.close();
    }
  } finally {
    host.stop(true);
    await client.close();
    await mcp.close();
  }
}, 30000);
