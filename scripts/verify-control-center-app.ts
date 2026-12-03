// Real browser -> MCP host adapter -> native MCP server -> Control Center router.
// Read probes use the operator's live environment. Console launch is dry-run only.
import { chromium } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdirSync } from "node:fs";

mkdirSync(".test-tmp", { recursive: true });
const client = new Client({ name: "control-center-browser-verifier", version: "1" });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: ["src/mcp/main.ts", "--contract", "native"],
  env: { ...process.env } as Record<string, string>, stderr: "ignore",
}));
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"],
});
const summary: Record<string, unknown> = {};
const calls: Array<{ method: string; path: string; action?: string; status?: number; ok?: boolean }> = [];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.exposeFunction("mcpCall", async (params: any) => {
    const result = await client.callTool(params, undefined, { timeout: 120_000 });
    const data = result.structuredContent as any;
    calls.push({ method: params.arguments?.method, path: params.arguments?.path,
      action: params.arguments?.body?.action || params.arguments?.body?.command,
      status: data?.status, ok: data?.body?.ok });
    return { ...result, content: [...(result.content as any[] || []), { type: "text", text: "Additional host context; not part of the JSON response." }] };
  });
  const resource = await client.readResource({ uri: "ui://isymcp/control-center" });
  const html = (resource.contents[0] as any).text as string;
  const outer = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#0d0d0d}iframe{border:0;width:100%;height:100vh}</style></head><body><iframe></iframe><script>
