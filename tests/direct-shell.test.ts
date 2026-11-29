// tests/direct-shell.test.ts — `isymcp sh`: prompt directo sobre el host.
//
// El conector de ChatGPT se desincroniza (tools que llegan y tools que no), pero
// el shell local no depende de nada de eso: ni sandbox, ni turn_token, ni tunel.
// Esta prueba fija ese contrato: lineas en stdin, salida real, cwd persistente.
import { describe, expect, it } from "bun:test";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "isymcp.ts");

// La puerta host_shell caduca sola en la maquina real; la prueba fija su propia
// concesion por entorno para no depender del estado del operador ese dia.
const ENV = { ...process.env, ISYMCP_ALLOW_HOST_SHELL: "1" };

function runSh(stdin: string) {
  const r = Bun.spawnSync([process.execPath, "run", CLI, "sh"], {
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    cwd: join(import.meta.dir, ".."),
    env: ENV,
  });
  return {
    code: r.exitCode,
    out: `${r.stdout.toString()}${r.stderr.toString()}`,
  };
}

describe("isymcp sh (shell directo)", () => {
  it("SH-01: ejecuta lineas y devuelve la salida real", () => {
    const r = runSh("echo DIRECTO_OK\n");
    expect(r.out).toContain("DIRECTO_OK");
    expect(r.out).toContain("shell directo (host)");
  }, 20_000);

  it("SH-02: `cd` persiste entre lineas", () => {
    const r = runSh("cd /tmp\npwd\n");
    expect(r.out).toContain("/tmp");
  }, 20_000);

  it("SH-03: un comando que falla marca exit y no corta el prompt", () => {
    const r = runSh("false\necho SIGUE\n");
    expect(r.out).toContain("[exit 1]");
    expect(r.out).toContain("SIGUE");
  }, 20_000);

  it("SH-05: `isymcp shell` es el mismo shell directo que `exec`", () => {
    const r = Bun.spawnSync([process.execPath, "run", CLI, "shell", "echo ALIAS_OK"], {
      stdout: "pipe",
      stderr: "pipe",
      cwd: join(import.meta.dir, ".."),
      env: ENV,
    });
    expect(r.stdout.toString()).toContain("ALIAS_OK");
  }, 20_000);

  it("SH-06: `isymcp shell` sin argumentos abre el prompt", () => {
    const r = Bun.spawnSync([process.execPath, "run", CLI, "shell"], {
      stdin: new TextEncoder().encode("echo PROMPT_ALIAS\n"),
      stdout: "pipe",
      stderr: "pipe",
      cwd: join(import.meta.dir, ".."),
      env: ENV,
    });
    const out = `${r.stdout.toString()}${r.stderr.toString()}`;
    expect(out).toContain("shell directo (host)");
    expect(out).toContain("PROMPT_ALIAS");
  }, 20_000);

  it("SH-07: `isymcp shell exec` sigue siendo el wizard de sandbox", () => {
    const r = Bun.spawnSync([process.execPath, "run", CLI, "shell", "exec", "--help"], {
      stdout: "pipe",
      stderr: "pipe",
      cwd: join(import.meta.dir, ".."),
      env: ENV,
    });
    const out = `${r.stdout.toString()}${r.stderr.toString()}`;
    expect(out).toContain("setup guiado");
    expect(out).not.toContain("shell directo (host)");
  }, 20_000);

  it("SH-04: la ayuda documenta el prompt y el camino sin conector", () => {
    const r = Bun.spawnSync([process.execPath, "run", CLI, "exec", "--help"], {
      stdin: new TextEncoder().encode(""),
      stdout: "pipe",
      stderr: "pipe",
      cwd: join(import.meta.dir, ".."),
      env: ENV,
    });
    const out = `${r.stdout.toString()}${r.stderr.toString()}`;
    expect(out).toContain("isymcp sh");
    expect(out).toContain("sin sandbox, sin token, sin tunel");
  }, 20_000);
});
