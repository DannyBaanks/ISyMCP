// G8b — atribución de la traza compartida.
//
// Varios backends MCP del mismo bridge escriben el MISMO `mcp-trace.log`. Sin
// PID no se puede saber cuál atendió una llamada (diagnóstico 2026-11-29: 6
// procesos vivos escribiendo el mismo JSONL y ninguna forma de distinguirlos).
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendTrace } from "../src/tool-trace";

const events = (path: string) =>
  readFileSync(path, "utf8").trim().split("\n").map((line) => {
    // Formato: "<iso> <evento> <json>"
    const match = /^(\S+) (\S+) (.+)$/.exec(line);
    if (!match) throw new Error(`línea de traza inesperada: ${line}`);
    return { event: match[2], ...JSON.parse(match[3]!) };
  });

test("TT-PID-01: cada línea de traza lleva el PID del proceso que la escribió", () => {
  const path = join(mkdtempSync(join(tmpdir(), "isymcp-tracepid-")), "trace.log");
  appendTrace("call", { tool: "shell_exec", call_id: "demo-1" }, path);
  appendTrace("tool.result", { tool: "shell_exec", call_id: "demo-1", ok: true }, path);
  const [call, result] = events(path);
  expect(call.pid).toBe(process.pid);
  expect(result.pid).toBe(process.pid);
  expect(call.tool).toBe("shell_exec");
});
