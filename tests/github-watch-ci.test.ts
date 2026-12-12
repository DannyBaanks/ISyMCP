import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMonitorDatabase, LeaseAuthority, QueueService, MonitorRemoteTransport, hmacHex } from "../src/remote-monitor";
import { deliverCiAlert } from "../src/github/cli";
import { bridgeAuthHeaders } from "../src/local-guard";

describe("GitHub CI Alerts & Monitor Reactive Wake-up", () => {
  let tempDir: string;
  let dbPath: string;
  let previousToken: string | undefined;
  const token = "isymcp-monitor-test-token";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "isymcp-alert-test-"));
    dbPath = join(tempDir, "monitor.sqlite");
    previousToken = process.env.CODEX_WEB_HTTP_TOKEN;
    process.env.CODEX_WEB_HTTP_TOKEN = token;
  });

  afterEach(() => {
    if (previousToken === undefined) delete process.env.CODEX_WEB_HTTP_TOKEN;
    else process.env.CODEX_WEB_HTTP_TOKEN = previousToken;
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  test("QueueService.submitAlertTask inserts a READY task with action metadata", () => {
    const db = openMonitorDatabase(dbPath);
    try {
      const authority = new LeaseAuthority(db, { ownerSecret: "test-owner-secret-12345678" });
      const queue = new QueueService(db, authority);

      const alert = queue.submitAlertTask({
        source: "github",
        event: "workflow_run",
        title: "GitHub CI [CI]",
        summary: "Run #42423283755 on main finished: SUCCESS",
        metadata: { run_id: "42423283755", conclusion: "success" },
      });

      expect(alert.accepted).toBe(true);
      expect(alert.state).toBe("SUCCEEDED");
      expect(alert.task_id).toMatch(/^alert-[a-f0-9]{16}$/);

      const row = db.query("SELECT * FROM tasks WHERE task_id = ?").get(alert.task_id) as any;
      expect(row).not.toBeNull();
      expect(row.kind).toBe("system_alert");
      expect(row.state).toBe("SUCCEEDED");
      expect(row.description).toContain("[ALERT:GITHUB] GitHub CI [CI]");

      const actions = JSON.parse(row.requested_actions_json);
      expect(actions[0].action).toBe("notify");
      expect(actions[0].metadata.conclusion).toBe("success");
    } finally {
      db.close();
    }
  }, 15000);

  test("MonitorRemoteTransport handles POST /isymcp/monitor/alert", async () => {
    const db = openMonitorDatabase(dbPath);
    try {
      const authority = new LeaseAuthority(db, { ownerSecret: "test-owner-secret-12345678" });
      const queue = new QueueService(db, authority);
      const transport = new MonitorRemoteTransport(queue, authority);

      const request = (headers: Record<string, string>) => new Request("http://127.0.0.1:8799/isymcp/monitor/alert", {
        method: "POST",
        headers,
        body: JSON.stringify({
          source: "github",
          title: "PR #58 Passed",
          summary: "All 766 tests green",
          metadata: { pr: 58 },
        }),
      });

      const headers = { "Content-Type": "application/json" };
      expect((await transport.handleHttpRequest(request(headers))).status).toBe(401);
      expect(db.query("SELECT count(*) AS total FROM tasks").get()).toEqual({ total: 0 });
      const res = await transport.handleHttpRequest(request(bridgeAuthHeaders(headers)));
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.accepted).toBe(true);
      expect(data.state).toBe("SUCCEEDED");
    } finally {
      db.close();
    }
  }, 15000);

  test("MonitorRemoteTransport handles raw GitHub webhook workflow_run event", async () => {
    const db = openMonitorDatabase(dbPath);
    try {
      const authority = new LeaseAuthority(db, { ownerSecret: "test-owner-secret-12345678" });
      const queue = new QueueService(db, authority);
      const secret = "isymcp-test-webhook-secret";
      const transport = new MonitorRemoteTransport(queue, authority, secret);

      const webhookBody = {
        action: "completed",
        workflow_run: {
          id: 42423283755,
          name: "CI",
          status: "completed",
          conclusion: "success",
          head_branch: "feat/universal-media-links",
          html_url: "https://github.com/DannyBaanks/chatgpt-http-mcp/actions/runs/42423283755",
        },
        repository: {
          full_name: "DannyBaanks/chatgpt-http-mcp",
        },
      };

      // Record a signature over the actual bytes, including indentation and Unicode.
      const body = JSON.stringify({ ...webhookBody, description: "Prueba de CI" }, null, 2);
      const signature = `sha256=${hmacHex(secret, body)}`;
      const request = (raw: string, authorization?: string) => new Request("http://127.0.0.1:8799/isymcp/monitor/webhook/github", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-github-event": "workflow_run",
          ...(authorization ? { "x-hub-signature-256": authorization } : {}),
        },
        body: raw,
      });

      const disabled = new MonitorRemoteTransport(queue, authority);
      expect((await disabled.handleHttpRequest(request(body, signature))).status).toBe(503);
      expect((await transport.handleHttpRequest(request(body))).status).toBe(401);
      expect((await transport.handleHttpRequest(request(body + "\n", signature))).status).toBe(401);
      expect(db.query("SELECT count(*) AS total FROM tasks").get()).toEqual({ total: 0 });
      const res = await transport.handleHttpRequest(request(body, signature));
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.accepted).toBe(true);
      expect(data.task_id).toBeDefined();

      const row = db.query("SELECT * FROM tasks WHERE task_id = ?").get(data.task_id) as any;
      expect(row.description).toContain("DannyBaanks/chatgpt-http-mcp");
      expect(row.description).toContain("success");
    } finally {
      db.close();
    }
  }, 15000);

  test("el publicador de watch-ci exige que el monitor confirme la entrega", async () => {
    let authenticationReceived = false;
    let accepted = false;
    let status = 403;
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(req) {
        authenticationReceived = req.headers.get("x-isymcp-token") === token;
        return Response.json({ accepted }, { status });
      },
    });
    try {
      const alert = { title: "CI de prueba", summary: "completado" };
      await expect(deliverCiAlert(String(server.port), alert)).rejects.toThrow("HTTP 403");
      expect(authenticationReceived).toBe(true);
      status = 200;
      await expect(deliverCiAlert(String(server.port), alert)).rejects.toThrow("no confirmó");
      accepted = true;
      await expect(deliverCiAlert(String(server.port), alert)).resolves.toBeUndefined();
    } finally {
      server.stop(true);
    }
  });
});
