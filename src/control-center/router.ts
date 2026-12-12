// src/control-center/router.ts — Router API para el ISyMCP Control Center.
import {
  getControlCenterOverview,
  getControlCenterGlossary,
  getControlCenterTasks,
  approveControlCenterTask,
  dispatchControlCenterAction,
  getControlCenterProtocol,
  executeIsyMcpCli,
} from "./service";
import { handleVideoCardApi } from "./video";
import { handleGitHubCardApi } from "./github";
import type { ControlCenterDispatchRequest, CliExecutionRequest } from "./contracts";

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, x-isymcp-token",
};

export async function handleControlCenterApi(
  req: Request,
  url: URL,
  bridgePort = "8791"
): Promise<Response> {
  const path = url.pathname;

  // Manejo de preflight CORS
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (path === "/api/control-center/video/library" || path === "/api/control-center/video/preview") {
    return handleVideoCardApi(req, path.endsWith("/library"));
  }

  if (path === "/api/control-center/github") return handleGitHubCardApi(req);

  // 1. Overview / Health
  if (path === "/api/control-center/overview" && req.method === "GET") {
    const overview = await getControlCenterOverview(bridgePort);
    return Response.json(overview, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...CORS_HEADERS,
      },
    });
  }

  // 2. Glosario / Catálogo de contratos tipados
  if (path === "/api/control-center/glossary" && req.method === "GET") {
    const glossary = getControlCenterGlossary();
    return Response.json(glossary, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...CORS_HEADERS,
      },
    });
  }

  // 3. Tareas persistidas en SQLite WAL
  if (path === "/api/control-center/tasks" && req.method === "GET") {
    const limit = Number(url.searchParams.get("limit") || "50");
    const tasks = getControlCenterTasks(limit);
    return Response.json({ ok: true, tasks }, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...CORS_HEADERS,
      },
    });
  }

  if (path === "/api/control-center/tasks" && req.method === "POST") {
    const { submitOperatorTask } = await import("./operator-service");
    const result = await submitOperatorTask(await req.json().catch(() => null));
    return Response.json(result.data, { status: result.status, headers: CORS_HEADERS });
  }
  if (path === "/api/control-center/agents" && req.method === "GET") {
    const { listConsoles } = await import("../console-registry");
    const { openBridgeMonitorStack } = await import("../remote-monitor");
    const { db, env } = openBridgeMonitorStack();
    try {
      const consoles = listConsoles(db, 100, env).map(c => ({ console_id:c.console_id, name:c.title || c.agent, agent:c.agent, alive:c.alive, state:c.state }));
      return Response.json({ ok:true, consoles }, { headers:CORS_HEADERS });
    } finally { db.close(); }
  }
  if (path === "/api/control-center/diagnostic" && req.method === "GET") {
    const { runDoctor } = await import("../doctor");
    const report = runDoctor();
    return Response.json({ ok: report.ok, checked_at: new Date().toISOString(), checks: report.checks,
      summary: { correct: report.checks.filter(c => c.status === "ok").length, warnings: report.checks.filter(c => c.status === "warn").length, failed: report.errors.length },
    }, { headers: CORS_HEADERS });
  }

  // 4. Aprobación de tareas en AWAITING_APPROVAL (con verificación de workspace)
  if (path === "/api/control-center/tasks/approve" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as
      | { task_id?: unknown; workspace_id?: unknown; confirmation_id?: unknown; operator_grant?: unknown }
      | null;
    const taskId = String(body?.task_id || "").trim();
    if (!taskId) {
      return Response.json({ ok: false, error: "task_id es requerido" }, { status: 400, headers: CORS_HEADERS });
    }
    const expectedWorkspaceId = typeof body?.workspace_id === "string" && body.workspace_id.trim()
      ? body.workspace_id.trim()
      : undefined;
    const result = approveControlCenterTask(taskId, expectedWorkspaceId, process.env, {
      confirmation_id: body?.confirmation_id,
      operator_grant: body?.operator_grant,
    });
    const status = result.requires_confirmation ? 403 : result.ok ? 200 : 400;
    return Response.json(result, { status, headers: CORS_HEADERS });
  }

  // 5. Despacho seguro de acciones (confirmación del operador por canal separado)
  if (path === "/api/control-center/dispatch" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as ControlCenterDispatchRequest | null;
    if (!body || !body.action) {
      return Response.json({ ok: false, error: "action es requerida" }, { status: 400, headers: CORS_HEADERS });
    }
    const result = await dispatchControlCenterAction(
      body.action,
      body.arguments || {},
      { confirmed: body.confirmed === true, confirmation_id: body.confirmation_id, operator_grant: body.operator_grant }
    );
    const status = result.requires_confirmation ? 403 : result.ok ? 200 : 400;
    return Response.json(result, { status, headers: CORS_HEADERS });
  }

  // 6. Ejecución directa de comandos CLI de isymcp (confirmación del operador por canal separado)
  if (path === "/api/control-center/cli" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as CliExecutionRequest | null;
    if (!body || !body.command) {
      return Response.json({ ok: false, error: "command es requerido" }, { status: 400, headers: CORS_HEADERS });
    }
    const result = await executeIsyMcpCli(
      body.command,
      body.args || [],
      {
        confirmed: body.confirmed === true,
        confirmation_id: body.confirmation_id,
        operator_grant: body.operator_grant,
        cwd: body.cwd,
        timeoutMs: body.timeoutMs,
      }
    );
    const status = result.requires_confirmation ? 403 : result.ok ? 200 : 500;
    return Response.json(result, {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...CORS_HEADERS,
      },
    });
  }

  // 7. Protocolo de agentes
  if (path === "/api/control-center/protocol" && req.method === "GET") {
    const md = getControlCenterProtocol();
    return new Response(md, {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "cache-control": "no-store",
        ...CORS_HEADERS,
      },
    });
  }

  return Response.json(
    { error: { type: "not_found", message: `Ruta desconocida: ${path}` } },
    { status: 404, headers: CORS_HEADERS }
  );
}
