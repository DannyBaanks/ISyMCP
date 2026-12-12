// Servidor MCP stdio isymcp-design para Teacher Claude y CLOUDEX_DESIGN.
// Sirve el playbook "Teacher Claude" (cómo diseña Claude las interfaces de ISyCo) a cualquier agente.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerCloudexDesign } from "../design/cloudex";
import { registerDesignTools } from "../design/register";
import { playbookPath } from "../design/playbook";
import { serverIcon } from "./icon";

const server = new McpServer(
  { name: "isymcp-design", version: "1.1.0", icons: [serverIcon()] },
  {
    instructions:
      "CLOUDEX_DESIGN ofrece dirección, componentes, movimiento, comparación y auditoría con evidencia. Llama cloudex_design con action=guide y una tarea breve. " +
      "Claude Design: antes de diseñar o editar una interfaz, llama claude_design(action=overview), luego checklist y platform; " +
      "rellena template ANTES de tocar código; tras editar, review sobre cada archivo cambiado y (iOS) typecheck; cierra con rubric, " +
      "marcando cada eje PASA / NO PASA / NO VERIFICADO con evidencia. Un render no es una captura y una captura no es una prueba en " +
      `dispositivo (R10). Fuente: ${playbookPath()}.`,
  },
);
registerDesignTools(server);
registerCloudexDesign(server);
// TEMP diagnostics for the Windows CI stall (#127).
const transport = new StdioServerTransport();
if (process.env.CLOUDEX_DEBUG) {
  process.stdin.on("data", chunk => console.error(`[srv stdin] ${chunk.length}B ${String(chunk).slice(0, 120)}`));
  const send = transport.send.bind(transport);
  transport.send = async message => {
    console.error(`[srv send] ${JSON.stringify(message).slice(0, 160)}`);
    await send(message);
    console.error("[srv sent]");
  };
}
await server.connect(transport);
