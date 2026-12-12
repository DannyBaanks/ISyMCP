// src/mcp/gateway-actions.ts — Registro ÚNICO de acciones del gateway `isymcp(action=...)`.
//
// Antes, el glosario (lo que ChatGPT lee con action='glossary') y los handlers (una cadena de
// `if (normalized === ...)`) eran dos fuentes separadas, y `describe` tenía su propio mapa de alias.
// Ahora cada acción declara aquí su nombre, alias, familia, entrada del glosario y handler; el
// glosario y `describe` se generan de esta lista (src/mcp/gateway.ts).
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { spawnAgentTui } from "../tui-launcher";
import { checkGate } from "../permissions";
import { adminEnabled } from "../admin/state";
import { markTainted } from "../taint";
import { insertTask, respondTask } from "../monitor/tasks";
import { join as joinPath } from "node:path";
import { GITHUB_MCP_TOOLS } from "../github/mcp-tools";
import { callGitHubApi } from "../github/client";
import { openBridgeMonitorStack } from "../remote-monitor";
import { ISYMCP_AGENT_PROTOCOL_MD } from "../agent-protocol";
import { executeShellCommand } from "../shell/executor";
import { diagnose, errorCatalog, recentErrors } from "../bridge-errors";

export interface GlossaryEntry {
  description: string;
  parameters: Record<string, string>;
  example?: Record<string, unknown>;
}

export interface GatewayResult {
  ok: boolean;
  result: unknown;
  error?: string;
}

export interface GatewayAction {
  /** Nombre canónico `<familia>.<acción>`. */
  name: string;
  family: string;
  /** Otros nombres que despacha (y que `describe` también entiende). */
  aliases?: string[];
  /** Nombres que solo `describe` entiende (atajos de documentación). */
  describeAliases?: string[];
  glossary: GlossaryEntry;
  /** Sin handler: se resuelve por una familia de prefijo (media.*, comfyui.*). */
  handler?: (args: Record<string, any>, normalized: string) => Promise<GatewayResult>;
}

export interface PrefixFamily {
  family: string;
  matches: (normalized: string) => boolean;
  handler: (args: Record<string, any>, normalized: string) => Promise<GatewayResult>;
}

/** Cabecera del glosario. */
export const GLOSSARY_HEADER = {
  "isymcp_version": "1.1.0",
  "gateway": "isymcp",
  "description": "Glosario oficial de capacidades de ISyMCP (Universal Gateway estilo REA).",
  "usage_instruction": "Para invocar cualquier herramienta usa: isymcp(action='<familia>.<accion>', arguments={...}). Para ver este glosario usa: isymcp(action='glossary')."
};

/** Descripción de cada familia, en el orden en que aparece en el glosario. */
export const FAMILY_DESCRIPTIONS: Record<string, string> = {
  "errors": "Diagnóstico de fallos del bridge: catálogo de códigos (causa, remedio, quién lo arregla), explicación de un mensaje de error y últimos fallos reales de la máquina (tools, permisos denegados, salud del túnel).",
  "tui": "Orquestación y despliegue de consolas interactivas de agentes (agy, claude, opencode, openisy, isycode, codex, gemini, copilot, droid, kimi, crush, hermes, openclaw) en el escritorio local.",
  "process": "Métricas de procesos de la máquina vía ISyTask (solo lectura, esquema versionado isytask.process-metrics/v1): top por CPU/memoria/E/S y detalle por PID con identidad (boot_id, pid, starttime).",
  "github": "Operaciones autenticadas con GitHub mediante el token PAT de Danny (DannyBaanks) almacenado en ISyMCP.",
  "monitor": "Coordinación asíncrona, colas de tareas con SQLite WAL y recibos criptográficos HMAC.",
  "media": "Análisis técnico y preparación de archivos de audio y video locales sin salir de la máquina.",
  "comfyui": "Generación de imágenes y workflows locales con ComfyUI.",
  "protocol": "Protocolo oficial de bootstrap, persistencia y ciclo de vida para agentes interactivos.",
  "shell": "Ejecución directa de comandos shell/bash en la máquina de Danny con persistencia de directorio de trabajo (cwd).",
  "fuzz": "Suite de pruebas adversariales y fuzzing para configs de TUIs y Universal Gateway.",
  "openisy": "Túnel bidireccional hacia OpenISy/OpenCode (HTTP v2 Daemon) para orquestar su TUI en vivo (como usuario o como agente sintético) y despachar sub-agentes multi-provider con o sin API keys externas.",
  "openswift": "Simulador visual de pantallas SwiftUI en iPhone e iPad (OpenSwift): renderiza código o archivos .swift a capturas PNG Retina para que el modelo vea visualmente la interfaz.",
  "handoff": "Carga unificada en 1 paso de handoffs compactados por NVIDIA Nemotron en el Baúl (`compacted/`) junto con verificación viva de archivos, estado git y búsqueda `ziggrep`.",
  "hive": "Coordinación multi-agente headless en disco (extraída de isyco-worlds, sin GUI): registry, board.md, tasks.json, inboxes/outboxes y router.",
  "link": "Enlace cifrado E2E entre máquinas (munder-link@1 sobre LAN/Tailscale): peers, estado de oficina y delegación Hive.",
  "compute": "Ejecución remota asíncrona de procesos CPU/WSL2/GPU (ej. PC Xeon Windows con RTX 4060) sobre ISyMCP Link con slots de recursos, streaming de logs y descarga verificada por SHA-256.",
  "memory": "Memoria técnica persistente ISyMem × ISyMCP (L0→L3) con doble espacio (compartido por proyecto + personal por agente), permisos revocables en vivo, auditoría y cero autoridad de ejecución.",
  "dash": "Sesiones de agentes en claude-dash (Claude Code) y agy-dash (Antigravity): listarlas con id estable y mandar un mensaje a una sesión viva.",
  "ask": "Buzón de preguntas asíncronas de agentes locales (isymcp ask --async): responder con el token de un solo uso del mensaje y despertar al agente.",
  "compose": "Orquestación fail-closed de especificaciones Compose versionadas en ISyMem (compose.save, compose.dispatch, compose.list, compose.complete) con aprobación local del operador y reconciliación con evidencia.",
  "disk": "Análisis visual y limpieza segura de espacio en disco estilo GNOME Baobab (motor paralelo Zig `baobab_zig_scan`): vista interactiva con gráfico PNG de anillos/árbol (`disk.view` / `baobab`), detector de archivos repetidos por BLAKE3 y estado Git (`disk.duplicates` / `baobab.dupes`), reportes (`disk.report`), manifiestos de limpieza (`disk.plan`) y ejecución dry-run/confirmada (`disk.apply`)."
};

