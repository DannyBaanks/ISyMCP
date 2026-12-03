#!/usr/bin/env bun
// src/mcp/memory.ts — Servidor MCP stdio dedicado `isymcp-memory` (ISyMem × ISyMCP).
// Expone exclusivamente las 8 herramientas de memoria persistente con política revocable,
// doble espacio (shared + agent:<id>) y cero autoridad de ejecución o filesystem arbitrario.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerMemoryTools } from "../memory/register";
import { MEMORY_TRUST_NOTICE } from "../memory/policy";
import { serverIcon } from "./icon";

const server = new McpServer(
  { name: "isymcp-memory", version: "1.0.0", icons: [serverIcon()] },
  {
    instructions:
      "Memoria técnica persistente de ISyCo vía ISyMem (niveles progresivos L0→L1→L2→L3). " +
      "Usa memory_projects / memory_context / memory_recall antes de leer notas completas con memory_show. " +
      "Guarda observaciones e hipótesis en space='agent' (por defecto) y hechos verificados en space='shared'. " +
      MEMORY_TRUST_NOTICE,
  },
);

registerMemoryTools(server);
await server.connect(new StdioServerTransport());
