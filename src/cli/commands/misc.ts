// src/cli/commands/misc.ts — Comandos pequeños: version, help, panel/ui, exec, fuzz y los adaptadores de
// subsistemas que ya tienen su propia CLI (media, comfy, github, tablero, native-browser).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliModule } from "../module";
import { flag } from "../args";
import { ROOT } from "../root";
import { openPanel, PANEL_PORT, PANEL_URL, panelUp, startPanelDetached, stopPanel } from "../services";
import { startPanel } from "../../panel";
import { nativeBrowserCommand } from "../../visible/native-browser";

export const versionModule: CliModule = {
  names: ["version", "--version", "-v"],
  async run() {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    console.log(`isymcp v${pkg.version ?? "unknown"}`);
  },
};

export const helpModule: CliModule = {
  names: ["help", "--help", "-h"],
  async run(_sub, _rest, ctx) {
    ctx.help();
  },
};

export const uiModule: CliModule = {
  names: ["ui", "control-center"],
  async run() {
    await openPanel("#control-center");
  },
};

export const panelModule: CliModule = {
  names: ["panel"],
  async run(sub, rest, ctx) {
    if (sub === "--help" || sub === "-h" || sub === "help") {
      console.log("uso: isymcp panel [open|start|stop|status|run [--port 8798]|control-center]");
      return;
    }
    if (sub === "control-center" || sub === "ui") {
      await openPanel("#control-center");
      return;
    }
    const argsAll = [sub, ...rest].filter((a): a is string => Boolean(a));
    if (sub === "run" || argsAll.includes("--foreground")) {
      // Primer plano (lo usa tambien el modo detached por debajo).
      const port = Number(flag("--port", argsAll) ?? PANEL_PORT);
      startPanel(port);
      console.log(`panel en http://127.0.0.1:${port} (Ctrl+C para cerrar)`);
    } else if (sub === "start") {
      if (!(await startPanelDetached())) process.exitCode = 1;
    } else if (sub === "stop") {
      stopPanel();
    } else if (sub === "status") {
      console.log(`panel ${(await panelUp()) ? "up" : "down"} ${PANEL_URL}`);
    } else if (!sub || sub === "open") {
      await openPanel();
    } else {
      ctx.help();
      process.exit(2);
    }
  },
};

/**
 * Prompt directo sobre el host: cada linea va al mismo executor que
 * `isymcp exec` (cwd persistente, misma puerta host_shell). En el camino no hay
 * MCP, ni turn_token, ni sandbox, ni tunel: si el conector de ChatGPT esta
 * desincronizado, esto sigue funcionando.
 *
 * Secuencial a proposito: se espera cada comando antes de leer el siguiente,
 * para que la salida no se mezcle y `cd` aplique al comando posterior.
 */
async function runDirectShell(startCwd?: string): Promise<void> {
  const readline = await import("node:readline");
  const { executeShellCommand } = await import("../../shell/executor");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });
  let lastExit = 0;
  let cwd = startCwd;
  console.log(`shell directo (host) — cwd=${cwd ?? process.cwd()}`);
  console.log("  'exit' o Ctrl-D para salir · 'cd <dir>' cambia de carpeta");
  rl.setPrompt("isymcp> ");
  if (process.stdin.isTTY) rl.prompt();
  for await (const raw of rl) {
    const line = String(raw).trim();
    if (!line) {
      if (process.stdin.isTTY) rl.prompt();
      continue;
    }
    if (line === "exit" || line === "quit") break;
    const res = await executeShellCommand({ command: line, cwd });
    cwd = undefined; // tras la primera linea manda el cwd del executor (`cd` persiste)
    if (res.stdout) process.stdout.write(res.stdout.endsWith("\n") ? res.stdout : `${res.stdout}\n`);
    if (res.stderr) process.stderr.write(res.stderr.endsWith("\n") ? res.stderr : `${res.stderr}\n`);
    if (res.error) process.stderr.write(`error: ${res.error}\n`);
    lastExit = res.exit_code ?? (res.error ? 1 : 0);
    if (lastExit !== 0) console.log(`[exit ${lastExit}]`);
    if (process.stdin.isTTY) rl.prompt();
  }
  rl.close();
  process.exitCode = lastExit;
}

