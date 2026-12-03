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
      env: { ...process.env, ISYMCP_CLOUDEX_ROOT: checkout, CODEX_WEB_HTTP_HOME: state } as Record<string, string>,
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
    const tool = tools.find(t => t.name === "cloudex_design")!;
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
import json, sys
q = json.load(sys.stdin)
if q.get("topic") == "reject":
    sys.exit("denied")
print(json.dumps(dict(schema_version="cloudex-design/1", action=q["action"], auto_execute=False, authority="CONTEXT_ONLY")))
`);
    const ok = await call({ action: "guide", context: { task: "brief kept off the trace" } });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toMatchObject({ action: "guide", auto_execute: false, authority: "CONTEXT_ONLY" });
    expect(ok.content).toEqual([{ type: "text", text: JSON.stringify(ok.structuredContent) }]);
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
});

test.skipIf(!existsSync(join(root, entry)))("real guide and verification over stdio, legacy checklist remains callable", async () => {
  await withServer(root, async client => {
    for (const action of ["guide", "verify"]) {
      const result = await client.callTool({ name: "cloudex_design", arguments: {
        schema_version: "cloudex-design/1", action, context: { platform: "web", task: "Keyboard navigation in a long results list" },
      }});
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ action, authority: "CONTEXT_ONLY", auto_execute: false });
      if (action === "verify") expect(JSON.stringify(result.structuredContent)).toContain("NOT_DEMONSTRATED");
    }
    if (existsSync(playbookPath())) {
      const legacy = await client.callTool({ name: "claude_design", arguments: { action: "checklist" } });
      expect(legacy.isError).toBeFalsy();
      expect(JSON.stringify(legacy.content)).toContain("MUST");
    }
  });
});
