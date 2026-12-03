// src/mcp/design.ts — Servidor MCP stdio `isymcp-design`: la tool `claude_design`.
// Sirve el playbook "Teacher Claude" (cómo diseña Claude las interfaces de ISyCo) a cualquier agente.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerDesignTools } from "../design/register";
import { playbookPath } from "../design/playbook";
import { serverIcon } from "./icon";

const server = new McpServer(
  { name: "isymcp-design", version: "1.0.0", icons: [serverIcon()] },
  {
    instructions:
      "Claude Design: antes de diseñar o editar una interfaz, llama claude_design(action=overview), luego checklist y platform; " +
      "rellena template ANTES de tocar código; tras editar, review sobre cada archivo cambiado y (iOS) typecheck; cierra con rubric, " +
      "marcando cada eje PASA / NO PASA / NO VERIFICADO con evidencia. Un render no es una captura y una captura no es una prueba en " +
      `dispositivo (R10). Fuente: ${playbookPath()}.`,
  },
);
registerDesignTools(server);
await server.connect(new StdioServerTransport());
