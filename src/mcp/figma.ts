// src/mcp/figma.ts — Servidor MCP stdio dedicado `isymcp-figma` para ISyMCP Hub.
// Optimiza la Figma REST API oficial con caché en disco, poda semántica, extracción local de tokens y jobs asíncronos.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerFigmaTools } from "../figma/register";
import { serverIcon } from "./icon";

const server = new McpServer(
  { name: "isymcp-figma", version: "1.0.0", icons: [serverIcon()] },
  {
    instructions:
      "Servidor MCP propio y asíncrono de Figma sobre la REST API oficial (requiere FIGMA_API_KEY o ~/.codex-web-http/figma/token). " +
      "Flujo recomendado: figma_status -> figma_file_outline (o async_prefetch=true para archivos grandes) -> " +
      "figma_search_nodes / figma_inspect_node (árbol semántico podado) -> figma_extract_tokens (json/css/tailwind/swiftui) -> " +
      "figma_export_batch (descarga paralela asíncrona con SHA-256) + figma_job_status.",
  },
);

registerFigmaTools(server);
await server.connect(new StdioServerTransport());
