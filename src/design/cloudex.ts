// The data and decision rules live alongside Teacher Claude's playbook in ISyCo.
// Only the operator chooses the checkout. A tool argument never becomes a path or argv.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { scrubbedEnv } from "../permissions";
import { appendTrace } from "../tool-trace";

const actions = ["guide", "audit", "direction", "component", "motion", "platform", "product", "compare", "verify"] as const;
const axes = ["functionality", "implementation", "usability", "accessibility", "identity", "originality", "performance", "intent"] as const;
// JSON Schema and the Python contract count Unicode code points, while JS .length counts UTF-16 units.
const shortText = z.string().min(1).regex(/\S/u).refine(value => value.length <= 480 && [...value].length <= 240)
  .meta({ maxLength: 240 });
const alternative = z.strictObject({
  name: shortText, layout: shortText, navigation: shortText, hierarchy: shortText, interaction: shortText,
});
const input = z.strictObject({
  schema_version: z.literal("cloudex-design/1").optional().describe("Versión del contrato (por defecto cloudex-design/1)"),
  action: z.enum(actions),
  topic: shortText.optional().describe("Identificador exacto de una ficha del playbook para guide"),
  context: z.strictObject({
    platform: shortText.optional(), product: shortText.optional(), audience: shortText.optional(),
    identity: shortText.optional(), framework: shortText.optional(), performance: shortText.optional(),
    accessibility: shortText.optional(), interaction: shortText.optional(), composition: shortText.optional(),
    task: shortText.optional(),
  }).optional(),
  alternatives: z.array(alternative).min(2).max(4).optional().describe("Opciones estructurales para compare"),
  evidence_id: shortText.optional().describe("ID publicado por el laboratorio de evidencia"),
  observations: z.array(z.strictObject({ axis: z.enum(axes), observation: shortText })).max(16).optional(),
});
const output = z.looseObject({
  schema_version: z.literal("cloudex-design/1"),
  authority: z.literal("CONTEXT_ONLY"),
  auto_execute: z.literal(false),
  action: z.enum(actions),
});

function checkoutRoot(): string {
  return process.env.ISYMCP_CLOUDEX_ROOT || join(homedir(), "Development", "ISyCo");
}

// On Windows `python3` usually resolves to the Microsoft Store alias instead of Python
// (see src/tablero/config.ts); the rest of the repo calls `python` there.
function pythonBin(): string {
  return process.platform === "win32" ? "python" : "python3";
}

// Python on Windows needs SystemRoot and friends to start; scrubbedEnv keeps only POSIX names.
const windowsEnv = process.platform === "win32"
  ? ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA"]
  : [];

function query(args: z.infer<typeof input>, signal: AbortSignal): Promise<z.infer<typeof output>> {
  const root = checkoutRoot();
  const entry = join(root, "docs", "design", "cloudex", "query.py");
  return new Promise((resolve, reject) => {
    const child = execFile(pythonBin(), ["-I", "-B", entry], {
      env: scrubbedEnv(process.env, windowsEnv),
      cwd: root, signal, timeout: 12_000, maxBuffer: 512 * 1024, encoding: "utf8",
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = error.code === 2 ? stderr.trim().slice(0, 400) : "";
        reject(new Error(detail || "No se pudo consultar CLOUDEX_DESIGN. Revisa Python 3 y el checkout ISYMCP_CLOUDEX_ROOT."));
        return;
      }
      try {
        const parsed = output.parse(JSON.parse(stdout));
        if (parsed.action !== args.action) throw new Error();
        resolve(parsed);
      } catch {
        reject(new Error("El motor devolvió una respuesta incompatible con cloudex-design/1."));
      }
    });
    // A missing executable or early exit can close stdin before the buffered request is flushed.
    // The execFile callback reports the primary error and owns completion.
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(args));
  });
}

export function registerCloudexDesign(server: McpServer): void {
  for (const kind of ["request", "response"] as const) {
    const uri = `cloudex://contracts/${kind}-v1`;
    server.registerResource(`cloudex-${kind}-v1`, uri, {
      title: `CLOUDEX_DESIGN v1 · ${kind}`, mimeType: "application/schema+json",
      description: "Contrato JSON Schema completo con las restricciones específicas de cada acción.",
    }, async () => {
      const path = join(checkoutRoot(), "docs", "design", "cloudex", "contracts", `${kind}-v1.schema.json`);
      if (process.env.CLOUDEX_DEBUG) console.error(`[srv resource] ${uri} exists=${existsSync(path)}`);
      // Check first and read synchronously: on the Windows CI runner an async read of a missing
      // file never answered, so the client waited until its own 60 s timeout.
      if (!existsSync(path)) throw new Error(`No se encontró el contrato ${kind}-v1 en el checkout ISYMCP_CLOUDEX_ROOT.`);
      const schema = readFileSync(path, "utf8");
      return { contents: [{ uri, mimeType: "application/schema+json", text: schema }] };
    });
  }
  server.registerTool("cloudex_design", {
    title: "CLOUDEX_DESIGN",
    description: "Consulta de diseño Claude × Codex para cualquier agente. Empieza con guide y context.task. " +
      "direction propone composiciones, compare contrasta alternativas, component y motion diseñan comportamiento, " +
      "platform adapta al entorno, product presenta repositorios, audit y verify califican la evidencia disponible. " +
      "Consulta los esquemas completos en cloudex://contracts/request-v1 y cloudex://contracts/response-v1. " +
      "Respuesta JSON versionada, de solo contexto. Las referencias ISyMem se consultan mediante memory_show.",
    inputSchema: input,
    outputSchema: output,
  }, async (args, extra) => {
    const trace = { tool: "cloudex_design", action: args.action, call_id: randomUUID() };
    appendTrace("call", trace);
    try {
      const data = await query(args, extra.signal);
      appendTrace("tool.result", { ...trace, ok: true });
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
      appendTrace("tool.result", { ...trace, ok: false });
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Error de consulta." }] };
    }
  });
}
