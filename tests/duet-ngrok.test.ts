// tests/duet-ngrok.test.ts — `isymcp duet tunnel ngrok` con ngrok/cloudflared falsos: ni cuenta ni Internet.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseNgrokLog } from "../src/cli/commands/duet";

const CLI = join(import.meta.dir, "..", "src", "isymcp.ts");

describe("log de ngrok", () => {
  it("DN-01: distingue URL, dirección ocupada y error", () => {
    expect(parseNgrokLog('t=1 lvl=info msg="started tunnel" obj=tunnels addr=http://localhost:8733 url=https://a-b.ngrok-free.dev\n'))
      .toEqual({ url: "https://a-b.ngrok-free.dev" });
    expect(parseNgrokLog("ERROR:  failed to start tunnel: The endpoint 'https://a-b.ngrok-free.dev' is already online. Either\nERROR:  ERR_NGROK_334\n"))
      .toEqual({ busy: "https://a-b.ngrok-free.dev" });
    expect(parseNgrokLog("ERROR:  authentication failed: falta authtoken\nERROR:\nERROR:  ERR_NGROK_4018\n"))
      .toEqual({ error: "authentication failed: falta authtoken (ERR_NGROK_4018)" });
    expect(parseNgrokLog("t=1 lvl=info msg=starting\n")).toEqual({});
  });
});

describe.skipIf(process.platform !== "linux")("isymcp duet tunnel", () => {
  let dir: string, state: string, duet: ReturnType<typeof Bun.serve>, edge: ReturnType<typeof Bun.serve>;
  let edgeStatus: number;

  const fake = (name: string, body: string) => {
    writeFileSync(join(dir, "bin", name), `#!/bin/bash\necho "$@" >> "${dir}/${name}.args"\n${body}\n`);
    chmodSync(join(dir, "bin", name), 0o755);
  };
  const hold = "trap 'exit 0' TERM; while :; do sleep 0.1; done";
  const args = (name: string) => (existsSync(join(dir, `${name}.args`)) ? readFileSync(join(dir, `${name}.args`), "utf8").trim().split("\n") : []);
  const conf = () => JSON.parse(readFileSync(join(state, "tunnel.json"), "utf8"));
  const alive = (file: string) => {
    try { process.kill(Number(readFileSync(join(state, file), "utf8")), 0); return true; } catch { return false; }
  };
  // Asíncrono: los servidores falsos viven en este proceso.
  async function cli(...a: string[]) {
    const p = Bun.spawn([process.execPath, "run", CLI, "duet", ...a], {
      env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, ISYMCP_DUET_STATE: state, ISYMCP_DUET_PORT: String(duet.port) },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out: out + err };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "duet-ngrok-"));
    state = join(dir, "state");
    mkdirSync(join(dir, "bin"));
    mkdirSync(state);
    edgeStatus = 401;
    const unauthorized = '{"error":"unauthorized"}';
    duet = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(unauthorized, { status: 401 }) });
    edge = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(edgeStatus === 401 ? unauthorized : "bienvenida", { status: edgeStatus }) });
    fake("cloudflared", `echo "INF https://uno-dos.trycloudflare.com"; ${hold}`);
    fake("ngrok", `echo 't=1 msg="started tunnel" url=http://127.0.0.1:${edge.port}'; ${hold}`);
  });
  afterEach(async () => {
    await cli("stop");
    duet.stop(true);
    edge.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }, 20000);

  it("DN-02: sin túnel abierto solo guarda la elección; por defecto es cloudflare", async () => {
    expect((await cli("tunnel")).out).toContain("proveedor: cloudflare");
    expect((await cli("tunnel", "ngrok")).code).toBe(0);
    expect(conf().provider).toBe("ngrok");
    expect(statSync(join(state, "tunnel.json")).mode & 0o777).toBe(0o600);
    expect(args("ngrok")).toEqual([]);
    expect((await cli("tunnel", "otro")).code).toBe(2);
  }, 30000);

  it("DN-03: usa ngrok sin inspector, conserva la URL y stop lo cierra", async () => {
    await cli("tunnel", "ngrok");
    const url = `http://127.0.0.1:${edge.port}/mcp`;
    const first = await cli("yolo", "on");
    expect(first.out).toContain(url);
    expect(first.out).toContain("NUEVA");
    expect(args("ngrok")[0]).toContain("--inspect=false");
    expect(args("cloudflared")).toEqual([]);
    expect((await cli("yolo", "on")).out).toContain("misma URL");
    expect(args("ngrok")).toHaveLength(1); // reutiliza el proceso
    expect((await cli("status")).out).toContain(`${url} (ngrok`);
    await cli("stop");
    expect(alive("ngrok.pid")).toBe(false);
    expect((await cli("status")).out).toContain("caído (ngrok)");
    expect((await cli("yolo", "on")).out).toContain("misma URL"); // tras reiniciar el túnel
  }, 60000);

  it("DN-04: con Cloud Endpoint entra por default.internal y publica la dirección real", async () => {
    fake("ngrok", `if [[ "$*" == *default.internal* ]]; then echo 'msg="started tunnel" url=https://default.internal'; ${hold}; fi
echo "ERROR:  failed to start tunnel: The endpoint 'http://127.0.0.1:${edge.port}' is already online. Either"; echo "ERROR:  ERR_NGROK_334"; exit 1`);
    await cli("tunnel", "ngrok");
    const r = await cli("yolo", "on");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`http://127.0.0.1:${edge.port}/mcp`);
    expect(r.out).not.toContain("default.internal");
    expect(args("ngrok")).toHaveLength(2);
  }, 30000);

  it("DN-05: cambiar en caliente abre el nuevo y cierra el anterior", async () => {
    await cli("yolo", "on");
    expect(alive("cloudflared.pid")).toBe(true);
    expect((await cli("tunnel", "ngrok")).code).toBe(0);
    expect(alive("cloudflared.pid")).toBe(false);
    expect(alive("ngrok.pid")).toBe(true);
    expect((await cli("tunnel", "cloudflare")).out).toContain("uno-dos.trycloudflare.com");
    expect(alive("ngrok.pid")).toBe(false);
  }, 60000);

  it("DN-06: si nadie responde como Duet, falla, no deja ngrok abierto y conserva el túnel anterior", async () => {
    await cli("yolo", "on");
    edgeStatus = 200;
    const r = await cli("tunnel", "ngrok");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("Duet no responde");
    expect(alive("ngrok.pid")).toBe(false);
    expect(alive("cloudflared.pid")).toBe(true);
    expect((await cli("tunnel")).out).toContain("proveedor: cloudflare");
  }, 60000);

  it("DN-07: explica el error de ngrok (p. ej. falta authtoken) y no enciende YOLO", async () => {
    fake("ngrok", `echo "ERROR:  authentication failed"; echo "ERROR:  ERR_NGROK_4018"; exit 1`);
    await cli("tunnel", "ngrok");
    const r = await cli("yolo", "on");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("ERR_NGROK_4018");
    expect(existsSync(join(state, "yolo.json"))).toBe(false);
  }, 30000);
});
