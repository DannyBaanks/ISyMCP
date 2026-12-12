// src/mcp/disk.ts — Servidor MCP stdio dedicado `isymcp-disk` (cero Electron).
// Informe, plan y limpieza de disco headless: reemplaza la GUI de Baobab.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerDiskTools } from "../disk/register";
import { allowedRoots } from "../disk/policy";
import { serverIcon } from "./icon";

const server = new McpServer(
  { name: "isymcp-disk", version: "1.2.0", icons: [serverIcon()] },
  {
    instructions:
      "Analiza y limpia disco sin GUI con motor paralelo Zig (`baobab_zig_scan`). Flujo: disk_view (vista visual estilo Baobab con gráfico de anillos/árbol PNG + árbol jerárquico con %, elementos y mtime, solo lectura), disk_duplicates (archivos repetidos exactos por BLAKE3 ordenados por espacio desperdiciado, separando tracked vs sin commit para saber qué eliminar rápido) o disk_report (tabla plana) -> disk_plan (o disk_duplicates con create_plan=true) -> revisar con el usuario -> disk_apply (dry-run por defecto, confirm=true para " +
      "borrar). disk_apply solo borra items de un plan persistido y dentro de las raíces permitidas: " +
      allowedRoots().join(", ") +
      ". Nunca borres sin que el usuario apruebe el manifiesto; los planes marcan como `keep` el historial git, toolchains y datos de usuario.",
  },
);
registerDiskTools(server);
await server.connect(new StdioServerTransport());
