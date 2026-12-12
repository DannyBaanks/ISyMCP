import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { playbookPath } from "../src/design/playbook";

const root = process.env.ISYMCP_CLOUDEX_ROOT || join(homedir(), "Development", "ISyCo");
const entry = join("docs", "design", "cloudex", "query.py");

async function withServer(checkout: string, run: (client: Client, state: string) => Promise<void>) {
  const state = mkdtempSync(join(tmpdir(), "cloudex-stdio-"));
  const client = new Client({ name: "independent-design-client", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(import.meta.dir, "../src/mcp/design.ts")],
      env: { ...process.env, CLOUDEX_DEBUG: "1", CLOUDEX_TEST_SECRET: "test-only", ISYMCP_CLOUDEX_ROOT: checkout, CODEX_WEB_HTTP_HOME: state } as Record<string, string>,
    }));
    await run(client, state);
  } finally {
    await client.close();
  }
}

test("stdio discovery, schema, trace and fail-closed protocol", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "cloudex-contract-"));
  await withServer(checkout, async (client, state) => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(["claude_design", "cloudex_design"]);
    const uris = (await client.listResources()).resources.map(r => r.uri);
    expect(uris.sort()).toEqual(["cloudex://contracts/request-v1", "cloudex://contracts/response-v1"]);
    // TEMP diagnostics (#127): short timeouts so later steps still run and show in the log.
    const probe = async (label: string, uri: string) => {
      const started = Date.now();
      try { await client.readResource({ uri }, { timeout: 4000 }); console.error(`[probe] ${label} resolved ${Date.now() - started}ms`); }
      catch (e) { console.error(`[probe] ${label} rejected ${Date.now() - started}ms ${(e as Error).message.slice(0, 160)}`); }
    };
    await probe("unknown uri", "cloudex://contracts/nope-v1");
    await probe("missing contract", uris[0]!);
    const pinged = Date.now();
    await client.ping({ timeout: 4000 }).then(() => console.error(`[probe] ping ok ${Date.now() - pinged}ms`), e => console.error(`[probe] ping failed ${(e as Error).message}`));
    const tool = tools.find(t => t.name === "cloudex_design")!;
    expect(tool.annotations).toBeUndefined();
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(tool.outputSchema?.properties?.authority).toBeDefined();
    const call = (args: Record<string, unknown>) => client.callTool({ name: tool.name, arguments: args });
    expect((await call({ action: "guide" })).isError).toBe(true); // missing engine
    mkdirSync(join(checkout, "docs/design/cloudex"), { recursive: true });
    const path = join(checkout, entry);
    writeFileSync(path, 'print("incompatible")');
    expect((await call({ action: "verify" })).isError).toBe(true);
    writeFileSync(path, 'import json\nprint(json.dumps(dict(schema_version="cloudex-design/1",action="audit",auto_execute=True,authority="EXECUTE")))');
    expect((await call({ action: "audit" })).isError).toBe(true);
    writeFileSync(path, `
import json, os, sys
assert "CLOUDEX_TEST_SECRET" not in os.environ
q = json.load(sys.stdin)
if q.get("topic") == "reject":
    sys.exit("denied")
print(json.dumps(dict(schema_version="cloudex-design/1", action=q["action"], auto_execute=False, authority="CONTEXT_ONLY")))
`);
    const ok = await call({ action: "guide", context: { task: "brief kept off the trace" } });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toMatchObject({ action: "guide", auto_execute: false, authority: "CONTEXT_ONLY" });
    expect(ok.content).toEqual([{ type: "text", text: JSON.stringify(ok.structuredContent) }]);
    expect((await call({ action: "guide", context: { task: "🌊".repeat(240) } })).isError).toBeFalsy();
    expect((await call({ action: "guide", context: { task: "a" + " ".repeat(240) } })).isError).toBe(true);
    expect((await call({ action: "guide", schema_version: "cloudex-design/2" })).isError).toBe(true);
    expect((await call({ action: "guide", worktree: "/some/path" })).isError).toBe(true);
    expect((await call({ action: "guide", context: { command: "anything" } })).isError).toBe(true);
    expect((await call({ action: "guide", topic: "reject" })).isError).toBe(true);
    const log = readFileSync(join(state, "mcp-trace.log"), "utf8");
    expect(log).not.toContain("brief kept off the trace");
    expect(log).toContain('"tool":"cloudex_design"');
    expect(log).toContain('"ok":false');
    expect(log).toContain('"ok":true');
  });
}, 90_000);

test.skipIf(!existsSync(join(root, entry)))("nine real design actions over stdio and a legacy checklist", async () => {
  await withServer(root, async client => {
    for (const kind of ["request", "response"]) {
      const uri = `cloudex://contracts/${kind}-v1`;
      const resource = (await client.readResource({ uri })).contents[0]!;
      expect(resource.mimeType).toBe("application/schema+json");
      if (!("text" in resource)) throw new Error("Expected a textual JSON Schema resource");
      expect(resource.text).toBe(readFileSync(join(root, "docs/design/cloudex/contracts", `${kind}-v1.schema.json`), "utf8"));
      expect(JSON.parse(resource.text).allOf.length).toBeGreaterThan(0);
    }
    const options = [
      { name: "Atlas", layout: "atlas", navigation: "facetas", hierarchy: "objeto", interaction: "exploracion" },
      { name: "Registro", layout: "tabla", navigation: "indice", hierarchy: "excepcion", interaction: "inspeccion" },
    ];
    for (const action of ["guide", "direction", "platform", "motion", "component", "product", "compare", "audit", "verify"]) {
      const result = await client.callTool({ name: "cloudex_design", arguments: {
        schema_version: "cloudex-design/1", action,
        context: { platform: "web", product: "field log", task: "Keyboard navigation in a long results list" },
        ...(action === "compare" ? { alternatives: options } : {}),
      }});
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ action, authority: "CONTEXT_ONLY", auto_execute: false });
      if (action === "verify") expect(JSON.stringify(result.structuredContent)).toContain("NOT_DEMONSTRATED");
    }
    const args = { action: "verify", evidence_id: "field-log-occluded" };
    const occluded = await client.callTool({ name: "cloudex_design", arguments: args });
    expect(occluded.isError).toBeFalsy();
    expect(occluded.structuredContent).toMatchObject({
      result: { assessment: { evidence_id: args.evidence_id, status: "FAIL", axes: { accessibility: { status: "FAIL" } } } },
    });
    if (process.env.CLOUDEX_STDIO_EVIDENCE === "1") {
      console.log(JSON.stringify({ server: client.getServerVersion(), request: args, structuredContent: occluded.structuredContent }));
    }
    if (existsSync(playbookPath())) {
      const legacy = await client.callTool({ name: "claude_design", arguments: { action: "checklist" } });
      expect(legacy.isError).toBeFalsy();
      expect(JSON.stringify(legacy.content)).toContain("MUST");
    }
  });
});