const frame=document.querySelector('iframe');
window.addEventListener('message', async e=>{
 if(e.source!==frame.contentWindow || !e.data.id)return;
 const m=e.data;
 try {
  const result=m.method==='ui/initialize'
   ? {protocolVersion:'2026-01-26',hostInfo:{name:'Browser verification adapter',version:'1'},hostCapabilities:{serverTools:{}},hostContext:{theme:'dark',styles:{variables:{'--font-sans':'system-ui,sans-serif'}}}}
   : await window.mcpCall(m.params);
  e.source.postMessage({jsonrpc:'2.0',id:m.id,result},'*');
 }catch(error){ e.source.postMessage({jsonrpc:'2.0',id:m.id,error:{code:-32603,message:error.message}},'*'); }
});
frame.srcdoc=${JSON.stringify(html).replaceAll("</", "<\\/")};
</script></body></html>`;
  await page.route("https://isymcp-verification.test/", r => r.fulfill({ contentType: "text/html; charset=utf-8", body: outer }));
  await page.goto("https://isymcp-verification.test/");
  const app = page.frameLocator("iframe");
  await app.locator("#cc-stat-tasks").filter({ hasText: /^\d+$/ }).waitFor({ timeout: 20_000 });
  console.log("verified: overview");
  summary.overview = { loaded: true, serviceLabels: await app.locator("#cc-health-tiles .cc-stat").allTextContents() };

  await app.locator('[data-target="cc-catalog"]').click();
  await app.locator(".cc-item-btn").first().waitFor();
  summary.catalogue = { actions: await app.locator(".cc-item-btn").count() };
  await app.locator(".cc-item-btn").filter({ hasText: /^protocol\.read/ }).click();
  await app.locator('#cc-action-form button[type="submit"]').click();
  await app.locator("#cc-action-output").filter({ hasText: '"ok": true' }).waitFor();
  console.log("verified: catalogue and action");
  summary.catalogueAction = { executed: "protocol.read", ok: true };

  await app.locator('[data-target="cc-monitor"]').click();
  await app.locator("#cc-tasks-tbody").filter({ hasText: /SUCCEEDED|FAILED|PENDING|QUEUED|RUNNING|AWAITING|CANCELLED|CREATED|Sin tareas/ }).waitFor();
  console.log("verified: persisted tasks");
  summary.tasks = { rendered: true, rows: await app.locator("#cc-tasks-tbody tr").count() };

  await app.locator('[data-target="cc-dashboard"]').click();
  await app.getByRole("button", { name: "isymcp version", exact: true }).click();
  await app.locator("#cc-cli-status-badge").filter({ hasText: "EXIT 0" }).waitFor();
  const version = await app.locator("#cc-cli-console").innerText();
  if (!/isymcp/i.test(version)) throw new Error("version command did not produce real CLI output");
  console.log("verified: CLI version");
  summary.cli = { command: "version", exitCode: 0, outputBytes: version.length };

  await app.locator('[data-target="cc-github"]').click();
  await app.getByRole("button", { name: "Ver Perfil Autenticado", exact: true }).click();
  await app.locator("#cc-github-output").filter({ hasText: '"ok":' }).waitFor({ timeout: 60_000 });
  const github = JSON.parse(await app.locator("#cc-github-output").innerText());
  console.log("verified: GitHub response", github.ok);
  summary.github = { connected: true, ok: github.ok, error: github.error };

  await app.locator('[data-target="cc-media"]').click();
  await app.getByRole("button", { name: "Listar Activos Locales", exact: true }).click();
  await app.locator("#cc-media-output").filter({ hasText: '"ok":' }).waitFor();
  const media = JSON.parse(await app.locator("#cc-media-output").innerText());
  summary.media = { connected: true, ok: media.ok, error: media.error };
  await app.locator("#cc-media-url").fill("https://example.com/isymcp-not-registered-verification");
  await app.getByRole("button", { name: "Verificar", exact: true }).click();
  await app.locator("#cc-media-output").filter({ hasText: '"action": "media.lookup"' }).waitFor();
  console.log("verified: media inventory and URL lookup");
  summary.mediaLookup = { connected: true };

  await app.locator('[data-target="cc-comfy"]').click();
  await app.getByRole("button", { name: "Estado del Servicio ComfyUI", exact: true }).click();
  await app.locator("#cc-comfy-output").filter({ hasText: '"ok":' }).waitFor();
  const comfy = JSON.parse(await app.locator("#cc-comfy-output").innerText());
  summary.comfyui = { connected: true, ok: comfy.ok, error: comfy.error, result: comfy.result };
  await app.getByRole("button", { name: "Catálogo de Workflows", exact: true }).click();
  await app.locator("#cc-comfy-output").filter({ hasText: '"action": "comfyui.workflows"' }).waitFor();
  console.log("verified: ComfyUI status and workflows");
  summary.comfyuiWorkflows = { connected: true };

  await app.locator('[data-target="cc-fuzz"]').click();
  await app.locator("#cc-protocol-text").filter({ hasText: "PROTOCOLO OFICIAL" }).waitFor();
  await app.locator("#cc-fuzz-iterations").fill("1");
  await app.getByRole("button", { name: "Iniciar Fuzzing", exact: true }).click();
  await app.locator("#cc-fuzz-output").filter({ hasText: '"ok":' }).waitFor();
  const fuzz = JSON.parse(await app.locator("#cc-fuzz-output").innerText());
  summary.fuzz = { ok: fuzz.ok, iterations: fuzz.result?.total_iterations, crashes: fuzz.result?.total_crashes };

  // Exercise the same backend launch path without creating an agent or sending it a message.
  const launch = await client.callTool({ name: "isymcp_control_center_request", arguments: {
    path: "/api/control-center/dispatch", method: "POST", body: {
      action: "tui.spawn", arguments: { agent: "agy", prompt: "Verificación de conexión del panel", mode: "plan", terminal: "tmux", dryRun: true },
    },
  } });
  const launchData = launch.structuredContent as any;
  summary.console = { routed: true, dryRun: true, ok: launchData?.body?.ok, error: launchData?.body?.error };

  if (errors.length) throw new Error(errors.join("\n"));
  summary.browserErrors = errors;
  summary.calls = calls;
  summary.host = "controlled browser host adapter; native server and backend data are real";
  await Bun.write(".test-tmp/functional-browser.json", JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally { await browser.close(); await client.close(); }