export const execModule: CliModule = {
  names: ["exec", "sh", "shell"],
  async run(sub, rest, ctx) {
    // `isymcp shell <sub>` con un subcomando del sandbox sigue siendo el wizard
    // (contrato previo: `shell exec`, `shell status`, `shell stop`...). En cambio
    // `isymcp shell` sin sub y `isymcp shell "<cmd>"` son el shell directo, que es
    // lo que se pide cuando el conector de ChatGPT esta roto.
    const SANDBOX_SUBS = new Set(["exec", "up", "start", "stop", "off", "down", "status", "wizard", "setup", "help"]);
    if ((process.argv[2] ?? "") === "shell" && sub && SANDBOX_SUBS.has(sub)) {
      const { sandboxModule } = await import("./sandbox");
      return sandboxModule.run(sub, rest, ctx);
    }
    // `isymcp sh` sin argumentos abre el prompt: es el shell directo.
    if ((!sub || sub.startsWith("-")) && ["sh", "shell"].includes(process.argv[2] ?? "") && !process.argv.slice(3).some((a) => a === "--help" || a === "-h")) {
      await runDirectShell(flag("--cwd", rest));
      return;
    }
    if (!sub || sub === "--help" || sub === "-h") {
      console.log(`
isymcp exec | sh — Shell directo en el host, sin sandbox, sin token, sin tunel

USO:
  isymcp sh | isymcp shell            prompt interactivo (cwd persistente)
  isymcp exec "<comando>" [--cwd <dir>] [--timeout <ms>]

EJEMPLOS:
  isymcp sh
  isymcp shell "git status"
  isymcp exec "cd ~/Development && ls"

Corre como tu usuario en la maquina real: no pasa por bwrap, ni por el
catalogo MCP, ni por turn_token. Si el conector de ChatGPT falla, esto sigue
funcionando.
`);
      process.exit(0);
    }
    const { executeShellCommand } = await import("../../shell/executor");
    const targetCwd = flag("--cwd", rest);
    const timeoutMs = flag("--timeout", rest) ? Number(flag("--timeout", rest)) : undefined;
    const filtered = [sub, ...rest].filter((a, idx, arr) => {
      if (a === "--cwd" || a === "--timeout") return false;
      if (idx > 0 && (arr[idx - 1] === "--cwd" || arr[idx - 1] === "--timeout")) return false;
      return Boolean(a);
    });
    const fullCmd = filtered.join(" ");
    if (!fullCmd) {
      // `isymcp sh` sin comando = prompt. Se mira el verbo invocado, porque
      // `exec` sin argumentos sigue siendo un error de uso (contrato previo).
      const invoked = process.argv[2] ?? "";
      if (invoked === "sh" || invoked === "shell") {
        await runDirectShell(targetCwd);
        return;
      }
      console.error('uso: isymcp exec "<comando>"   (o `isymcp sh` para el prompt)');
      process.exit(1);
    }
    const res = await executeShellCommand({ command: fullCmd, cwd: targetCwd, timeoutMs });
    if (res.stdout) process.stdout.write(res.stdout.endsWith("\n") ? res.stdout : `${res.stdout}\n`);
    if (res.stderr) process.stderr.write(res.stderr.endsWith("\n") ? res.stderr : `${res.stderr}\n`);
    // Un DENY de la puerta host_shell llegaba aqui como salida vacia + exit 1:
    // indistinguible de "el comando no imprimio nada". El motivo se dice.
    if (res.error) process.stderr.write(`error: ${res.error}\n`);
    process.exitCode = res.exit_code ?? (res.error ? 1 : 0);
  },
};

export const fuzzModule: CliModule = {
  names: ["fuzz"],
  async run(sub, rest) {
    if (sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) {
      console.log(`
isymcp fuzz — Suite de pruebas de robustez y fuzzing adversarial

USO:
  isymcp fuzz [iteraciones]

DESCRIPCIÓN:
  Ejecuta pruebas sintácticas intensivas sobre el instalador de TUIs
  y el Universal Gateway de ISyMCP para certificar robustez ante entradas adversariales.

EJEMPLO:
  isymcp fuzz 50   # Ejecuta 50 iteraciones por suite (por defecto: 50)
`);
      process.exit(0);
    }
    const { runFullFuzzSuite } = await import("../../fuzzer");
    const itArg = [sub, ...rest].find((a) => a && !a.startsWith("--"));
    const iterations = itArg ? parseInt(itArg, 10) : 50;
    console.log(`Ejecutando suite de fuzzing ISyMCP (${isNaN(iterations) ? 50 : iterations} iteraciones por suite)...`);
    const report = await runFullFuzzSuite(isNaN(iterations) ? 50 : iterations);
    for (const r of report.reports) {
      const tag = r.crashes === 0 && r.failed === 0 ? "✓" : "✗";
      console.log(`${tag} ${r.name}: ${r.passed}/${r.iterations} pasaron, ${r.failed} fallaron, ${r.crashes} crashes (${r.duration_ms}ms)`);
      for (const a of r.anomalies) {
        console.log(`    ⚠ ${a}`);
      }
    }
    console.log(`\nResultado global: ${report.ok ? "PASS (cero crashes)" : "FAIL"} [${report.duration_ms}ms]`);
    if (!report.ok) process.exitCode = 1;
  },
};

export const nativeBrowserModule: CliModule = {
  names: ["native-browser"],
  async run(sub, rest) {
    process.exitCode = await nativeBrowserCommand(sub, rest);
  },
};

export const tableroModule: CliModule = {
  names: ["tablero"],
  async run(sub) {
    if (sub === "--help" || sub === "-h" || sub === "help") {
      console.log("uso: isymcp tablero <init|status|on|off|stop>");
      return;
    }
    process.exitCode = (await import("../../tablero/cli")).tableroCommand(sub ?? "status");
  },
};

export const mediaModule: CliModule = {
  names: ["media"],
  async run(sub, rest) {
    if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
      console.log("uso: isymcp media add <file> | list | revoke <asset_id> | prepare [url] | transcribe <id> | search <id> <q> | vmm <id> | login <sitio> | cookies");
      return;
    }
    try { await (await import("../../media/cli")).mediaCommand(sub, rest); }
    catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
      const message = error instanceof Error ? error.message : String(error);
      console.error(code ? `✗ ${code}: ${message}` : `✗ ${message}`);
      process.exitCode = 1;
    }
  },
};

export const comfyModule: CliModule = {
  names: ["comfy"],
  async run(sub, rest) {
    if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
      console.log("uso: isymcp comfy status | workflow list | workflow add <workflow.json>");
      return;
    }
    try { await (await import("../../comfyui/cli")).comfyCommand(sub, rest); }
    catch (error) {
      console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  },
};

export const githubModule: CliModule = {
  names: ["github"],
  async run(sub, rest) {
    try {
      process.exitCode = await (await import("../../github/cli")).githubCommand(sub, rest);
    } catch (error) {
      console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  },
};
