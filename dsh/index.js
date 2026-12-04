// ISyMCP para DeepSeek Harness — registra el hub de ISyMCP como servidor MCP
// del Host (ctx.mcpManager), para que el agente vea las tools del hub como
// mcp__<serverName>__hub_discover / hub_describe / hub_execute / agentspipeline.
//
// Por qué un plugin Host y no una fila `@deepseek-ai/dsh-mcp-client` en el
// patch: el conector stdio tiene que existir en la máquina. Este paquete ya
// trae el conector (`packages/isymcp-hub-mcp`, Node puro, sin dependencias),
// así que se ejecuta con el mismo runtime del Harness y no depende de `npx`,
// de la red ni de que `isymcp-hub-mcp` esté en el PATH. Si el repo se publica
// sin ese archivo, se cae a `isymcp-hub-mcp` del PATH y luego a `npx -y`.
//
// El plugin NO implementa tools ni relaja permisos: transporta bytes al socket
// del hub y las tools siguen siendo del daemon, con su aislamiento y sus
// autorizaciones. Apagarlo retira las tools.
import { existsSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'isymcp-hub'
/** El Host tiene que haber montado el gestor de MCP antes de registrar. */
export const inject = ['mcpManager']

const HERE = dirname(fileURLToPath(import.meta.url))
/** Conector que viaja con este mismo paquete (repo ISyMCP). */
const BUNDLED_CONNECTOR = join(HERE, '..', 'packages', 'isymcp-hub-mcp', 'bin', 'isymcp-hub-mcp.mjs')
/** Nombres de binario aceptados en el PATH antes de recurrir a npx. */
const PATH_BIN = process.platform === 'win32' ? 'isymcp-hub-mcp.cmd' : 'isymcp-hub-mcp'
/** `serverName` de mcp-client: namespace de las tools. */
const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

/** Primer `bin` ejecutable en el PATH, o `undefined`. */
function findOnPath(bin, pathValue = process.env.PATH ?? '') {
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, bin)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Decide cómo se arranca el conector stdio.
 *
 * Preferencias: `config.command` explícito → conector incluido en el paquete
 * → `isymcp-hub-mcp` del PATH → `npx -y isymcp-hub-mcp` (último recurso,
 * necesita red la primera vez).
 * @returns `{ command, args, env, source }` listo para `mcpManager.register`.
 */
export function resolveConnector(config = {}, runtime = {}) {
  const execPath = runtime.execPath ?? process.execPath
  const onElectron = (runtime.versions ?? process.versions).electron !== undefined
  if (typeof config.command === 'string' && config.command.trim() !== '') {
    return { command: config.command, args: [...(config.args ?? [])], env: {}, source: 'config' }
  }
  const bundled = runtime.bundled ?? BUNDLED_CONNECTOR
  if (existsSync(bundled)) {
    return {
      command: execPath,
      args: [bundled, ...(config.args ?? [])],
      // El ejecutable del Harness es Electron: sin esto abriría una ventana GUI.
      env: onElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      source: 'bundled',
    }
  }
  const onPath = findOnPath(PATH_BIN, runtime.path)
  if (onPath !== undefined) {
    return { command: onPath, args: [...(config.args ?? [])], env: {}, source: 'path' }
  }
  return { command: 'npx', args: ['-y', 'isymcp-hub-mcp', ...(config.args ?? [])], env: {}, source: 'npx' }
}

/** Variables de entorno del conector derivadas de la config del plugin. */
function connectorEnv(config) {
  const env = {}
  if (typeof config.socketPath === 'string' && config.socketPath.trim() !== '') env.ISYMCP_HUB_SOCKET = config.socketPath.trim()
  if (config.autostart === false) env.ISYMCP_HUB_NO_AUTOSTART = '1'
  return env
}

export function apply(ctx, config = {}) {
  const serverName = typeof config.serverName === 'string' && config.serverName.trim() !== '' ? config.serverName.trim() : 'isymcp'
  if (!SERVER_NAME.test(serverName)) {
    ctx.logger?.warn?.(`isymcp-hub: serverName ${JSON.stringify(serverName)} no es válido ([A-Za-z0-9_-]{1,32}); no se registra el servidor`)
    return
  }

  const connector = resolveConnector(config)
  const entry = {
    transport: 'stdio',
    command: connector.command,
    args: connector.args,
    env: { ...connector.env, ...connectorEnv(config) },
    // El hub puede tardar en arrancar el daemon: 20 s de presupuesto del
    // conector + margen para la negociación.
    startupTimeoutMs: Number.isFinite(config.startupTimeoutMs) ? config.startupTimeoutMs : 45_000,
    toolCallTimeoutMs: Number.isFinite(config.toolCallTimeoutMs) ? config.toolCallTimeoutMs : 120_000,
    failOnStartupError: false,
  }

  try {
    ctx.effect(() => ctx.mcpManager.register(serverName, entry), 'isymcp-hub.register()')
    ctx.logger?.info?.(`isymcp-hub: servidor MCP "${serverName}" registrado (conector: ${connector.source})`)
  } catch (error) {
    // Un nombre ya registrado o un entry inválido no debe tumbar el Host: sin
    // servidor MCP no hay tools, pero la sesión sigue viva.
    ctx.logger?.warn?.(`isymcp-hub: no se pudo registrar el servidor MCP "${serverName}": ${String(error)}`)
  }
}

export { BUNDLED_CONNECTOR }
