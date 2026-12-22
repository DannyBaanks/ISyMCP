// src/phone/tools.ts — Herramientas de ISyMCP que la app del celular puede ofrecerle a su asistente.
//
// Es una lista cerrada sacada del registro único del gateway (src/mcp/gateway-actions.ts): nada de
// lo que no esté aquí se puede llamar desde el celular. Cada una dice si solo lee ("read") o si
// cambia algo ("change"); las que cambian algo piden la llave approve (Face ID en el celular) y,
// además, siguen pasando por las compuertas de siempre (host_shell, agent_spawn) dentro del handler.
import { GATEWAY_ACTIONS } from "../mcp/gateway-actions";

export type PhoneToolRisk = "read" | "change";

interface PhoneToolSpec {
  action: string;
  /** Nombre corto para la app, en lenguaje normal. */
  title: string;
  risk: PhoneToolRisk;
}

/** Lo que el celular puede usar, en el orden en que la app lo muestra. */
export const PHONE_TOOL_SPECS: readonly PhoneToolSpec[] = [
  { action: "monitor.status", title: "Ver el estado de la computadora", risk: "read" },
  { action: "monitor.tasks", title: "Ver tareas", risk: "read" },
  { action: "process.top", title: "Ver qué está usando la computadora", risk: "read" },
  { action: "tui.consoles", title: "Ver consolas de agentes", risk: "read" },
  { action: "tui.agents", title: "Ver agentes disponibles", risk: "read" },
  { action: "tui.log", title: "Leer lo que escribió una consola", risk: "read" },
  { action: "github.status", title: "Ver el estado de GitHub", risk: "read" },
  { action: "github.repos", title: "Ver repositorios de GitHub", risk: "read" },
  { action: "github.prs", title: "Ver pull requests", risk: "read" },
  { action: "github.issues", title: "Ver issues", risk: "read" },
  { action: "memory.projects", title: "Ver proyectos en la memoria", risk: "read" },
  { action: "memory.recall", title: "Buscar en la memoria", risk: "read" },
  { action: "hive.status", title: "Ver el tablero de agentes", risk: "read" },
  { action: "link.status", title: "Ver otras computadoras enlazadas", risk: "read" },
  { action: "compute.list", title: "Ver trabajos pesados", risk: "read" },
  { action: "dash.sessions", title: "Ver sesiones de Claude Code y Antigravity", risk: "read" },
  { action: "errors.recent", title: "Ver los últimos errores", risk: "read" },
  { action: "shell.exec", title: "Correr un comando en la terminal", risk: "change" },
  { action: "tui.spawn", title: "Abrir una consola de agente", risk: "change" },
  { action: "tui.send", title: "Escribirle a una consola de agente", risk: "change" },
  { action: "dash.send", title: "Escribirle a una sesión de agente", risk: "change" },
  { action: "monitor.respond", title: "Responder una tarea", risk: "change" },
  { action: "memory.add", title: "Guardar en la memoria", risk: "change" },
];

export interface PhoneToolParam {
  name: string;
  type: "string" | "number" | "boolean";
  description: string;
  required: boolean;
}

export interface PhoneTool {
  action: string;
  title: string;
  family: string;
  risk: PhoneToolRisk;
  description: string;
  params: PhoneToolParam[];
}

function paramType(description: string): PhoneToolParam["type"] {
  const head = description.trim().toLowerCase();
  if (head.startsWith("number") || head.startsWith("integer")) return "number";
  if (head.startsWith("boolean")) return "boolean";
  return "string";
}

function isRequired(description: string): boolean {
  const lower = description.toLowerCase();
  return lower.includes("obligatorio") || lower.includes("requerido") || lower.includes("required");
}

/** Catálogo para la app: solo las acciones de la lista que existen en esta versión de ISyMCP. */
export function listPhoneTools(): PhoneTool[] {
  const out: PhoneTool[] = [];
  for (const spec of PHONE_TOOL_SPECS) {
    const found = GATEWAY_ACTIONS.find((a) => a.name === spec.action);
    if (!found) continue;
    out.push({
      action: spec.action,
      title: spec.title,
      family: found.family,
      risk: spec.risk,
      description: found.glossary.description,
      params: Object.entries(found.glossary.parameters ?? {}).map(([name, description]) => ({
        name,
        type: paramType(String(description)),
        description: String(description),
        required: isRequired(String(description)),
      })),
    });
  }
  return out;
}

/** La herramienta de la lista con ese nombre (exacto, sin alias), o null. */
export function phoneTool(action: unknown): PhoneToolSpec | null {
  const name = typeof action === "string" ? action.trim().toLowerCase() : "";
  return PHONE_TOOL_SPECS.find((s) => s.action === name) ?? null;
}

/** Recorta la salida para que el celular no reciba megas de texto. */
export const PHONE_TOOL_OUTPUT_MAX = 48 * 1024;

export function clipToolOutput(value: unknown): { text: string; truncated: boolean } {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "null";
  } catch {
    text = String(value);
  }
  if (text.length <= PHONE_TOOL_OUTPUT_MAX) return { text, truncated: false };
  return { text: `${text.slice(0, PHONE_TOOL_OUTPUT_MAX)}\n… (salida recortada)`, truncated: true };
}