/** Consolas registradas (para el vínculo verificado proceso → console_id). Nunca lanza. */
function registeredConsoles() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { listConsoles } = require("../console-registry") as typeof import("../console-registry");
    const { db, env } = openBridgeMonitorStack();
    try {
      return listConsoles(db, 50, env);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/** Entrada del CLI isymcp que las consolas usan para responder. */
function isymcpCliEntry(): string {
  return joinPath(import.meta.dir, "..", "isymcp.ts");
}

export const GATEWAY_ACTIONS: GatewayAction[] = [
  {
    name: "errors.catalog",
    family: "errors",
    aliases: ["errors", "error_catalog"],
    glossary: {
      "description": "Catálogo completo de códigos de fallo de ISyMCP: capa (transport/token/permission/sandbox/arguments/process/internal), quién lo arregla (model = tú reintentas distinto; operator = Danny en su terminal), causa, remedio y comando sugerido para Danny.",
      "parameters": {},
      "example": {},
    },
    handler: async () => ({ ok: true, result: { codes: errorCatalog() } }),
  },
  {
    name: "errors.explain",
    family: "errors",
    aliases: ["error_explain", "explain_error"],
    glossary: {
      "description": "Explica un mensaje de error (aunque venga de tu lado, p. ej. 'McpServerError: Session terminated') o un código del catálogo: devuelve {code, layer, who_fixes, cause, remedy, command}.",
      "parameters": { "message": "Texto exacto del error o código (string, requerido)" },
      "example": { "message": "INVALID_ARGUMENT: McpServerError: Session terminated" },
    },
    handler: async (args) => {
      const message = String(args.message ?? args.error ?? args.code ?? "").trim();
      if (!message) return { ok: false, result: null, error: "message requerido" };
      return { ok: true, result: diagnose(message) };
    },
  },
  {
    name: "errors.recent",
    family: "errors",
    aliases: ["error_recent", "last_errors"],
    glossary: {
      "description": "Últimos fallos reales en la máquina de Danny, cada uno con su diagnosis: errores de tools codex_*, permisos denegados (shell/agents) y salud de los túneles (poll timeouts seguidos = túnel atascado). Úsalo para decirle a Danny qué falló y cómo arreglarlo.",
      "parameters": { "limit": "Máximo de entradas por lista (int, 1-100, por defecto 20)" },
      "example": { "limit": 10 },
    },
    handler: async (args) => ({ ok: true, result: recentErrors(Number(args.limit ?? 20)) }),
  },
  {
    name: "tui.spawn",
    family: "tui",
    aliases: ["spawn", "tui"],
    glossary: {
      "description": "Abre una consola TUI de un agente (por defecto agy) en una ventana visible (gnome-terminal/tmux) con auto-registro de tarea, identidad de consola y enlace al bus del monitor. Usa tui.agents para ver qué agentes hay instalados.",
      "parameters": {
        "prompt": "string (obligatorio: instrucción o tarea para el nuevo agente)",
        "agent": "string (opcional, por defecto 'agy'): agy | claude | opencode | openisy | isycode | codex | gemini | copilot | droid | kimi | crush | hermes | openclaw",
        "mode": "enum: 'plan' | 'auto' | 'accept-edits' (por defecto 'auto')",
        "title": "string (opcional: título de la ventana)",
        "terminal": "enum: 'auto' | 'gui' | 'tmux' (por defecto 'auto')",
        "task_id": "string (opcional: ID de tarea para vincular con el monitor, auto-generado si se omite)",
        "operation_id": "string (opcional: ID de operación asociada)"
      },
      "example": {
        "action": "tui.spawn",
        "arguments": {
          "prompt": "Auditar arquitectura y pruebas en modo seguro",
          "agent": "opencode"
        }
      }
    },
    handler: async (args) => {
    const dryRunOnly = args.dryRun === true || args.dry_run === true; // no ejecuta nada: solo muestra el comando
    if (!dryRunOnly) {
      const gate = checkGate("agent_spawn", "tui.spawn", { agent: String(args.agent ?? "agy"), cwd: args.cwd, prompt: String(args.prompt ?? "") });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };
    }
    // Saltarse los permisos del agente solo desde la CLI local del operador, nunca por el gateway.
    if (args.dangerously_skip_permissions === true && !adminEnabled()) {
      return { ok: false, result: null, error: "DENIED: dangerously_skip_permissions solo desde la CLI local (isymcp tui spawn), no por MCP" };
    }
    const res = await spawnAgentTui({
      agent: args.agent ? String(args.agent) : "agy",
      prompt: String(args.prompt ?? "Hola Danny, consola coordinada por ISyMCP"),
      cwd: args.cwd ? String(args.cwd) : undefined,
      title: args.title ? String(args.title) : undefined,
      mode: args.mode as any,
      terminalPreference: args.terminal as any,
      dangerouslySkipPermissions: args.dangerously_skip_permissions === true && adminEnabled(),
      includeMonitorHint: args.include_monitor_hint !== false,
      dryRun: args.dryRun === true || args.dry_run === true,
      taskId: args.task_id ? String(args.task_id) : undefined,
      operationId: args.operation_id ? String(args.operation_id) : undefined,
    });
    return { ok: res.ok, result: res, error: res.error };
    },
  },
  {
    name: "tui.agents",
    family: "tui",
    aliases: ["agents.list"],
    glossary: {
      "description": "Catálogo multiharness: por agente, si está instalado, cómo recibe el prompt inicial (argv o pegado) y cómo le llegan las tareas siguientes (agy-task, background-bash o inject por tmux).",
      "parameters": {},
      "example": {
        "action": "tui.agents"
      }
    },
    handler: async (args) => {
    const { AGENT_TUIS, findAgentBinary } = await import("../agent-tuis");
    return {
      ok: true,
      result: AGENT_TUIS.map((a) => ({
        agent: a.id, label: a.label, aliases: a.aliases, installed: Boolean(findAgentBinary(a)),
        prompt_via: a.promptVia, listener: a.listener, skip_permissions: a.id === "agy",
      })),
    };
    },
  },
  {
    name: "tui.consoles",
    family: "tui",
    aliases: ["monitor.consoles", "consoles", "console"],
    glossary: {
      "description": "Lista las consolas TUI lanzadas con su identidad determinista: console_id, PID real de agy, alive (kill -0 en vivo), estado (SPAWNED/ACKED/RUNNING/COMPLETED/FAILED), token_fp, task_id y ACK firmado. Úsala para saber qué consola es cuál.",
      "parameters": {
        "limit": "number (opcional, por defecto 20)"
      },
      "example": {
        "action": "tui.consoles"
      }
    },
    handler: async (args) => {
    const { listConsoles } = await import("../console-registry");
    const { db, env } = openBridgeMonitorStack();
    try {
      return { ok: true, result: listConsoles(db, Number(args.limit ?? 20), env) };
    } catch (e) {
      return { ok: false, result: null, error: (e as Error).message };
    } finally {
      db.close();
    }
    },
  },
  {
    name: "tui.log",
    family: "tui",
    aliases: ["monitor.console_log", "console-log", "console_log"],
    glossary: {
      "description": "Log cronológico (JSONL) de una consola: spawn, PID registrado, ACK firmado, avances y cierre.",
      "parameters": {
        "console_id": "string (con-xxxxxxxx) o task_id",
        "tail": "number (opcional, últimos N eventos, por defecto 50)"
      },
      "example": {
        "action": "tui.log",
        "arguments": {
          "console_id": "con-8f3a19c2",
          "tail": 20
        }
      }
    },
    handler: async (args) => {
    const { readConsoleLog } = await import("../console-registry");
    const { db } = openBridgeMonitorStack();
    try {
      const target = String(args.console_id ?? args.task_id ?? "");
      if (!target) return { ok: false, result: null, error: "tui.log requiere console_id (o task_id)" };
      return { ok: true, result: readConsoleLog(db, target, Number(args.tail ?? 50)) };
    } catch (e) {
      return { ok: false, result: null, error: (e as Error).message };
    } finally {
      db.close();
    }
    },
  },
  {
    name: "tui.send",
    family: "tui",
    aliases: ["console.send", "tui.paste"],
    glossary: {
      "description": "Escribe un mensaje o comando slash (ej. '/compact') directamente en la terminal tmux de una consola TUI como si el usuario tecleara en vivo (bracketed paste + Enter opcional), sin envoltorio de tarea.",
      "parameters": {
        "console_id": "string (con-xxxxxxxx o task_id de la consola; alternativo a tmux_session)",
        "tmux_session": "string (opcional: nombre directo de la sesión tmux si no se usa console_id)",
        "tmux_socket": "string (opcional: socket tmux -L, por defecto 'isymcp-consoles')",
        "text": "string (obligatorio: mensaje o comando a enviar)",
        "submit": "boolean (opcional, por defecto true: envía Enter después de pegar)"
      },
      "example": {
        "action": "tui.send",
        "arguments": {
          "console_id": "con-8f3a19c2",
          "text": "Revisa también los tests de regresión antes de cerrar",
          "submit": true
        }
      }
    },
    handler: async (args) => {
      const text = String(args.text ?? args.prompt ?? args.message ?? "");
      if (!text) return { ok: false, result: null, error: "tui.send requiere 'text'" };
      const gate = checkGate("agent_spawn", "tui.send", {
        console_id: args.console_id ? String(args.console_id) : undefined,
        tmux_session: args.tmux_session ? String(args.tmux_session) : undefined,
        text,
      });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };

      const { consoleTmuxSocket, sendRawToTmux } = await import("../console-delivery");
      let socket = args.tmux_socket ? String(args.tmux_socket) : consoleTmuxSocket();
      let session = args.tmux_session ? String(args.tmux_session) : "";
      if (!session && (args.console_id || args.task_id)) {
        const { getConsole } = await import("../console-registry");
        const { db } = openBridgeMonitorStack();
        try {
          const rec = getConsole(db, String(args.console_id ?? args.task_id));
          if (!rec) return { ok: false, result: null, error: `console_not_found:${String(args.console_id ?? args.task_id)}` };
          if (!rec.tmux_session) return { ok: false, result: null, error: `La consola ${rec.console_id} (${rec.agent}) no tiene sesión tmux asociada` };
          session = rec.tmux_session;
          if (rec.tmux_socket) socket = rec.tmux_socket;
        } finally {
          db.close();
        }
      }
      if (!session) return { ok: false, result: null, error: "tui.send requiere 'console_id' o 'tmux_session'" };
      const submit = args.submit !== false;
      const delivery = sendRawToTmux(socket, session, text, submit);
      return {
        ok: delivery.delivered,
        result: { tmux_socket: socket, tmux_session: session, submit, ...delivery },
        error: delivery.delivered ? undefined : delivery.reason,
      };
    },
  },
  {
    name: "tui.keys",
    family: "tui",
    aliases: ["console.keys"],
    glossary: {
      "description": "Envía teclas especiales ('Escape', 'C-c', 'Enter', 'Tab', 'y', 'Up', 'Down') a la sesión tmux de una consola TUI para cancelar turnos, navegar menús o confirmar diálogos interactivos.",
      "parameters": {
        "console_id": "string (con-xxxxxxxx o task_id; alternativo a tmux_session)",
        "tmux_session": "string (opcional: sesión tmux directa)",
        "tmux_socket": "string (opcional: socket tmux -L, por defecto 'isymcp-consoles')",
        "keys": "array de strings o string separado por espacios (ej. ['Escape'] o ['y', 'Enter'])"
      },
      "example": {
        "action": "tui.keys",
        "arguments": {
          "console_id": "con-8f3a19c2",
          "keys": ["y", "Enter"]
        }
      }
    },
    handler: async (args) => {
      const rawKeys = Array.isArray(args.keys)
        ? args.keys.map(String)
        : typeof args.keys === "string"
          ? args.keys.trim().split(/\s+/).filter(Boolean)
          : [];
      if (rawKeys.length === 0) return { ok: false, result: null, error: "tui.keys requiere 'keys' (ej. ['Escape'] o ['Enter'])" };
      const gate = checkGate("agent_spawn", "tui.keys", {
        console_id: args.console_id ? String(args.console_id) : undefined,
        tmux_session: args.tmux_session ? String(args.tmux_session) : undefined,
        keys: rawKeys.join(","),
      });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };

      const { consoleTmuxSocket, sendKeysToTmux } = await import("../console-delivery");
      let socket = args.tmux_socket ? String(args.tmux_socket) : consoleTmuxSocket();
      let session = args.tmux_session ? String(args.tmux_session) : "";
      if (!session && (args.console_id || args.task_id)) {
        const { getConsole } = await import("../console-registry");
        const { db } = openBridgeMonitorStack();
        try {
          const rec = getConsole(db, String(args.console_id ?? args.task_id));
          if (!rec) return { ok: false, result: null, error: `console_not_found:${String(args.console_id ?? args.task_id)}` };
          if (!rec.tmux_session) return { ok: false, result: null, error: `La consola ${rec.console_id} (${rec.agent}) no tiene sesión tmux asociada` };
          session = rec.tmux_session;
          if (rec.tmux_socket) socket = rec.tmux_socket;
        } finally {
          db.close();
        }
      }
      if (!session) return { ok: false, result: null, error: "tui.keys requiere 'console_id' o 'tmux_session'" };
      const delivery = sendKeysToTmux(socket, session, rawKeys);
      return {
        ok: delivery.delivered,
        result: { tmux_socket: socket, tmux_session: session, keys: rawKeys, ...delivery },
        error: delivery.delivered ? undefined : delivery.reason,
      };
    },
  },
  {
    name: "tui.capture",
    family: "tui",
    aliases: ["tui.screen", "tui.read", "console.capture"],
    glossary: {
      "description": "Captura el texto visible en la pantalla terminal (tmux capture-pane) de una consola TUI para ver qué está haciendo o preguntando en tiempo real.",
      "parameters": {
        "console_id": "string (con-xxxxxxxx o task_id; alternativo a tmux_session)",
        "tmux_session": "string (opcional: sesión tmux directa)",
        "tmux_socket": "string (opcional: socket tmux -L, por defecto 'isymcp-consoles')",
        "lines": "number (opcional: últimas N líneas a capturar, por defecto 80)"
      },
      "example": {
        "action": "tui.capture",
        "arguments": {
          "console_id": "con-8f3a19c2",
          "lines": 80
        }
      }
    },
    handler: async (args) => {
      const { captureTmuxPane, consoleTmuxSocket } = await import("../console-delivery");
      let socket = args.tmux_socket ? String(args.tmux_socket) : consoleTmuxSocket();
      let session = args.tmux_session ? String(args.tmux_session) : "";
      if (!session && (args.console_id || args.task_id)) {
        const { getConsole } = await import("../console-registry");
        const { db } = openBridgeMonitorStack();
        try {
          const rec = getConsole(db, String(args.console_id ?? args.task_id));
          if (!rec) return { ok: false, result: null, error: `console_not_found:${String(args.console_id ?? args.task_id)}` };
          if (!rec.tmux_session) return { ok: false, result: null, error: `La consola ${rec.console_id} (${rec.agent}) no tiene sesión tmux asociada` };
          session = rec.tmux_session;
          if (rec.tmux_socket) socket = rec.tmux_socket;
        } finally {
          db.close();
        }
      }
      if (!session) return { ok: false, result: null, error: "tui.capture requiere 'console_id' o 'tmux_session'" };
      const res = captureTmuxPane(socket, session, Number(args.lines ?? 80));
      return {
        ok: res.ok,
        result: { tmux_socket: socket, tmux_session: session, screen: res.screen },
        error: res.ok ? undefined : res.reason,
      };
    },
  },
  {
    name: "tui.message",
    family: "tui",
    aliases: ["console.message"],
    glossary: {
      "description": "Envía un mensaje de TEXTO LITERAL a UNA consola registrada (hoy: claude) elegida por su console_id exacto de tui.consoles. Antes de pegar valida destino (sesión exacta, PID del agente no reciclado, agente en primer plano) y que el editor de mensajes esté VACÍO (rehúsa diálogos de confirmación, modo shell o texto a medio escribir). Rechaza controles y prefijos de modo (/ ! # ?). Devuelve un recibo: PREPARED → DELIVERED_TO_EDITOR → SUBMITTED; nunca 'reconocido' (la TUI no emite ACK). Si queda incierto NO reinyecta: reintenta con el mismo message_id para leer el recibo. Requiere el permiso agent_spawn del operador.",
      "parameters": {
        "console_id": "string (obligatorio: con-xxxxxxxx exacto de tui.consoles; no acepta sesión tmux, socket ni PID)",
        "text": "string (obligatorio: texto literal, hasta 4000 caracteres / 200 líneas; multilínea = un solo mensaje)",
        "message_id": "string (opcional, 8-64 [A-Za-z0-9._:-]: idempotencia; el mismo id nunca se envía dos veces)",
        "submit": "boolean (opcional, por defecto true; false = deja el texto en el editor sin Enter)"
      },
      "example": {
        "action": "tui.message",
        "arguments": { "console_id": "con-8f3a19c2", "text": "Cuando termines, corre también los tests de regresión.", "message_id": "dot-20261203-0001" }
      }
    },
    handler: async (args) => {
      const { sendConsoleMessage } = await import("../console-message");
      const { db, workerSecret } = openBridgeMonitorStack();
      try {
        const res = await sendConsoleMessage(db, {
          console_id: args.console_id, text: args.text, message_id: args.message_id, submit: args.submit,
        }, {
          hmacSecret: workerSecret,
          gate: (detail) => checkGate("agent_spawn", "tui.message", detail),
        });
        return { ok: res.ok, result: res.receipt ?? null, error: res.ok ? undefined : res.error };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      } finally {
        db.close();
      }
    },
  },
  {
    name: "tui.message_status",
    family: "tui",
    aliases: ["console.message_status"],
    glossary: {
      "description": "Recibo de un mensaje enviado con tui.message (estado, línea de tiempo, sha256 del texto; nunca el texto). Solo lectura.",
      "parameters": { "message_id": "string (obligatorio)" },
      "example": { "action": "tui.message_status", "arguments": { "message_id": "dot-20261203-0001" } }
    },
    handler: async (args) => {
      const { getMessageReceipt } = await import("../console-message");
      const { db } = openBridgeMonitorStack();
      try {
        const id = String(args.message_id ?? "");
        if (!id) return { ok: false, result: null, error: "tui.message_status requiere message_id" };
        const r = getMessageReceipt(db, id);
        return r ? { ok: true, result: r } : { ok: false, result: null, error: `message_not_found:${id}` };
      } finally {
        db.close();
      }
    },
  },
  {
    name: "process.top",
    family: "process",
    aliases: ["processes", "process.list"],
    glossary: {
      "description": "Procesos que más consumen (ISyTask, esquema isytask.process-metrics/v1): CPU % de TODA la máquina, memoria privada residente, E/S de almacenamiento bytes/s, hilos, estado, pid/ppid e identidad (boot_id, pid, starttime). null + cpu_unknown/io_unknown = no medido (frío o no legible), distinto de 0. Sin argv, entorno ni rutas. Todas las consultas comparten un snapshot (caché ~2 s). console_id aparece solo si el registro verifica el vínculo; ver un proceso no da permiso para controlarlo. Solo lectura.",
      "parameters": {
        "sort": "'cpu' (defecto) | 'mem' | 'io' | 'pid'",
        "limit": "number 1..100 (defecto 10)",
        "min_cpu_pct": "number (opcional)",
        "min_mem_bytes": "number (opcional)",
        "min_io_bps": "number (opcional)",
        "include_kernel": "boolean (opcional, defecto false)"
      },
      "example": { "action": "process.top", "arguments": { "sort": "cpu", "limit": 10 } }
    },
    handler: async (args) => {
      const { processMetricsDisabled, processTop } = await import("../process-metrics");
      if (processMetricsDisabled()) return { ok: false, result: null, error: "process_metrics_disabled (ISYMCP_DISABLE_PROCESS_METRICS=1)" };
      try {
        return { ok: true, result: await processTop(args, { consoles: registeredConsoles }) };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      }
    },
  },
  {
    name: "process.get",
    family: "process",
    glossary: {
      "description": "Detalle de UN proceso por PID (mismo esquema que process.top). Pasa starttime_ticks/boot_id de una lectura anterior para exigir que sea el MISMO proceso: si el PID se recicló responde identity_mismatch. Solo lectura.",
      "parameters": {
        "pid": "number (obligatorio)",
        "starttime_ticks": "number (opcional: identidad esperada)",
        "boot_id": "string (opcional: identidad esperada)"
      },
      "example": { "action": "process.get", "arguments": { "pid": 1234 } }
    },
    handler: async (args) => {
      const { processMetricsDisabled, processGet } = await import("../process-metrics");
      if (processMetricsDisabled()) return { ok: false, result: null, error: "process_metrics_disabled (ISYMCP_DISABLE_PROCESS_METRICS=1)" };
      try {
        return { ok: true, result: await processGet(args, { consoles: registeredConsoles }) };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      }
    },
  },
  {
    name: "github.status",
    family: "github",
    glossary: {
      "description": "Consulta el estado del token activo, scopes, cuota de rate-limit y usuario autenticado.",
      "parameters": {},
      "example": {
        "action": "github.status"
      }
    },
    handler: async (args) => {
    const res = await GITHUB_MCP_TOOLS.github_status.handler();
    return { ok: true, result: res };
    },
  },
  {
    name: "github.whoami",
    family: "github",
    glossary: {
      "description": "Perfil detallado de la cuenta autenticada y organizaciones asociadas.",
      "parameters": {},
      "example": {
        "action": "github.whoami"
      }
    },
    handler: async (args) => {
    const res = await callGitHubApi("/user");
    return { ok: res.ok, result: res.data, error: res.error };
    },
  },
  {
    name: "github.repos",
    family: "github",
    glossary: {
      "description": "Lista repositorios del usuario u organización.",
      "parameters": {
        "user": "string (opcional: si se omite lista los del usuario autenticado)"
      },
      "example": {
        "action": "github.repos",
        "arguments": {
          "user": "DannyBaanks"
        }
      }
    },
    handler: async (args) => {
    const user = args.user ? String(args.user) : undefined;
    const endpoint = user ? `/users/${user}/repos` : "/user/repos";
    const res = await callGitHubApi(endpoint);
    if (res.ok) markTainted("github.repos", endpoint);
    return { ok: res.ok, result: res.data, error: res.error };
    },
  },
  {
    name: "github.prs",
    family: "github",
    glossary: {
      "description": "Lista pull requests de un repositorio.",
      "parameters": {
        "owner": "string (dueño del repositorio)",
        "repo": "string (nombre del repositorio)",
        "state": "enum: 'open' | 'closed' | 'all' (por defecto 'open')"
      },
      "example": {
        "action": "github.prs",
        "arguments": {
          "owner": "DannyBaanks",
          "repo": "chatgpt-http-mcp",
          "state": "open"
        }
      }
    },
    handler: async (args) => {
    const owner = String(args.owner ?? "");
    const repo = String(args.repo ?? "");
    if (!owner || !repo) throw new Error("github.prs requiere owner y repo");
    const state = String(args.state ?? "open");
    const res = await callGitHubApi(`/repos/${owner}/${repo}/pulls?state=${encodeURIComponent(state)}`);
    if (res.ok) markTainted("github.prs", `${owner}/${repo}`);
    return { ok: res.ok, result: res.data, error: res.error };
    },
  },
  {
    name: "github.issues",
    family: "github",
    glossary: {
      "description": "Lista issues de un repositorio.",
      "parameters": {
        "owner": "string (dueño)",
        "repo": "string (nombre del repo)",
        "state": "enum: 'open' | 'closed' | 'all' (por defecto 'open')"
      },
      "example": {
        "action": "github.issues",
        "arguments": {
          "owner": "DannyBaanks",
          "repo": "chatgpt-http-mcp"
        }
      }
    },
    handler: async (args) => {
    const owner = String(args.owner ?? "");
    const repo = String(args.repo ?? "");
    if (!owner || !repo) throw new Error("github.issues requiere owner y repo");
    const state = String(args.state ?? "open");
    const res = await callGitHubApi(`/repos/${owner}/${repo}/issues?state=${encodeURIComponent(state)}`);
    if (res.ok) markTainted("github.issues", `${owner}/${repo}`);
    return { ok: res.ok, result: res.data, error: res.error };
    },
  },
  {
    name: "github.api",
    family: "github",
    glossary: {
      "description": "Ejecuta cualquier llamada REST v3 o GraphQL oficial de GitHub con el token activo.",
      "parameters": {
        "endpoint": "string (ej. '/user', '/repos/DannyBaanks/WINS')",
        "method": "enum: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' (por defecto 'GET')",
        "params": "record (parámetros querystring opcionales)",
        "body": "record (cuerpo JSON para POST/PATCH)"
      },
      "example": {
        "action": "github.api",
        "arguments": {
          "endpoint": "/repos/DannyBaanks/WINS"
        }
      }
    },
    handler: async (args) => {
    const res = await GITHUB_MCP_TOOLS.github_api.handler({
      endpoint: String(args.endpoint ?? "/user"),
      method: args.method as any,
      params: args.params,
      body: args.body,
    });
    return { ok: res.ok, result: res.data ?? res, error: res.error };
    },
  },
  {
    name: "github.dispatch",
    family: "github",
    glossary: {
      "description": "Dispara un flujo de trabajo (workflow_dispatch) de GitHub Actions.",
      "parameters": {
        "owner": "string (dueño)",
        "repo": "string (repositorio)",
        "workflow_id": "string (ej. ci.yml)",
        "ref": "string (rama o tag, por defecto 'main')",
        "inputs": "record (parámetros de entrada del workflow)"
      },
      "example": {
        "action": "github.dispatch",
        "arguments": {
          "owner": "DannyBaanks",
          "repo": "chatgpt-http-mcp",
          "workflow_id": "ci.yml",
          "ref": "main"
        }
      }
    },
    handler: async (args) => {
    const res = await GITHUB_MCP_TOOLS.github_dispatch_workflow.handler({
      owner: String(args.owner ?? ""),
      repo: String(args.repo ?? ""),
      workflow_id: String(args.workflow_id ?? "ci.yml"),
      ref: args.ref ? String(args.ref) : "main",
      inputs: args.inputs,
    });
    return { ok: res.ok, result: res, error: res.error };
    },
  },
  {
    name: "github.exec",
    family: "github",
    glossary: {
      "description": "Ejecuta comandos CLI nativos de GitHub (gh).",
      "parameters": {
        "args": "array de strings con los argumentos para gh (ej. ['pr', 'list'])"
      },
      "example": {
        "action": "github.exec",
        "arguments": {
          "args": [
            "pr",
            "list",
            "--state",
            "open"
          ]
        }
      }
    },
    handler: async (args) => {
    const res = await GITHUB_MCP_TOOLS.github_exec.handler({
      args: Array.isArray(args.args) ? args.args.map(String) : [],
    });
    return { ok: res.ok, result: res };
    },
  },
  {
    name: "monitor.status",
    family: "monitor",
    describeAliases: ["status"],
    glossary: {
      "description": "Consulta el estado del demonio del monitor, leases activos y tareas recientes.",
      "parameters": {},
      "example": {
        "action": "monitor.status"
      }
    },
    handler: async (args) => {
    const { db, monitor } = openBridgeMonitorStack();
    try {
      const tasks = monitor.listTasks(10);
      const leases = db.query("SELECT * FROM leases WHERE revoked_at IS NULL").all();
      return {
        ok: true,
        result: {
          monitor_url: process.env.ISYMCP_MONITOR_URL || "http://127.0.0.1:8799",
          active_leases_count: leases.length,
          recent_tasks_count: tasks.length,
          recent_tasks: tasks.map((t) => ({
            task_id: t.task_id,
            state: t.state,
            kind: t.kind,
            description: t.description.slice(0, 100),
          })),
        },
      };
    } finally {
      db.close();
    }
    },
  },
  {
    name: "monitor.tasks",
    family: "monitor",
    describeAliases: ["tasks"],
    glossary: {
      "description": "Lista las tareas registradas en la cola del monitor con sus estados y recibos.",
      "parameters": {
        "limit": "number (opcional, por defecto 20)"
      },
      "example": {
        "action": "monitor.tasks",
        "arguments": {
          "limit": 10
        }
      }
    },
    handler: async (args) => {
    const { db, monitor } = openBridgeMonitorStack();
    try {
      const limit = Number(args.limit ?? 20);
      const tasks = monitor.listTasks(limit);
      return { ok: true, result: tasks };
    } finally {
      db.close();
    }
    },
  },
  {
    name: "monitor.submit",
    family: "monitor",
    describeAliases: ["submit"],
    glossary: {
      "description": "Encola una tarea estructurada para ejecución o supervisión.",
      "parameters": {
        "operation_id": "string",
        "console_id": "string (opcional: dirige la tarea SOLO a esa consola; agy/claude la reciben con wait-next --console, las demás TUIs la reciben pegada en su terminal)",
        "kind": "string (ej. 'diagnostics', 'review_and_test')",
        "description": "string",
        "requested_actions": "array de strings (ej. ['status:read', 'tests:run', 'report:write'])"
      },
      "example": {
        "action": "monitor.submit",
        "arguments": {
          "operation_id": "op-check-001",
          "kind": "diagnostics",
          "description": "Verificar integridad del monitor",
          "requested_actions": [
            "status:read"
          ]
        }
      }
    },
    handler: async (args) => {
    const taskId = String(args.task_id ?? `task-mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
    const operationId = String(args.operation_id ?? `op-${Date.now().toString(36)}`);
    const kind = String(args.kind ?? "generic");
    const description = String(args.description ?? "");
    if (!description) {
      return { ok: false, result: null, error: "monitor.submit requiere 'description'" };
    }
    const requestedActions = Array.isArray(args.requested_actions) ? args.requested_actions.map(String) : ["status:read"];
    const { openBridgeMonitorStack } = await import("../remote-monitor");
    const { db, monitor } = openBridgeMonitorStack();
    try {
      const now = Date.now();
      insertTask(db, {
        task_id: taskId,
        operation_id: operationId,
        idempotency_key: String(args.idempotency_key ?? `idemp-${taskId}`),
        goal_id: String(args.goal_id ?? "GOAL-002"),
        conversation_ref: args.console_id ? `console:${String(args.console_id)}` : String(args.conversation_ref ?? "chatgpt-mcp"),
        lease_id: "lease-mcp-submit",
        workspace_id: String(args.workspace_id ?? "default"),
        kind,
        description: description.slice(0, 500),
        requested_actions: requestedActions,
        target_relpath: args.target_relpath ? String(args.target_relpath) : null,
        state: "READY",
        reason: "submitted_via_gateway",
        created_at: now,
      });
      const task = monitor.inspectTask(taskId);
      // Consolas sin listener propio (opencode, openisy, codex...): la tarea se pega en su terminal.
      let delivery: { delivered: boolean; reason: string } | undefined;
      if (args.console_id) {
        try {
          const { getConsole } = await import("../console-registry");
          const { deliverTaskToConsole } = await import("../console-delivery");
          const rec = getConsole(db, String(args.console_id));
          const gate = rec ? checkGate("agent_spawn", "monitor.submit.delivery", { console_id: String(args.console_id), agent: rec.agent, task_id: taskId }) : null;
          delivery = gate && !gate.ok
            ? { delivered: false, reason: "agent_spawn_disabled" }
            : rec
              ? deliverTaskToConsole(rec, { task_id: taskId, kind, description }, isymcpCliEntry())
              : { delivered: false, reason: "console_not_found" };
        } catch (e) {
          delivery = { delivered: false, reason: `delivery_error: ${(e as Error).message}` };
        }
      }
      return { ok: true, result: delivery ? { ...task, delivery } : task };
    } finally {
      db.close();
    }
    },
  },
  {
    name: "monitor.respond",
    family: "monitor",
    describeAliases: ["respond"],
    glossary: {
      "description": "Envía un reporte de avance o ACK a una tarea con recibo firmado.",
      "parameters": {
        "task_id": "string (ID de la tarea a responder)",
        "summary": "string (texto del reporte o veredicto)"
      },
      "example": {
        "action": "monitor.respond",
        "arguments": {
          "task_id": "task-tui-12345",
          "summary": "Tarea completada exitosamente."
        }
      }
    },
    handler: async (args) => {
    const taskId = String(args.task_id ?? "");
    const summaryText = String(args.summary ?? "Confirmado por ISyMCP.");
    if (!taskId) throw new Error("monitor.respond requiere task_id");
    const { db, worker, monitor } = openBridgeMonitorStack();
    try {
      const task = monitor.inspectTask(taskId);
      if (!task) throw new Error(`Tarea no encontrada: ${taskId}`);
      const resultObj = respondTask(db, taskId, summaryText);
      return {
        ok: true,
        result: {
          task_id: taskId,
          state: "SUCCEEDED",
          result: resultObj,
        },
      };
    } finally {
      db.close();
    }
    },
  },
  {
    name: "media.list",
    family: "media",
    glossary: {
      "description": "Lista los activos multimedia registrados en el inventario local.",
      "parameters": {}
    },
  },
  {
    name: "media.info",
    family: "media",
    glossary: {
      "description": "Obtiene metadatos técnicos, codecs y streams de un activo registrado.",
      "parameters": {
        "asset_id": "string"
      }
    },
  },
  {
    name: "media.lookup",
    family: "media",
    glossary: {
      "description": "Comprueba si una URL de YouTube o video ya está preparada localmente.",
      "parameters": {
        "url": "string"
      }
    },
  },
  {
    name: "comfyui.status",
    family: "comfyui",
    glossary: {
      "description": "Estado de salud del servicio ComfyUI en loopback.",
      "parameters": {}
    },
  },
  {
    name: "comfyui.workflows",
    family: "comfyui",
    glossary: {
      "description": "Catálogo de workflows disponibles en el entorno local.",
      "parameters": {}
    },
  },
  {
    name: "comfyui.generate",
    family: "comfyui",
    glossary: {
      "description": "Encola la generación de una imagen en un workflow específico.",
      "parameters": {
        "workflow_id": "string",
        "inputs": "record"
      }
    },
  },
  {
    name: "protocol.read",
    family: "protocol",
    aliases: ["protocol", "agents", "agent.md", "isymcp_agents.md"],
    glossary: {
      "description": "Retorna el documento Markdown con las instrucciones de inicialización y comandos de persistencia (/task) para agentes coordinados por ChatGPT.",
      "parameters": {},
      "example": {
        "action": "protocol.read"
      }
    },
    handler: async (args) => {
    return {
      ok: true,
      result: {
        protocol_document: "isymcp://protocol/agents.md",
        markdown: ISYMCP_AGENT_PROTOCOL_MD,
      },
    };
    },
  },
  {
    name: "shell.exec",
    family: "shell",
    aliases: ["shell", "exec", "bash", "cmd"],
    glossary: {
      "description": "Ejecuta un comando arbitrario en bash con soporte para cwd persistente, navegación con 'cd <ruta>', variables de entorno y piping.",
      "parameters": {
        "command": "string (obligatorio: comando bash a ejecutar)",
        "cwd": "string (opcional: directorio de trabajo inicial)",
        "timeout_ms": "number (opcional: tiempo límite en ms, por defecto 30000)"
      },
      "example": {
        "action": "shell.exec",
        "arguments": {
          "command": "git status"
        }
      }
    },
    handler: async (args) => {
    const res = await executeShellCommand({
      command: String(args.command ?? args.cmd ?? ""),
      cwd: args.cwd ? String(args.cwd) : undefined,
      timeoutMs: args.timeout_ms ? Number(args.timeout_ms) : undefined,
    });
    return {
      ok: res.ok,
      result: res,
      error: res.ok ? undefined : res.stderr || `Comando falló con código ${res.exit_code}`,
    };
    },
  },
  {
    name: "shell.start",
    family: "shell",
    glossary: {
      description: "Inicia un comando en segundo plano en el host; sobrevive a la llamada MCP y no tiene límite de duración. Requiere admin.",
      parameters: { command: "Comando bash", cwd: "Directorio de trabajo opcional" },
      example: { action: "shell.start", arguments: { command: "sleep 10; echo listo" } },
    },
    handler: async (args) => {
      if (!adminEnabled()) return { ok: false, result: null, error: "DENIED: shell.start requiere isymcp admin on" };
      const gate = checkGate("host_shell", "shell.start", { command: String(args.command ?? ""), cwd: args.cwd });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };
      const { startAdminJob } = await import("../admin/jobs");
      const { getActiveCwd } = await import("../shell/executor");
      return { ok: true, result: await startAdminJob(String(args.command ?? ""), args.cwd ? String(args.cwd) : getActiveCwd()) };
    },
  },
  {
    name: "shell.read",
    family: "shell",
    glossary: {
      description: "Lee el estado y hasta 64 KiB por stream de un trabajo de shell.start; devuelve offsets para continuar.",
      parameters: { id: "ID del trabajo", stdout_offset: "Offset en bytes opcional", stderr_offset: "Offset en bytes opcional" },
      example: { action: "shell.read", arguments: { id: "aj_0123456789abcdef01234567" } },
    },
    handler: async (args) => {
      if (!adminEnabled()) return { ok: false, result: null, error: "DENIED: shell.read requiere isymcp admin on" };
      const { readAdminJob } = await import("../admin/jobs");
      return { ok: true, result: readAdminJob(String(args.id ?? ""), Number(args.stdout_offset ?? 0), Number(args.stderr_offset ?? 0)) };
    },
  },
  {
    name: "shell.stop",
    family: "shell",
    glossary: {
      description: "Envía SIGTERM al grupo de procesos de un trabajo de shell.start después de verificar su identidad.",
      parameters: { id: "ID del trabajo" },
      example: { action: "shell.stop", arguments: { id: "aj_0123456789abcdef01234567" } },
    },
    handler: async (args) => {
      if (!adminEnabled()) return { ok: false, result: null, error: "DENIED: shell.stop requiere isymcp admin on" };
      const gate = checkGate("host_shell", "shell.stop", { job_id: String(args.id ?? "") });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };
      const { stopAdminJob } = await import("../admin/jobs");
      stopAdminJob(String(args.id ?? ""));
      return { ok: true, result: { stopped: true } };
    },
  },
  {
    name: "fuzz.run",
    family: "fuzz",
    aliases: ["fuzz"],
    glossary: {
      "description": "Ejecuta pruebas sintácticas y semánticas intensivas contra el instalador TUI y el despachador de herramientas.",
      "parameters": {
        "iterations": "number (opcional: iteraciones por suite, por defecto 50)"
      },
      "example": {
        "action": "fuzz.run",
        "arguments": {
          "iterations": 25
        }
      }
    },
    handler: async (args) => {
    const { runFullFuzzSuite } = await import("../fuzzer");
    const iterations = typeof args.iterations === "number" && args.iterations > 0 ? args.iterations : 50;
    const report = await runFullFuzzSuite(iterations);
    return {
      ok: report.ok,
      result: report,
    };
    },
  },
  {
    name: "openisy.sessions",
    family: "openisy",
    aliases: ["openisy.status", "openisy.list", "openisy"],
    glossary: {
      "description": "Inspecciona el daemon HTTP v2 activo de OpenISy (u OpenCode): sesiones corriendo en vivo en la TUI, historial de sesiones, catálogo de agentes ('build', 'plan', 'general', 'explore', 'Step-5-preview') y providers configurados ('freellmapi', 'xkiro', 'nvidia', 'isyco-web').",
      "parameters": {
        "target": "enum opcional: 'openisy' (por defecto) | 'opencode'",
        "limit": "number (opcional: máximo de sesiones a listar, por defecto 10)",
        "directory": "string (opcional: filtrar sesiones por ruta de proyecto)",
        "parent_id": "string (opcional: filtrar sub-agentes hijos de una sesión o 'null' para raíz)"
      },
      "example": {
        "action": "openisy.sessions",
        "arguments": {
          "limit": 5
        }
      }
    },
    handler: async (args) => {
      const { listOpenIsyOverview } = await import("../openisy-tunnel");
      const res = await listOpenIsyOverview(args);
      return { ok: true, result: res };
    },
  },
  {
    name: "openisy.messages",
    family: "openisy",
    aliases: ["openisy.read", "openisy.history"],
    glossary: {
      "description": "Lee los mensajes recientes, razonamiento, llamadas a herramientas, permisos pendientes y formularios de una sesión de OpenISy (si se omite session_id, usa automáticamente la sesión activa en la TUI).",
      "parameters": {
        "session_id": "string (opcional: ID 'ses_...' o 'active'/'latest' por defecto)",
        "limit": "number (opcional: cantidad de mensajes recientes, por defecto 10)",
        "type": "enum opcional: 'user' | 'assistant' | 'synthetic' | 'system' | 'shell'",
        "target": "enum opcional: 'openisy' (por defecto) | 'opencode'"
      },
      "example": {
        "action": "openisy.messages",
        "arguments": {
          "session_id": "active",
          "limit": 6
        }
      }
    },
    handler: async (args) => {
      const { readOpenIsySession } = await import("../openisy-tunnel");
      const res = await readOpenIsySession(args);
      return { ok: true, result: res };
    },
  },
  {
    name: "openisy.send",
    family: "openisy",
    aliases: ["openisy.prompt", "openisy.inject"],
    glossary: {
      "description": "Envía un mensaje a una sesión TUI de OpenISy como si fueras Danny (as='user', soportando delivery='steer' para redirigir en vivo o 'queue' para encolar, y menciones a sub-agentes), como si fueras el propio agente/arnés de la TUI (as='synthetic'), o ejecuta un comando interno (as='command').",
      "parameters": {
        "session_id": "string (opcional: 'ses_...' o 'active'/'latest' por defecto para apuntar a la TUI abierta)",
        "text": "string (obligatorio: contenido del mensaje o instrucción)",
        "as": "enum opcional: 'user' (por defecto) | 'synthetic' | 'command'",
        "delivery": "enum opcional: 'steer' (interrumpe/redirige en caliente) | 'queue' (encola en el buzón)",
        "agents": "array opcional de nombres de sub-agentes a adjuntar al prompt (ej. ['explore', 'general'])",
        "resume": "boolean opcional (para synthetic/prompt: si debe reanudar ejecución inmediatamente)",
        "command_name": "string (obligatorio solo cuando as='command', ej. 'compact')",
        "wait": "boolean (opcional, por defecto false: si es true, espera a que termine el turno y devuelve la respuesta del asistente)",
        "timeout_ms": "number (opcional: timeout de espera cuando wait=true, por defecto 180000)"
      },
      "example": {
        "action": "openisy.send",
        "arguments": {
          "session_id": "active",
          "as": "user",
          "delivery": "steer",
          "text": "Lanza un sub-agente explore para verificar todos los usos de parseModelRef",
          "agents": ["explore"]
        }
      }
    },
    handler: async (args) => {
      const gate = checkGate("agent_spawn", "openisy.send", {
        session_id: String(args.session_id ?? "active"),
        as: String(args.as ?? "user"),
        text: String(args.text ?? args.prompt ?? ""),
      });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };
      const { sendToOpenIsySession } = await import("../openisy-tunnel");
      const res = await sendToOpenIsySession(args);
      return { ok: true, result: res };
    },
  },
  {
    name: "openisy.control",
    family: "openisy",
    aliases: ["openisy.steer"],
    glossary: {
      "description": "Toma control de una sesión TUI de OpenISy en vivo: cambia el agente activo ('build', 'plan', 'general', 'explore'), cambia el modelo/provider en caliente, interrumpe el turno actual, aprueba/rechaza permisos bloqueados o inyecta variables de entorno / API keys en la sesión.",
      "parameters": {
        "session_id": "string (opcional: 'ses_...' o 'active'/'latest' por defecto)",
        "agent": "string (opcional: nuevo agente para la sesión, ej. 'build', 'plan', 'general', 'explore')",
        "model": "string o objeto (opcional: ej. 'xkiro/x-ai/grok-4.5', 'freellmapi/claude-sonnet-4-5' o { providerID, id, variant })",
        "provider": "string (opcional: providerID si 'model' solo lleva el id del modelo)",
        "interrupt": "boolean (opcional: true para interrumpir el turno en curso)",
        "approve_permissions": "enum opcional: 'once' | 'always' | 'reject' (responde permisos pendientes en la TUI)",
        "permission_id": "string (opcional: ID específico del permiso; si se omite, aplica a todos los pendientes de la sesión)",
        "env": "record opcional (variables de entorno o API keys a inyectar en el proceso de la sesión)"
      },
      "example": {
        "action": "openisy.control",
        "arguments": {
          "session_id": "active",
          "approve_permissions": "once",
          "model": "xkiro/anthropic/claude-sonnet-4.6"
        }
      }
    },
    handler: async (args) => {
      const gate = checkGate("agent_spawn", "openisy.control", {
        session_id: String(args.session_id ?? "active"),
        agent: args.agent ? String(args.agent) : undefined,
        model: args.model ? String(args.model) : undefined,
      });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };
      const { controlOpenIsySession } = await import("../openisy-tunnel");
      const res = await controlOpenIsySession(args);
      return { ok: true, result: res };
    },
  },
  {
    name: "openisy.subagent",
    family: "openisy",
    aliases: ["subagent.run", "subagent.spawn", "openisy.spawn"],
    glossary: {
      "description": "Despacha un sub-agente desde AGY o cualquier otra TUI a través de OpenISy (con todas las tools locales: bash, ziggrep, edición, o solo lectura con agent='explore') o directamente contra un endpoint externo compatible con OpenAI. Permite elegir cualquier provider configurado ('freellmapi', 'xkiro', 'nvidia', 'isyco-web'), pasar API keys propias y colgar el sub-agente como hijo de la TUI principal.",
      "parameters": {
        "prompt": "string (obligatorio: tarea detallada para el sub-agente)",
        "agent": "string (opcional, por defecto 'general'; usa 'explore' para investigación rápida de solo lectura o 'plan' para arquitectura)",
        "model": "string (opcional: ej. 'xkiro/x-ai/grok-4.5', 'freellmapi/claude-sonnet-4-5', 'nvidia/mistralai/mistral-large-4-1t-a52b', 'isyco-web/chatgpt-web/gpt-5.6-sol')",
        "provider": "string (opcional: 'xkiro' | 'freellmapi' | 'nvidia' | 'isyco-web' si no va prefijado en model)",
        "variant": "string (opcional: ej. 'thinking' o 'default')",
        "parent_session_id": "string (opcional: 'ses_...' o 'active' para que el sub-agente aparezca como hijo dentro de tu TUI de OpenISy)",
        "attach_to_active": "boolean (opcional: si es true, cuelga automáticamente el sub-agente de la sesión activa en la TUI de OpenISy)",
        "cwd": "string (opcional: directorio de trabajo para el sub-agente)",
        "title": "string (opcional: título visible de la sesión del sub-agente)",
        "auto_approve": "boolean (opcional, por defecto true: pre-aprueba permisos en la sesión hija para que no se bloquee)",
        "wait": "boolean (opcional, por defecto true: espera a que el sub-agente termine y devuelve su respuesta completa; false lo deja corriendo en background)",
        "timeout_ms": "number (opcional: tiempo máximo de espera en ms cuando wait=true, por defecto 300000)",
        "api_key": "string (opcional: API key efímera para inyectar en la sesión o usar con direct_api=true)",
        "api_key_env": "string (opcional, por defecto 'OPENAI_API_KEY': nombre de la variable de entorno para api_key)",
        "env": "record opcional (variables de entorno adicionales para la sesión del sub-agente)",
        "direct_api": "boolean (opcional: si es true, llama directo por HTTP a base_url/chat/completions con api_key sin pasar por sesión de OpenISy)",
        "base_url": "string (opcional: URL base del provider externo cuando direct_api=true)"
      },
      "example": {
        "action": "openisy.subagent",
        "arguments": {
          "prompt": "Analiza la estructura de hub/src en chatgpt-http-mcp-hub y resume sus módulos en 5 puntos",
          "agent": "explore",
          "model": "xkiro/google/gemini-3.6-flash",
          "attach_to_active": true,
          "wait": true
        }
      }
    },
    handler: async (args) => {
      const gate = checkGate("agent_spawn", "openisy.subagent", {
        agent: String(args.agent ?? "general"),
        model: args.model ? String(args.model) : undefined,
        prompt: String(args.prompt ?? args.text ?? ""),
      });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };
      const { runOpenIsySubagent } = await import("../openisy-tunnel");
      const res = await runOpenIsySubagent(args);
      return { ok: true, result: res };
    },
  },
  {
    name: "openswift.screenshot",
    family: "openswift",
    aliases: ["openswift.render", "openswift.preview", "iphone.simulator.screenshot", "simulator.screenshot"],
    describeAliases: ["openswift"],
    glossary: {
      "description": "Toma una captura de pantalla PNG del simulador de iPhone/iPad de OpenSwift a partir de un archivo .swift o código SwiftUI en línea, devolviendo la imagen visual en MCP + ruta del PNG en disco + árbol de vistas + diagnósticos.",
      "parameters": {
        "file": "string (opcional: ruta al archivo .swift, ej. 'examples/dashboard.swift'; alternativa a 'source')",
        "source": "string (opcional: código SwiftUI en línea si no se especifica 'file')",
        "device": "string (opcional, por defecto 'iphone-16-pro'): iphone-11..iphone-16-pro-max, ipad-10..ipad-pro-13, lista separada por comas o 'phones' | 'ipads' | 'all'",
        "appearance": "enum opcional: 'dark' | 'light' | 'both' (por defecto 'dark'; 'both' genera hoja comparativa oscuro + claro lado a lado)",
        "orientation": "enum opcional: 'portrait' | 'landscape' (por defecto 'portrait')",
        "frame": "enum opcional: 'black' | 'natural' | 'white' | 'blue' | 'none' (por defecto 'black')",
        "scale": "number (opcional: densidad Retina 1..3, por defecto 2)",
        "output": "string (opcional: ruta donde guardar el PNG generado)"
      },
      "example": {
        "action": "openswift.screenshot",
        "arguments": {
          "file": "examples/dashboard.swift",
          "device": "iphone-16-pro",
          "appearance": "both"
        }
      }
    },
    handler: async (args) => {
      const { captureOpenSwiftScreenshot } = await import("../openswift/service");
      const res = await captureOpenSwiftScreenshot({
        file: args.file ?? args.path,
        source: args.source ?? args.code,
        cwd: args.cwd,
        device: args.device,
        appearance: args.appearance,
        orientation: args.orientation,
        frame: args.frame,
        scale: args.scale,
        output: args.output,
        include_image: args.include_image !== false,
      });
      return { ok: res.ok, result: res.ok ? res : null, error: res.error };
    },
  },
  {
    name: "openswift.devices",
    family: "openswift",
    aliases: ["openswift.models"],
    glossary: {
      "description": "Lista todos los modelos de iPhone e iPad disponibles en el simulador de OpenSwift con sus dimensiones lógicas, tipo de notch/Dynamic Island, apariencias y carcasas.",
      "parameters": {},
      "example": {
        "action": "openswift.devices"
      }
    },
    handler: async () => {
      const { listOpenSwiftDevices } = await import("../openswift/service");
      const res = await listOpenSwiftDevices();
      return { ok: res.ok, result: res.ok ? res : null, error: res.error };
    },
  },
  {
    name: "handoff.load",
    family: "handoff",
    aliases: ["handoff.read", "agy.handoff", "handoff"],
    describeAliases: ["handoff"],
    glossary: {
      "description": "Carga en un solo paso el handoff compactado por NVIDIA Nemotron desde el Baúl junto con git status y coincidencias en vivo vía ziggrep sobre los símbolos clave.",
      "parameters": {
        "target": "string (opcional: prefijo de conversation_id o título; si se omite carga el más reciente del workspace)",
        "workspace": "string (opcional: ruta del repo/workspace donde correr ziggrep y git status)",
        "query": "string (opcional: términos adicionales separados por espacio/coma para ziggrep)",
        "max_matches": "number (opcional, por defecto 45): máximo de líneas ziggrep"
      },
      "example": {
        "action": "handoff.load",
        "arguments": {
          "target": "ab6bd0b4",
          "workspace": "/path/to/workspace"
        }
      }
    },
    handler: async (args) => {
      const { loadAgyHandoffContext } = await import("../handoff/service");
      const res = await loadAgyHandoffContext({
        target: args.target ? String(args.target) : undefined,
        workspace: args.workspace ? String(args.workspace) : undefined,
        query: args.query ? String(args.query) : undefined,
        max_matches: typeof args.max_matches === "number" ? args.max_matches : undefined,
        compacted_dir: args.compacted_dir ? String(args.compacted_dir) : undefined,
      });
      return { ok: res.ok, result: res.ok ? res : null, error: res.error };
    },
  },
  {
    name: "handoff.list",
    family: "handoff",
    aliases: ["handoff.vault"],
    glossary: {
      "description": "Lista los handoffs compactados disponibles en el Baúl de agy-dash (`compacted/`).",
      "parameters": {},
      "example": { "action": "handoff.list" }
    },
    handler: async (args) => {
      const { listCompactedVault } = await import("../handoff/service");
      const entries = listCompactedVault(args.compacted_dir ? String(args.compacted_dir) : undefined);
      return { ok: true, result: { count: entries.length, entries } };
    },
  },
  {
    name: "handoff.compact",
    family: "handoff",
    aliases: ["compactnvidia"],
    glossary: {
      "description": "Dispara la compactación NVIDIA NIM (Nemotron) de la sesión AGY en 2º plano mediante `agy-dash compact`.",
      "parameters": {
        "target": "string (opcional, por defecto 'self'): conversation_id o 'self'",
        "open": "boolean (opcional, por defecto true): abre nueva pestaña al terminar",
        "background": "boolean (opcional, por defecto true): corre en segundo plano"
      },
      "example": {
        "action": "handoff.compact",
        "arguments": { "target": "self", "open": true, "background": true }
      }
    },
    handler: async (args) => {
      const { triggerNvapiCompaction } = await import("../handoff/service");
      const res = await triggerNvapiCompaction({
        target: args.target ? String(args.target) : "self",
        open: args.open !== false,
        background: args.background !== false,
      });
      return { ok: res.ok, result: res.ok ? res : null, error: res.error };
    },
  },
  {
    name: "handoff.self_compact",
    family: "handoff",
    aliases: ["agy.self_compact", "self_compact"],
    glossary: {
      "description": "Dispara la auto-compactación de la propia conversación del agente con NVIDIA Nemotron 550B y continúa in-place en la misma pestaña de la TUI.",
      "parameters": {
        "conv_id": "string (opcional, por defecto 'self'): UUID o prefijo de la conversación actual",
        "cwd": "string (opcional): workspace de la sesión",
        "resume_prompt": "string (opcional): siguiente paso inmediato con el que debe continuar tras compactar",
        "model": "string (opcional): modelo NVIDIA NIM (default nvidia/nemotron-3-ultra-550b-a55b)",
        "in_place": "boolean (opcional, por defecto true): reemplaza la misma pestaña en agy-dash"
      },
      "example": {
        "action": "handoff.self_compact",
        "arguments": {
          "conv_id": "ab6bd0b4",
          "cwd": "/path/to/workspace",
          "resume_prompt": "Seguir con la suite de pruebas"
        }
      }
    },
    handler: async (args) => {
      const { triggerSelfCompact } = await import("../handoff/service");
      const res = await triggerSelfCompact({
        conv_id: args.conv_id ? String(args.conv_id) : (args.target ? String(args.target) : "self"),
        cwd: args.cwd ? String(args.cwd) : undefined,
        resume_prompt: args.resume_prompt ? String(args.resume_prompt) : undefined,
        model: args.model ? String(args.model) : undefined,
        in_place: args.in_place !== false,
        dryRun: args.dryRun === true || args.dry_run === true,
      });
      return { ok: res.ok, result: res.ok ? res : null, error: res.error };
    },
  },
  // ── Hive headless (cero Electron) ───────────────────────────────────────────
  {
    name: "hive.status",
    family: "hive",
    glossary: {
      "description": "Estado del Hive headless local: ruta, agentes registrados, tareas abiertas y salud del router.",
      "parameters": { "hive_root": "string (opcional)" },
      "example": { "action": "hive.status" }
    },
    handler: async (args) => {
      const { HiveManager, defaultHiveRoot } = await import("../hive/manager");
      const hive = new HiveManager({ hiveRoot: args.hive_root ? String(args.hive_root) : defaultHiveRoot() });
      const reg = hive.registry();
      const tasks = hive.tasks().tasks;
      return {
        ok: true,
        result: {
          hive_root: hive.root(),
          sock_path: hive.sockPath(),
          god_id: reg.godId,
          agents_total: Object.keys(reg.agents).length,
          tasks_total: tasks.length,
          tasks_open: tasks.filter((t) => t.status !== "done").length,
          router: hive.routerHealth(),
        },
      };
    },
  },
  {
    name: "hive.agents",
    family: "hive",
    glossary: {
      "description": "Lista los agentes registrados en el Hive headless (`registry.json`).",
      "parameters": { "hive_root": "string (opcional)" },
      "example": { "action": "hive.agents" }
    },
    handler: async (args) => {
      const { HiveManager, defaultHiveRoot } = await import("../hive/manager");
      const hive = new HiveManager({ hiveRoot: args.hive_root ? String(args.hive_root) : defaultHiveRoot() });
      const reg = hive.registry();
      markTainted("hive.agents", hive.root());
      return { ok: true, result: reg };
    },
  },
  {
    name: "hive.tasks",
    family: "hive",
    glossary: {
      "description": "Lee el ledger de tareas del Hive (`tasks.json`).",
      "parameters": { "hive_root": "string (opcional)" },
      "example": { "action": "hive.tasks" }
    },
    handler: async (args) => {
      const { HiveManager, defaultHiveRoot } = await import("../hive/manager");
      const hive = new HiveManager({ hiveRoot: args.hive_root ? String(args.hive_root) : defaultHiveRoot() });
      const tasks = hive.tasks();
      markTainted("hive.tasks", hive.root());
      return { ok: true, result: tasks };
    },
  },
  {
    name: "hive.board",
    family: "hive",
    glossary: {
      "description": "Lee el pizarrón compartido del Hive (`board.md`).",
      "parameters": { "hive_root": "string (opcional)" },
      "example": { "action": "hive.board" }
    },
    handler: async (args) => {
      const { HiveManager, defaultHiveRoot } = await import("../hive/manager");
      const hive = new HiveManager({ hiveRoot: args.hive_root ? String(args.hive_root) : defaultHiveRoot() });
      const board = hive.board();
      markTainted("hive.board", hive.root());
      return { ok: true, result: { board } };
    },
  },
  {
    name: "hive.send",
    family: "hive",
    glossary: {
      "description": "Envía un mensaje FIPA-lite dentro del Hive headless local.",
      "parameters": {
        "to": "string (obligatorio: agentId | 'god' | 'broadcast')",
        "subject": "string (obligatorio)",
        "body": "string (opcional)",
        "from": "string (opcional, default 'gateway')",
        "act": "string (opcional: request|inform|propose|query|agree|refuse|done)",
        "hive_root": "string (opcional)"
      },
      "example": { "action": "hive.send", "arguments": { "to": "god", "subject": "Estado", "body": "Listo" } }
    },
    handler: async (args) => {
      const to = String(args.to ?? "").trim();
      const subject = String(args.subject ?? "").trim();
      if (!to || !subject) return { ok: false, result: null, error: "hive.send requiere `to` y `subject`" };
      const gate = checkGate("agent_spawn", "hive.send", { to, subject });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };
      const { HiveManager, defaultHiveRoot } = await import("../hive/manager");
      const hive = new HiveManager({ hiveRoot: args.hive_root ? String(args.hive_root) : defaultHiveRoot() });
      const msg = hive.send(
        { to, subject, body: String(args.body ?? ""), act: (args.act ? String(args.act) : "request") as any },
        args.from ? String(args.from) : "gateway",
      );
      return { ok: true, result: msg };
    },
  },
  // ── Link E2E (`munder-link@1`) ──────────────────────────────────────────────
  {
    name: "link.peers",
    family: "link",
    glossary: {
      "description": "Lista la identidad local y los peers emparejados con su autoridad (`office` / `compute`).",
      "parameters": {},
      "example": { "action": "link.peers" }
    },
    handler: async () => {
      const { defaultLinkDir, loadIdentity, loadPeers } = await import("../link/store");
      const { prettyFingerprint } = await import("../link/crypto");
      const { peerAuthority } = await import("../link/authority");
      const dir = defaultLinkDir();
      const id = loadIdentity(dir);
      const peers = Object.values(loadPeers(dir)).map((p) => ({
        office_id: p.office_id,
        name: p.name,
        fingerprint: prettyFingerprint(p.office_id),
        addresses: p.addresses,
        authority: peerAuthority(p),
      }));
      return { ok: true, result: { self: { office_id: id.office_id, name: id.name }, peers } };
    },
  },
  {
    name: "link.status",
    family: "link",
    glossary: {
      "description": "Consulta estado y capacidad de un peer emparejado sobre el canal sellado.",
      "parameters": { "peer": "string (obligatorio: nombre o id, ej. 'xeon')" },
      "example": { "action": "link.status", "arguments": { "peer": "xeon" } }
    },
    handler: async (args) => {
      const { call } = await import("../link/client");
      const peer = String(args.peer ?? args.office ?? "").trim();
      if (!peer) return { ok: false, result: null, error: "link.status requiere `peer`" };
      try {
        const res = await call(peer, "status", {});
        markTainted("link.status", peer);
        return { ok: true, result: res };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      }
    },
  },
  {
    name: "link.submit",
    family: "link",
    glossary: {
      "description": "Delega una tarea Hive a un peer emparejado.",
      "parameters": {
        "peer": "string (obligatorio)",
        "compose": "string (obligatorio)",
        "title": "string (opcional)",
        "priority": "number (opcional 1..10)"
      },
      "example": { "action": "link.submit", "arguments": { "peer": "xeon", "compose": "Audita logs" } }
    },
    handler: async (args) => {
      const peer = String(args.peer ?? args.office ?? "").trim();
      const compose = String(args.compose ?? "").trim();
      if (!peer || !compose) return { ok: false, result: null, error: "link.submit requiere `peer` y `compose`" };
      const gate = checkGate("agent_spawn", "link.submit", {
        peer,
        title: args.title ? String(args.title) : "",
      });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };
      const { delegate } = await import("../link/client");
      try {
        const res = await delegate(peer, compose, {
          title: args.title ? String(args.title) : undefined,
          priority: args.priority !== undefined ? Number(args.priority) : undefined,
        });
        return { ok: true, result: res };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      }
    },
  },
  // ── Compute remoto async (CPU / WSL2 / GPU) ─────────────────────────────────
  {
    name: "compute.telemetry",
    family: "compute",
    glossary: {
      "description": "Consulta telemetría CPU, RAM, GPU (RTX 4060 vía nvidia-smi) y slots libres/ocupados de un peer.",
      "parameters": { "peer": "string (obligatorio)" },
      "example": { "action": "compute.telemetry", "arguments": { "peer": "xeon" } }
    },
    handler: async (args) => {
      const { call } = await import("../link/client");
      const peer = String(args.peer ?? "").trim();
      if (!peer) return { ok: false, result: null, error: "compute.telemetry requiere `peer`" };
      try {
        const res = await call(peer, "host_telemetry", {});
        return { ok: true, result: res };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      }
    },
  },
  {
    name: "compute.submit",
    family: "compute",
    glossary: {
      "description": "Despacha un proceso asíncrono remoto (Windows nativo, WSL2/CUDA o POSIX) en un peer con permiso `compute`. Devuelve `job_id` de inmediato.",
      "parameters": {
        "peer": "string (obligatorio: ej. 'xeon')",
        "command": "string (obligatorio si no se pasa argv)",
        "argv": "string[] (opcional)",
        "target": "enum: 'auto' | 'win' | 'wsl' | 'posix' (opcional, default 'auto')",
        "gpu": "boolean (opcional, default false: reserva slot GPU)",
        "priority": "enum: 'idle' | 'below_normal' | 'normal' (opcional, default 'below_normal')",
        "timeout_ms": "number (opcional)",
        "files": "Array<{ path, content_b64 }> (opcional)"
      },
      "example": {
        "action": "compute.submit",
        "arguments": { "peer": "xeon", "target": "wsl", "gpu": true, "command": "nvidia-smi" }
      }
    },
    handler: async (args) => {
      const gate = checkGate("host_shell", "compute.submit", {
        peer: String(args.peer ?? ""),
        command: String(args.command ?? ""),
        target: String(args.target ?? "auto"),
      });
      if (!gate.ok) return { ok: false, result: null, error: gate.message };
      const { call } = await import("../link/client");
      const peer = String(args.peer ?? "").trim();
      if (!peer) return { ok: false, result: null, error: "compute.submit requiere `peer`" };
      try {
        const res = await call(
          peer,
          "job_submit",
          {
            command: args.command ? String(args.command) : undefined,
            argv: Array.isArray(args.argv) ? args.argv.map(String) : undefined,
            target: args.target ? String(args.target) : "auto",
            wsl_distro: args.wsl_distro ? String(args.wsl_distro) : undefined,
            cwd: args.cwd ? String(args.cwd) : undefined,
            gpu: args.gpu === true,
            priority: args.priority ? String(args.priority) : "below_normal",
            timeout_ms: args.timeout_ms !== undefined ? Number(args.timeout_ms) : undefined,
            label: args.label ? String(args.label) : undefined,
            files: Array.isArray(args.files) ? args.files : undefined,
          },
        );
        return { ok: true, result: res };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      }
    },
  },
  {
    name: "compute.status",
    family: "compute",
    glossary: {
      "description": "Consulta el estado de un job remoto, sus artefactos y el tail incremental de stdout/stderr.",
      "parameters": {
        "peer": "string (obligatorio)",
        "job_id": "string (obligatorio)",
        "stdout_offset": "number (opcional)",
        "stderr_offset": "number (opcional)"
      },
      "example": { "action": "compute.status", "arguments": { "peer": "xeon", "job_id": "job-123" } }
    },
    handler: async (args) => {
      const { call } = await import("../link/client");
      const peer = String(args.peer ?? "").trim();
      const jobId = String(args.job_id ?? "").trim();
      if (!peer || !jobId) return { ok: false, result: null, error: "compute.status requiere `peer` y `job_id`" };
      try {
        const res = await call(
          peer,
          "job_status",
          {
            job_id: jobId,
            stdout_offset: Number(args.stdout_offset ?? 0),
            stderr_offset: Number(args.stderr_offset ?? 0),
          },
        );
        markTainted("compute.status", `${peer}:${jobId}`);
        return { ok: true, result: res };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      }
    },
  },
  {
    name: "compute.list",
    family: "compute",
    glossary: {
      "description": "Lista los jobs remotos lanzados por esta oficina en un peer.",
      "parameters": { "peer": "string (obligatorio)", "limit": "number (opcional)" },
      "example": { "action": "compute.list", "arguments": { "peer": "xeon" } }
    },
    handler: async (args) => {
      const { call } = await import("../link/client");
      const peer = String(args.peer ?? "").trim();
      if (!peer) return { ok: false, result: null, error: "compute.list requiere `peer`" };
      try {
        const res = await call(
          peer,
          "job_list",
          { limit: Number(args.limit ?? 50) },
        );
        markTainted("compute.list", peer);
        return { ok: true, result: res };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      }
    },
  },
  {
    name: "compute.cancel",
    family: "compute",
    glossary: {
      "description": "Cancela un job remoto y mata su árbol completo de procesos.",
      "parameters": { "peer": "string (obligatorio)", "job_id": "string (obligatorio)" },
      "example": { "action": "compute.cancel", "arguments": { "peer": "xeon", "job_id": "job-123" } }
    },
    handler: async (args) => {
      const { call } = await import("../link/client");
      const peer = String(args.peer ?? "").trim();
      const jobId = String(args.job_id ?? "").trim();
      if (!peer || !jobId) return { ok: false, result: null, error: "compute.cancel requiere `peer` y `job_id`" };
      try {
        const res = await call(peer, "job_cancel", { job_id: jobId });
        return { ok: true, result: res };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      }
    },
  },
  {
    name: "compute.fetch",
    family: "compute",
    glossary: {
      "description": "Descarga un bloque (<=128 KB base64 + SHA-256 total) de un artefacto producido por un job remoto.",
      "parameters": {
        "peer": "string (obligatorio)",
        "job_id": "string (obligatorio)",
        "path": "string (obligatorio: ruta relativa en work/)",
        "offset": "number (opcional)"
      },
      "example": { "action": "compute.fetch", "arguments": { "peer": "xeon", "job_id": "job-123", "path": "out.json" } }
    },
    handler: async (args) => {
      const { call } = await import("../link/client");
      const peer = String(args.peer ?? "").trim();
      const jobId = String(args.job_id ?? "").trim();
      const relPath = String(args.path ?? "").trim();
      if (!peer || !jobId || !relPath) {
        return { ok: false, result: null, error: "compute.fetch requiere `peer`, `job_id` y `path`" };
      }
      try {
        const res = await call(
          peer,
          "job_fetch",
          { job_id: jobId, path: relPath, offset: Number(args.offset ?? 0) },
        );
        markTainted("compute.fetch", `${peer}:${jobId}:${relPath}`);
        return { ok: true, result: res };
      } catch (e) {
        return { ok: false, result: null, error: (e as Error).message };
      }
    },
  },
  // ─── Familia memory (ISyMem × ISyMCP) ─────────────────────────────────────
  {
    name: "memory.projects",
    family: "memory",
    aliases: ["memory_projects"],
    glossary: {
      "description": "Lista los proyectos disponibles en ISyMem (L0/L1) en el banco compartido y/o espacio personal del agente.",
      "parameters": {
        "space": "'all' (defecto) | 'shared' | 'agent'",
        "agent": "Espacio personal de agente (defecto 'chatgpt')",
      },
      "example": { "action": "memory.projects", "arguments": { "space": "all" } },
    },
    handler: async (args) => {
      const { memoryProjects } = await import("../memory/service");
      const res = memoryProjects(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "memory.context",
    family: "memory",
    aliases: ["memory_context"],
    glossary: {
      "description": "Recupera la tarjeta compacta L1 + anclas L2 de un proyecto en ISyMem.",
      "parameters": {
        "project": "Nombre del proyecto (requerido, ej. 'isymcp', 'malbolge')",
        "kinds": "Lista opcional de tipos de ancla: open, rules, state, fails, todo, ideas, done, all",
        "space": "'all' (defecto) | 'shared' | 'agent'",
        "agent": "Espacio personal de agente (defecto 'chatgpt')",
      },
      "example": { "action": "memory.context", "arguments": { "project": "isymcp", "kinds": ["open", "rules"] } },
    },
    handler: async (args) => {
      const { memoryContext } = await import("../memory/service");
      const res = memoryContext(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "memory.recall",
    family: "memory",
    aliases: ["memory_recall"],
    glossary: {
      "description": "Busca recuerdos relevantes por ranking (y fallback literal) en espacio compartido y/o personal.",
      "parameters": {
        "query": "Consulta en español o inglés (requerido)",
        "limit": "Máximo de resultados por espacio (defecto 6)",
        "show": "true para devolver texto completo (L3)",
        "space": "'all' (defecto) | 'shared' | 'agent'",
        "agent": "Espacio personal de agente (defecto 'chatgpt')",
      },
      "example": { "action": "memory.recall", "arguments": { "query": "malbolge optimizacion" } },
    },
    handler: async (args) => {
      const { memoryRecall } = await import("../memory/service");
      const res = memoryRecall(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "memory.show",
    family: "memory",
    aliases: ["memory_show"],
    glossary: {
      "description": "Lee una nota completa de ISyMem (L3) con metadatos de autor/evidencia/revisión y enlaces.",
      "parameters": {
        "slug": "Slug de la nota (o 'MEMORY' para el índice L0)",
        "space": "'all' (defecto) | 'shared' | 'agent'",
        "agent": "Espacio personal de agente (defecto 'chatgpt')",
      },
      "example": { "action": "memory.show", "arguments": { "slug": "isymcp-disk" } },
    },
    handler: async (args) => {
      const { memoryShow } = await import("../memory/service");
      const res = memoryShow(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "memory.add",
    family: "memory",
    aliases: ["memory_add"],
    glossary: {
      "description": "Guarda una nota o ancla en ISyMem (por defecto en space='agent'; opcionalmente space='shared').",
      "parameters": {
        "space": "'agent' (defecto) | 'shared'",
        "agent": "Espacio personal (defecto 'chatgpt')",
        "project": "Proyecto asociado",
        "kind": "Para ancla de 1 línea: fail | todo | rule | state | idea",
        "slug": "Slug para nota completa",
        "name": "Título de la nota",
        "desc": "Resumen de 1 línea",
        "body": "Contenido / observaciones",
        "evidence": "hypothesis | observed | verified | demonstrated",
        "source": "Fuente del hallazgo",
        "revision": "Commit SHA o revisión",
      },
      "example": { "action": "memory.add", "arguments": { "space": "agent", "slug": "mi-hallazgo", "name": "Hallazgo", "body": "..." } },
    },
    handler: async (args) => {
      const { memoryAdd } = await import("../memory/service");
      const res = memoryAdd(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "memory.update",
    family: "memory",
    aliases: ["memory_update"],
    glossary: {
      "description": "Actualiza una nota (append/replace), cierra un ancla (mode='close') o promueve una nota de espacio personal a compartido (mode='promote').",
      "parameters": {
        "mode": "'append' | 'replace' | 'close' | 'promote'",
        "space": "'agent' (defecto) | 'shared'",
        "slug": "Slug de la nota",
        "anchor_id": "ID hex del ancla a cerrar",
        "body": "Texto nuevo",
        "evidence": "hypothesis | observed | verified | demonstrated",
        "verified_by": "Agente u operador que verificó",
      },
      "example": { "action": "memory.update", "arguments": { "mode": "promote", "slug": "mi-hallazgo", "evidence": "verified", "verified_by": "codex" } },
    },
    handler: async (args) => {
      const { memoryUpdate } = await import("../memory/service");
      const res = memoryUpdate(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "memory.history",
    family: "memory",
    aliases: ["memory_history"],
    glossary: {
      "description": "Consulta snapshots, versiones archivadas, evolución de un proyecto y auditoría reciente de ISyMem.",
      "parameters": {
        "slug": "Slug opcional",
        "project": "Proyecto opcional",
        "space": "'all' (defecto) | 'shared' | 'agent'",
        "agent": "Espacio personal (defecto 'chatgpt')",
      },
      "example": { "action": "memory.history", "arguments": { "project": "isymcp" } },
    },
    handler: async (args) => {
      const { memoryHistory } = await import("../memory/service");
      const res = memoryHistory(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "memory.forget",
    family: "memory",
    aliases: ["memory_forget"],
    glossary: {
      "description": "Archiva de forma no destructiva un recuerdo externo (isymem archive). Por defecto solo en space='agent'.",
      "parameters": {
        "slug": "Slug a archivar (requerido)",
        "space": "'agent' (defecto) | 'shared' (requiere permiso forget_shared)",
        "agent": "Espacio personal (defecto 'chatgpt')",
        "reason": "Motivo para la auditoría",
      },
      "example": { "action": "memory.forget", "arguments": { "slug": "borrador-viejo", "space": "agent" } },
    },
    handler: async (args) => {
      const { memoryForget } = await import("../memory/service");
      const res = memoryForget(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "memory.import",
    family: "memory",
    aliases: ["memory_import"],
    glossary: {
      "description": "Importación masiva/incremental (isypc.v1) hacia personal:<user> con dry_run, deduplicación, resume y contradicciones.",
      "parameters": {
        "user": "ID de usuario destino (defecto por política)",
        "items": "Array de unidades isypc.v1",
        "batch_id": "ID de lote para reanudación idempotente",
        "dry_run": "true para previsualizar sin escribir",
      },
      "example": { "action": "memory.import", "arguments": { "dry_run": true, "batch_id": "b01", "items": [{ "category": "communication", "content": "..." }] } },
    },
    handler: async (args) => {
      const { memoryImport } = await import("../memory/service");
      const res = memoryImport(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "memory.export",
    family: "memory",
    aliases: ["memory_export"],
    glossary: {
      "description": "Exporta el contexto personal (personal:<user>) en formato portable isypc.v1 con manifest SHA-256.",
      "parameters": {
        "user": "ID de usuario",
        "categories": "Lista opcional de categorías",
      },
      "example": { "action": "memory.export", "arguments": {} },
    },
    handler: async (args) => {
      const { memoryExport } = await import("../memory/service");
      const res = memoryExport(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  // ─── Familia compose (ISyMCP Compose Dispatch) ────────────────────────────
  {
    name: "dash.sessions",
    family: "dash",
    aliases: ["dash.list", "dash_sessions", "sessions"],
    glossary: {
      "description": "Lista las sesiones de claude-dash y agy-dash: id estable ('claude:<uuid>' / 'agy:<uuid>'), status (busy/background/idle/saved/hibernated) con etiqueta (En tarea/Libre/Guardado...), título, edad, % de contexto, carpeta y deliverable (si dash.send le puede escribir). Vivas primero.",
      "parameters": {
        "dash": "string (opcional: all | claude | agy; por defecto all)",
        "limit": "number (opcional, máximo por dashboard, por defecto 40)",
        "include_saved": "boolean (opcional, false = solo vivas)"
      },
      "example": { "action": "dash.sessions", "arguments": { "include_saved": false } }
    },
    handler: async (args) => {
      const { dashSessionsAction } = await import("../dash-sessions/register");
      return dashSessionsAction(args);
    },
  },
  {
    name: "dash.send",
    family: "dash",
    aliases: ["dash_send", "dash.message"],
    glossary: {
      "description": "Manda un mensaje a una sesión viva de claude-dash o agy-dash por su id de dash.sessions: lo pega en su terminal tmux (bracketed paste, multilínea = un mensaje) y pulsa Enter.",
      "parameters": {
        "id": "string (obligatorio: 'claude:<uuid>' o 'agy:<uuid>'; vale un prefijo único)",
        "text": "string (obligatorio: mensaje o comando slash)",
        "submit": "boolean (opcional, por defecto true)"
      },
      "example": { "action": "dash.send", "arguments": { "id": "claude:9b532f6d", "text": "¿Cómo vas con los tests?" } }
    },
    handler: async (args) => {
      const { dashSendAction } = await import("../dash-sessions/register");
      return dashSendAction(args);
    },
  },
  {
    name: "ask.reply",
    family: "ask",
    aliases: ["ask_reply", "reply"],
    glossary: {
      "description": "Responde a una pregunta asíncrona de un agente local (isymcp ask --async) con el token isyask-… que trae el mensaje: deja la respuesta en su buzón y lo despierta. Un uso por token; caduca.",
      "parameters": {
        "token": "string (obligatorio: isyask-<32 hex>, tal cual viene en el mensaje)",
        "text": "string (obligatorio: la respuesta completa)"
      },
      "example": { "action": "ask.reply", "arguments": { "token": "isyask-0123456789abcdef0123456789abcdef", "text": "Sí, sigue con la fase V-A." } }
    },
    handler: async (args) => {
      const { askReplyAction } = await import("../ask-mailbox/register");
      return askReplyAction(args);
    },
  },
  {
    name: "compose.save",
    family: "compose",
    aliases: ["compose_save"],
    glossary: {
      "description": "Persiste una especificación de compose versionada en ISyMem (con SHA-256 y revisión incremental). Nunca autoriza ni ejecuta nada por sí sola.",
      "parameters": {
        "project": "Proyecto destino en ISyMem (requerido)",
        "compose_slug": "Slug estable kebab-case del compose (requerido)",
        "title": "Título legible del compose",
        "summary": "Resumen breve de 1 línea",
        "body": "Contenido completo del compose (requerido)",
        "space": "'shared' (defecto) | 'agent'",
      },
      "example": {
        "action": "compose.save",
        "arguments": { "project": "isymarket", "compose_slug": "isymarket-v01-bootstrap", "title": "ISyMarket v0.1", "body": "# COMPOSE..." },
      },
    },
    handler: async (args) => {
      const { composeSave } = await import("../compose/service");
      const res = composeSave(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "compose.dispatch",
    family: "compose",
    aliases: ["compose_dispatch"],
    glossary: {
      "description": "Despacha un compose guardado en ISyMem hacia un agente (claude, gemini, agy, codex, opencode, etc.) en un workspace verificado. Por defecto usa authorization='require_operator' (queda PENDING_APPROVAL hasta que el operador ejecute `isymcp compose approve <id>`). Con authorization='auto' solo ejecuta si el gate agent_spawn está ON.",
      "parameters": {
        "project": "Proyecto asociado (requerido)",
        "compose_slug": "Slug del compose guardado en ISyMem (requerido)",
        "revision": "Número de revisión esperado (opcional)",
        "agent": "Agente destino: claude | gemini | agy | codex | opencode | ... (requerido)",
        "workspace": "Nombre de repo/carpeta o ruta existente en disco (requerido)",
        "session": "'new' (defecto) | 'existing'",
        "authorization": "'require_operator' (defecto, fail-closed) | 'auto' (requiere agent_spawn ON)",
        "persist_result": "true (defecto) para vincular resultados al compose en ISyMem",
        "dry_run": "true para validar sin encolar ni ejecutar",
      },
      "example": {
        "action": "compose.dispatch",
        "arguments": {
          "project": "isymarket",
          "compose_slug": "isymarket-v01-bootstrap",
          "revision": 1,
          "agent": "claude",
          "workspace": "ISyMarket",
          "session": "new",
          "authorization": "require_operator",
          "persist_result": true,
        },
      },
    },
    handler: async (args) => {
      const { composeDispatch } = await import("../compose/service");
      const res = await composeDispatch(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "compose.list",
    family: "compose",
    aliases: ["compose_list", "compose.status"],
    glossary: {
      "description": "Lista el catálogo de composes guardados y sus despachos (estado, agente, workspace, revisión, resultado).",
      "parameters": {
        "project": "Filtrar por proyecto (opcional)",
        "agent": "Filtrar por agente (opcional)",
        "state": "Filtrar por estado: PENDING_APPROVAL | DISPATCHED | RUNNING | COMPLETED | FAILED | CANCELLED",
        "limit": "Máximo de despachos a devolver (defecto 50)",
      },
      "example": { "action": "compose.list", "arguments": {} },
    },
    handler: async (args) => {
      const { composeList } = await import("../compose/service");
      const res = composeList(args as any);
      return { ok: res.ok !== false, result: res };
    },
  },
  {
    name: "compose.complete",
    family: "compose",
    aliases: ["compose_complete"],
    glossary: {
      "description": "Marca un despacho como COMPLETED/FAILED/CANCELLED y persiste el resumen y commits en ISyMem enlazados al compose original.",
      "parameters": {
        "dispatch_id": "ID del despacho (requerido)",
        "status": "'COMPLETED' (defecto) | 'FAILED' | 'CANCELLED'",
        "result_summary": "Resumen de resultados y evidencia (requerido)",
        "commits": "Array opcional de SHAs de commits",
      },
      "example": { "action": "compose.complete", "arguments": { "dispatch_id": "dsp-...", "result_summary": "Implementado y 100% tests PASS", "commits": ["a1b2c3d"] } },
    },
    handler: async (args) => {
      const { composeComplete } = await import("../compose/service");
      const res = composeComplete(args as any);
      return { ok: res.ok !== false, result: res, error: res.ok === false ? String(res.error ?? "error") : undefined };
    },
  },
  {
    name: "disk.view",
    family: "disk",
    aliases: ["baobab", "baobab.view", "baobab.scan", "disk.baobab", "disk.chart", "disk.tree"],
    describeAliases: ["disk"],
    glossary: {
      "description": "Vista de espacio en disco estilo GNOME Baobab con motor paralelo Zig (`baobab_zig_scan`): devuelve árbol jerárquico con %, elementos, fecha de modificación y clasificación, top archivos más grandes, resumen ASCII y gráfico visual PNG (anillos/sunburst o árbol/treemap) en MCP. Solo lectura.",
      "parameters": {
        "path": "string (opcional, por defecto $HOME; ej. '~/Development')",
        "depth": "number 1..5 (opcional, por defecto 3)",
        "chart": "enum opcional: 'ring' (anillos/sunburst, por defecto) | 'treemap' (árbol) | 'none'",
        "max_children": "number 1..100 (opcional, por defecto 20)",
        "min_size_mb": "number (opcional, por defecto 0)",
        "min_percent": "number 0..100 (opcional, por defecto 0)",
        "top_files": "number 0..100 (opcional, por defecto 10)",
        "min_file_size_mb": "number (opcional, por defecto 10)",
        "include_image": "boolean (opcional, por defecto true)",
        "output": "string (opcional: ruta del PNG a guardar)"
      },
      "example": {
        "action": "disk.view",
        "arguments": { "path": "~/Development", "depth": 3, "chart": "ring", "top_files": 10 }
      }
    },
    handler: async (args) => {
      try {
        const { runDiskView } = await import("../disk/service");
        const res = await runDiskView(args as any);
        return { ok: true, result: res };
      } catch (error) {
        return { ok: false, result: null, error: (error as Error).message };
      }
    },
  },
  {
    name: "disk.duplicates",
    family: "disk",
    aliases: ["baobab.dupes", "baobab.duplicates", "disk.dupes", "disk.repeated"],
    glossary: {
      "description": "Detecta archivos repetidos exactos por peso + BLAKE3 (3 etapas en Zig, ignora hardlinks y .git por defecto), ordenados por espacio desperdiciado, mostrando cuáles copias están versionadas en Git vs sin commit (`untracked`) para decidir rápido qué borrar. Solo lectura; opcional `create_plan: true` genera plan_id para `disk.apply`.",
      "parameters": {
        "path": "string (opcional, por defecto $HOME; ej. '~/Development')",
        "min_size_mb": "number (opcional, tamaño mínimo en MiB; por defecto 1)",
        "max_groups": "number 1..200 (opcional, máximo de grupos; por defecto 30)",
        "include_git": "boolean (opcional, incluir .git; por defecto false)",
        "only_untracked": "boolean (opcional, solo grupos con copias eliminables sin commit; por defecto false)",
        "verify": "enum opcional: 'full' (por defecto, BLAKE3 completo Top-K) | 'quick' (huella rápida 3 puntos 12 KiB)",
        "create_plan": "boolean (opcional, persistir plan_id con copias redundantes sin commit verificadas; por defecto false)"
      },
      "example": {
        "action": "disk.duplicates",
        "arguments": { "path": "~/Development", "min_size_mb": 5, "max_groups": 20, "only_untracked": true }
      }
    },
    handler: async (args) => {
      try {
        const { runDiskDuplicates } = await import("../disk/duplicates");
        const res = await runDiskDuplicates(args as any);
        return { ok: true, result: res };
      } catch (error) {
        return { ok: false, result: null, error: (error as Error).message };
      }
    },
  },
  {
    name: "disk.report",
    family: "disk",
    aliases: ["baobab.report", "disk.usage", "disk.space"],
    glossary: {
      "description": "Informe plano de solo lectura de directorios que más espacio ocupan (acelerado con `baobab_zig_scan`, respaldo `du`) con uso total del filesystem, %, elementos y riesgo de limpieza.",
      "parameters": {
        "path": "string (opcional, por defecto $HOME)",
        "depth": "number 1..4 (opcional, por defecto 1)",
        "min_size_mb": "number (opcional, por defecto 1)",
        "top": "number 1..200 (opcional, por defecto 30)",
        "largest_files": "number 0..100 (opcional, por defecto 0)",
        "min_file_size_mb": "number (opcional, por defecto 100)"
      },
      "example": {
        "action": "disk.report",
        "arguments": { "path": "~/Development", "depth": 1, "top": 20 }
      }
    },
    handler: async (args) => {
      try {
        const { runDiskReport } = await import("../disk/service");
        const res = await runDiskReport(args as any);
        return { ok: true, result: res };
      } catch (error) {
        return { ok: false, result: null, error: (error as Error).message };
      }
    },
  },
  {
    name: "disk.plan",
    family: "disk",
    aliases: ["disk.cleanup_plan"],
    glossary: {
      "description": "Prepara un manifiesto de limpieza de solo lectura (safe/standard/aggressive) con riesgo y comando de reconstrucción, persistido bajo un plan_id verificable. Nunca propone .git, toolchains ni archivos versionados.",
      "parameters": {
        "path": "string (opcional, por defecto $HOME)",
        "depth": "number 1..6 (opcional, por defecto 2)",
        "profile": "enum opcional: 'safe' | 'standard' | 'aggressive' (por defecto 'standard')",
        "min_size_mb": "number (opcional, por defecto 10)",
        "max_items": "number 1..100 (opcional, por defecto 25)"
      },
      "example": {
        "action": "disk.plan",
        "arguments": { "path": "~/Development", "depth": 3, "profile": "safe" }
      }
    },
    handler: async (args) => {
      try {
        const { runDiskPlan } = await import("../disk/service");
        const res = await runDiskPlan(args as any);
        return { ok: true, result: res };
      } catch (error) {
        return { ok: false, result: null, error: (error as Error).message };
      }
    },
  },
  {
    name: "disk.apply",
    family: "disk",
    aliases: ["disk.cleanup_apply"],
    glossary: {
      "description": "Ejecuta un plan de limpieza persistido de `disk.plan`. DRY-RUN por defecto (sin `confirm: true` solo muestra qué borraría). Exige plan_id y allowlist de raíces.",
      "parameters": {
        "plan_id": "string SHA-256 hex devuelto por disk.plan",
        "paths": "string[] opcional (subconjunto exacto del plan)",
        "confirm": "boolean opcional (false = dry-run por defecto; true = borrar)"
      },
      "example": {
        "action": "disk.apply",
        "arguments": { "plan_id": "<sha256>", "confirm": false }
      }
    },
    handler: async (args) => {
      try {
        const { runDiskApply } = await import("../disk/service");
        const res = runDiskApply(args as any);
        return { ok: res.ok !== false, result: res, error: res.ok === false ? String((res as any).error ?? "error") : undefined };
      } catch (error) {
        return { ok: false, result: null, error: (error as Error).message };
      }
    },
  },
];

export const PREFIX_FAMILIES: PrefixFamily[] = [
  {
    family: "media",
    matches: (normalized) => normalized.startsWith("media.") || normalized.startsWith("media_"),
    handler: async (args, normalized) => {
    const mediaTool = normalized.replace(/^media\./, "media_");
    const { MediaService } = await import("../media/service");
    const service = new MediaService();
    const res = await service.call(mediaTool, args);
    const imageItem = res.content.find((c: any) => c.type === "image");
    if (imageItem) {
      return { ok: !res.isError, result: imageItem };
    }
    const text = res.content.find((c: any) => c.type === "text")?.text ?? "{}";
    try {
      const parsed = JSON.parse(text);
      return { ok: !res.isError, result: parsed, error: res.isError ? text : undefined };
    } catch {
      return { ok: !res.isError, result: text, error: res.isError ? text : undefined };
    }
    },
  },
  {
    family: "comfyui",
    matches: (normalized) => normalized.startsWith("comfyui.") || normalized.startsWith("comfy.") || normalized.startsWith("comfyui_"),
    handler: async (args, normalized) => {
    const comfyTool = normalized.replace(/^comfy(ui)?\./, "comfyui_");
    const { ComfyService } = await import("../comfyui/service");
    const service = new ComfyService();
    const res = await service.call(comfyTool, args);
    const imageItem = res.content.find((c: any) => c.type === "image");
    if (imageItem) {
      return { ok: !res.isError, result: imageItem };
    }
    const text = res.content.find((c: any) => c.type === "text")?.text ?? "{}";
    try {
      const parsed = JSON.parse(text);
      return { ok: !res.isError, result: parsed, error: res.isError ? text : undefined };
    } catch {
      return { ok: !res.isError, result: text, error: res.isError ? text : undefined };
    }
    },
  },
];
