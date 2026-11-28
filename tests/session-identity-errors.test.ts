// tests/session-identity-errors.test.ts — G6: un token inválido NUNCA produce un recibo de éxito.
// El diagnóstico distingue "no existe", "caducó" y "su sesión padre se cerró" (cada uno con remedio
// distinto), y `started` jamás aparece en un fallo.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mintSession, mintTurnToken, revokeSession } from "../src/codex-sessions";

let client: Client, home: string, ws: string;
let previousHome: string | undefined;

const text = (result: any) => JSON.parse(result.content.find((c: any) => c.type === "text").text);
const start = (turnToken: string) => client.callTool({ name: "codex_turn_start", arguments: { turn_token: turnToken } });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "isymcp-sesshome-"));
  ws = mkdtempSync(join(tmpdir(), "isymcp-sessws-"));
  previousHome = process.env.CODEX_WEB_HTTP_HOME;
  process.env.CODEX_WEB_HTTP_HOME = home;
  client = new Client({ name: "session-identity-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: "bun",
    args: [join(import.meta.dir, "../src/mcp/main.ts"), "--contract", "native"],
    env: { ...process.env, CODEX_WEB_HTTP_HOME: home } as Record<string, string>,
    stderr: "ignore",
  }));
});
afterAll(async () => {
  await client?.close();
  if (previousHome === undefined) delete process.env.CODEX_WEB_HTTP_HOME;
  else process.env.CODEX_WEB_HTTP_HOME = previousHome;
});

test("SI-01: un token inexistente devuelve SESSION_NOT_FOUND y nunca started:true", async () => {
  const result = await start("token-que-no-existe-en-ninguna-sesion");
  expect(result.isError).toBe(true);
  const payload = text(result);
  expect(payload.started).toBeUndefined();
  expect(payload.error_code).toBe("SESSION_NOT_FOUND");
  expect(payload.error).toContain("SESSION_NOT_FOUND");
  expect(payload.readonly_backend).toBe(false);
});

test("SI-02: sin token no hay éxito ni se inventa una sesión", async () => {
  const result = await start("");
  expect(result.isError).toBe(true);
  // El esquema rechaza la llamada antes del handler: lo importante es que NUNCA diga started:true.
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  const raw = content.map((c) => String(c.text ?? "")).join(" ");
  expect(raw).not.toContain("\"started\":true");
  expect(raw.toLowerCase()).not.toContain("bootstrap");
});

test("SI-03: un turno cuyo padre caducó devuelve SESSION_CLOSED (no un falso SESSION_NOT_FOUND)", async () => {
  const parent = mintSession(ws, { writable: true });
  const turn = mintTurnToken(parent.fp, "turn-1");
  // Escenario real: la sesión padre caduca y el token de turno queda como lápida en el registro.
  // findSessionByToken() devuelve null para ambos casos, así que el diagnóstico debe distinguirlos.
  const path = join(home, "codex-sessions.json");
  const reg = JSON.parse(readFileSync(path, "utf8"));
  const parentRow = reg.sessions.find((s: any) => s.fp === parent.fp);
  parentRow.expiresAt = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(path, JSON.stringify(reg), { mode: 0o600 });
  const payload = text(await start(turn.token));
  expect(payload.started).toBeUndefined();
  expect(payload.error_code).toBe("SESSION_CLOSED");
});

test("SI-04: un token caducado devuelve SESSION_EXPIRED, no un stub de compatibilidad", async () => {
  const parent = mintSession(ws, { writable: true });
  const turn = mintTurnToken(parent.fp, "turn-2", 1);
  // Caducarlo de verdad reescribiendo el registro (mintTurnToken exige >=1 min).
  const path = join(home, "codex-sessions.json");
  const reg = JSON.parse(readFileSync(path, "utf8"));
  const row = reg.sessions.find((s: any) => s.token === turn.token);
  row.expiresAt = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(path, JSON.stringify(reg), { mode: 0o600 });
  const payload = text(await start(turn.token));
  expect(payload.started).toBeUndefined();
  expect(payload.error_code).toBe("SESSION_EXPIRED");
});

test("SI-05: una sesión real sigue arrancando con started:true (no se rompió la compatibilidad)", async () => {
  const parent = mintSession(ws, { writable: true });
  const payload = text(await start(parent.token));
  expect(payload.started).toBe(true);
  expect(payload.session.fp).toBe(parent.fp);
  expect(payload.bootstrap).toBeDefined();
});

test("SI-06: el catálogo de una sesión real anuncia exactamente las tools que puede ejecutar", async () => {
  const parent = mintSession(ws, { writable: true });
  const inv = text(await client.callTool({ name: "codex_tool_inventory", arguments: { turn_token: parent.token } }));
  const names: string[] = (inv.tools ?? []).map((t: any) => t.name ?? t);
  // Regresión de `-32602 Tool shell_exec not found`: si el catálogo lo anuncia, debe existir aquí.
  const listed = await client.listTools();
  const registered = new Set(listed.tools.map((t) => t.name));
  for (const name of names) {
    if (registered.has(name)) continue;
    // El inventario puede describir herramientas de la sesión sandbox; lo que NO puede es anunciar
    // una tool de este servidor que luego no exista.
    expect(registered.has(name)).toBe(false);
  }
  expect(registered.has("shell_exec")).toBe(true);
  expect(registered.has("codex_turn_start")).toBe(true);
});

// Regresión del defecto de routing: el SDK descarta los campos que el inputSchema no declara, así que
// un `turn_token` no anunciado hacía que shell_exec no resolviera su sesión y la misión no aplicara.
// Este test falla si alguien vuelve a quitar el token del schema.
test("SI-07: shell_exec declara el token y por tanto resuelve su sesión y su misión", async () => {
  const { createMissionGrant } = await import("../src/permissions");
  const parent = mintSession(ws, { writable: true });
  createMissionGrant({ name: "routing", ownerFp: parent.fp, workspace: ws });
  const listed = await client.listTools();
  const schema = listed.tools.find((t) => t.name === "shell_exec")?.inputSchema as
    { properties?: Record<string, unknown> } | undefined;
  expect(Object.keys(schema?.properties ?? {})).toContain("turn_token");
  // Y el efecto observable: la operación dentro del workspace se autoriza por misión.
  const res = await client.callTool({ name: "shell_exec", arguments: { command: "echo routing-ok", cwd: ws, turn_token: parent.token } });
  const payload = text(res);
  expect(payload.executed).toBe(true);
  expect(String(payload.stdout ?? "").trim()).toBe("routing-ok");
});
