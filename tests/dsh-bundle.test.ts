// El bundle de DeepSeek Harness vive en la raíz de este repo: su manifiesto es
// este package.json, y el Host lo instala desde la URL de git. Estos tests
// fallan si el manifiesto, el patch, los recursos de presentación o la
// resolución del conector se desincronizan.
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, resolveConnector } from "../dsh/index.js";

const ROOT = join(import.meta.dir, "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

test("el manifiesto declara el bundle de DSH y su patch existe", () => {
  expect(manifest.dsh?.bundle?.patch).toBe("./dsh/cordis.patch.yml");
  expect(statSync(join(ROOT, manifest.dsh.bundle.patch)).isFile()).toBe(true);
  // El patch nombra el conector incluido, no un archivo relativo: así el
  // Plugin Manager lee título, descripción e icono sin activar el plugin.
  const patch = readFileSync(join(ROOT, manifest.dsh.bundle.patch), "utf8");
  expect(patch).toContain("id: isymcp-hub");
  expect(patch).toContain(`name: '${manifest.name}'`);
  expect(patch).toContain("serverName: isymcp");
});

test("los recursos de presentación existen y respetan los límites del Host", () => {
  expect(manifest.exports["./locale/*.json"]).toBe("./locale/*.json");
  expect(manifest.icon).toBe("./icon.svg");
  expect(manifest.exports["./icon"]).toBe("./icon.svg");
  for (const [language, expected] of [["en", "ISyMCP hub"], ["es", "Hub de ISyMCP"]]) {
    const meta = JSON.parse(readFileSync(join(ROOT, `locale/${language}.json`), "utf8")).meta;
    expect(meta.title).toBe(expected);
    // El Host muestra `meta.description` como el texto de la fila: tiene que
    // decir qué hace y qué límite tiene, no repetir el título.
    expect(meta.description).toContain("mcp__isymcp__hub_execute");
  }
  const icon = join(ROOT, manifest.icon);
  expect(icon.endsWith(".svg")).toBe(true);
  expect(statSync(icon).size).toBeLessThan(256 * 1024);
  expect(readFileSync(icon, "utf8")).toContain("<svg");
});

test("el conector se arranca sin depender del PATH ni de la red", () => {
  const bundled = resolveConnector({}, { execPath: "/Harness/deepseek-harness", versions: { electron: "44.7.0" } });
  expect(bundled).toMatchObject({ source: "bundled", command: "/Harness/deepseek-harness" });
  expect(bundled.args[0].endsWith("isymcp-hub-mcp.mjs")).toBe(true);
  // El ejecutable del Harness es Electron: sin la variable abriría una ventana.
  expect(bundled.env.ELECTRON_RUN_AS_NODE).toBe("1");
  // Con un Node normal no hace falta la variable.
  const onNode = resolveConnector({}, { versions: {} });
  expect(onNode.source).toBe("bundled");
  expect(onNode.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
});

test("las alternativas se resuelven en orden y nunca inventan un comando vacío", () => {
  const explicit = resolveConnector({ command: "/opt/isymcp-hub-mcp", args: ["--x"] });
  expect(explicit).toMatchObject({ source: "config", command: "/opt/isymcp-hub-mcp", args: ["--x"] });

  const missing = join(tmpdir(), "no-existe-isymcp-hub-mcp.mjs");
  const withoutBundle = resolveConnector({}, { bundled: missing, path: "" });
  expect(withoutBundle).toMatchObject({ source: "npx", command: "npx" });
  expect(withoutBundle.args.slice(0, 2)).toEqual(["-y", "isymcp-hub-mcp"]);

  const dir = mkdtempSync(join(tmpdir(), "isymcp-path-"));
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, process.platform === "win32" ? "isymcp-hub-mcp.cmd" : "isymcp-hub-mcp");
  writeFileSync(bin, "");
  const onPath = resolveConnector({}, { bundled: missing, path: dir });
  expect(onPath).toMatchObject({ source: "path", command: bin });
});

test("apply registra el servidor en el mcp-manager y se retira con el plugin", () => {
  const calls = [];
  const disposers = [];
  const logs = [];
  const ctx = {
    effect: (factory) => disposers.push(factory()),
    logger: { info: (line) => logs.push(["info", line]), warn: (line) => logs.push(["warn", line]) },
    mcpManager: { register: (serverName, entry) => (calls.push({ serverName, entry }), () => {}) },
  };

  apply(ctx, { serverName: "isymcp", socketPath: "/run/user/1000/isymcp/hub.sock", autostart: false });

  expect(calls).toHaveLength(1);
  expect(calls[0].serverName).toBe("isymcp");
  expect(calls[0].entry).toMatchObject({
    transport: "stdio",
    env: { ISYMCP_HUB_SOCKET: "/run/user/1000/isymcp/hub.sock", ISYMCP_HUB_NO_AUTOSTART: "1" },
    // Un fallo del hub no aborta el Host: se reporta y las tools simplemente no aparecen.
    failOnStartupError: false,
  });
  expect(disposers).toHaveLength(1);
  expect(logs[0][1]).toContain('"isymcp"');

  // Un `serverName` inválido no se registra ni lanza.
  const invalid = { ...ctx, mcpManager: { register: () => expect.unreachable() } };
  apply(invalid, { serverName: "no vale" });
  expect(logs.at(-1)[0]).toBe("warn");

  // Un nombre ya tomado se reporta como advertencia, no como caída.
  const taken = { ...ctx, effect: (factory) => factory(), mcpManager: { register: () => { throw new Error('server "isymcp" is already configured or registered') } } };
  apply(taken, {});
  expect(logs.at(-1)[0]).toBe("warn");
  expect(logs.at(-1)[1]).toContain("already configured");
});
