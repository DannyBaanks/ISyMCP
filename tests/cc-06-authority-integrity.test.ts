// tests/cc-06-authority-integrity.test.ts — Suite de Integridad de Autoridad (Misión CC-06 acordada con GPT-6).
//
// 2026-12-02: el protocolo cambió. Antes el 403 devolvía un OperatorGrant firmado
// al mismo cliente que pedía la acción (autoaprobación). Ahora el solicitante solo
// recibe una SOLICITUD (confirmation_id); el operador aprueba por canal separado
// (`isymcp allow confirm <id>`, TTY) y la aprobación es de un solo uso y está
// atada a (tipo, acción, payload exacto). Aquí el canal del operador se simula
// llamando a decideOperatorConfirmation, igual que hace la CLI.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dispatchControlCenterAction,
  executeIsyMcpCli,
  approveControlCenterTask,
  getControlCenterOverview,
  getControlCenterTasks,
} from "../src/control-center/service";
import { handleControlCenterApi } from "../src/control-center/router";
import {
  decideOperatorConfirmation,
  getOperatorConfirmation,
} from "../src/control-center/operator-confirm";
import { openBridgeMonitorStack } from "../src/remote-monitor";

let testEnv: Record<string, string>;
const savedEnv: Record<string, string | undefined> = {};
const ISOLATED_KEYS = ["CODEX_WEB_HTTP_HOME", "CODEX_WEB_HTTP_MONITOR_DB"] as const;

beforeAll(() => {
  const home = mkdtempSync(join(tmpdir(), "isymcp-cc06-test-"));
  testEnv = {
    ...process.env,
    CODEX_WEB_HTTP_HOME: home,
    CODEX_WEB_HTTP_MONITOR_DB: join(home, "remote-monitor.sqlite"),
  } as Record<string, string>;
  // El router HTTP lee process.env: aislarlo también para no tocar el monitor real.
  for (const k of ISOLATED_KEYS) {
    savedEnv[k] = process.env[k];
    process.env[k] = testEnv[k];
  }
});

afterAll(() => {
  for (const k of ISOLATED_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

/** Simula el canal del operador (lo que hace `isymcp allow confirm|deny`). */
function operator(id: string, decision: "approve" | "deny" = "approve", env = testEnv) {
  const stack = openBridgeMonitorStack(env);
  try {
    return decideOperatorConfirmation(stack, id, decision, "test-operator");
  } finally {
    stack.db.close();
  }
}

function noGrantLeak(obj: unknown) {
  const s = JSON.stringify(obj);
  expect(s).not.toContain("operator_grant");
  expect(s).not.toContain("owner_grant");
  expect(s).not.toContain("signature");
  expect(s).not.toMatch(/"og-[0-9a-f]{16}"/);
}

describe("CC-06 Authority Integrity — Confirmación de operador por canal separado", () => {
  describe("Fase 1: el solicitante no puede autoaprobarse", () => {
    test("AUTH-01: confirmed:true sin aprobación es BLOQUEADO y el 403 NO trae ningún grant", async () => {
      const resAction = await dispatchControlCenterAction("shell.exec", { command: "echo hacked" }, { confirmed: true }, testEnv);
      expect(resAction.ok).toBe(false);
      expect(resAction.requires_confirmation).toBe(true);
      expect(resAction.confirmation?.confirmation_id).toMatch(/^oc-[0-9a-f]{16}$/);
      expect(resAction.confirmation?.approve_command).toContain("isymcp allow confirm");
      noGrantLeak(resAction);

      const resCli = await executeIsyMcpCli("exec", ["echo hacked"], { confirmed: true }, testEnv);
      expect(resCli.ok).toBe(false);
      expect(resCli.requires_confirmation).toBe(true);
      expect(resCli.confirmation?.confirmation_id).toBeDefined();
      noGrantLeak(resCli);
    });

    test("AUTH-02: [regresión del defecto] reenviar con la solicitud SIN aprobación del operador es DENY", async () => {
      const challenge = await dispatchControlCenterAction("shell.exec", { command: "echo self_approve" }, {}, testEnv);
      const id = challenge.confirmation!.confirmation_id;
      const res = await dispatchControlCenterAction("shell.exec", { command: "echo self_approve" }, { confirmation_id: id }, testEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("confirmation_pending_operator");
      expect(getOperatorConfirmation(openBridgeMonitorStack(testEnv), id)?.state).toBe("PENDING");
    });

    test("AUTH-02b: un owner_grant enviado por el solicitante (aunque esté bien firmado) es DENY", async () => {
      const stack = openBridgeMonitorStack(testEnv);
      let legit: unknown;
      try {
        legit = stack.authority.mintOwnerGrant({ owner_id: "operator_local", scopes: ["operator:confirm"], ttlSeconds: 60 });
      } finally {
        stack.db.close();
      }
      const res = await dispatchControlCenterAction("shell.exec", { command: "echo legacy" }, { operator_grant: legit }, testEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("operator_grant_from_requester_not_accepted");
      const resCli = await executeIsyMcpCli("down", [], { operator_grant: legit }, testEnv);
      expect(resCli.ok).toBe(false);
      expect(resCli.error).toContain("operator_grant_from_requester_not_accepted");
    });

    test("AUTH-02c: confirmation_id malformado o inexistente es DENY", async () => {
      const r1 = await dispatchControlCenterAction("shell.exec", { command: "echo x" }, { confirmation_id: "../etc" }, testEnv);
      expect(r1.error).toContain("confirmation_id_malformed");
      const r2 = await dispatchControlCenterAction("shell.exec", { command: "echo x" }, { confirmation_id: "oc-0000000000000000" }, testEnv);
      expect(r2.error).toContain("confirmation_not_found");
    });
  });

  describe("Fase 2: la aprobación es de un solo uso y está atada al payload", () => {
    test("AUTH-03: aprobada → ejecuta una vez; replay → DENY replay_detected", async () => {
      const ch = await dispatchControlCenterAction("shell.exec", { command: "echo cc06_replay_test" }, {}, testEnv);
      const id = ch.confirmation!.confirmation_id;
      expect(operator(id).state).toBe("APPROVED");

      const res1 = await dispatchControlCenterAction("shell.exec", { command: "echo cc06_replay_test" }, { confirmation_id: id }, testEnv);
      expect(res1.ok).toBe(true);
      expect(String((res1.result as any)?.stdout || "")).toContain("cc06_replay_test");

      const res2 = await dispatchControlCenterAction("shell.exec", { command: "echo cc06_replay_test" }, { confirmation_id: id }, testEnv);
      expect(res2.ok).toBe(false);
      expect(res2.error).toContain("replay_detected");
    }, 30000);

    test("AUTH-03b: cambiar el payload después de aprobar es DENY y no consume la aprobación", async () => {
      const ch = await dispatchControlCenterAction("shell.exec", { command: "echo approved_payload" }, {}, testEnv);
      const id = ch.confirmation!.confirmation_id;
      operator(id);
      const swapped = await dispatchControlCenterAction("shell.exec", { command: "echo SWAPPED" }, { confirmation_id: id }, testEnv);
      expect(swapped.ok).toBe(false);
      expect(swapped.error).toContain("confirmation_payload_mismatch");
      // Otra acción peligrosa (cruce de tipo/acción) con el mismo id: DENY
      const cross = await executeIsyMcpCli("down", [], { confirmation_id: id }, testEnv);
      expect(cross.ok).toBe(false);
      expect(cross.error).toContain("confirmation_payload_mismatch");
      // El payload aprobado sigue funcionando
      const ok = await dispatchControlCenterAction("shell.exec", { command: "echo approved_payload" }, { confirmation_id: id }, testEnv);
      expect(ok.ok).toBe(true);
    }, 30000);

    test("AUTH-04: aprobación caducada es DENY", async () => {
      const ch = await dispatchControlCenterAction("shell.exec", { command: "echo expired" }, {}, testEnv);
      const id = ch.confirmation!.confirmation_id;
      operator(id);
      const stack = openBridgeMonitorStack(testEnv);
      try {
        stack.db.query("UPDATE operator_confirmations SET expires_at = ? WHERE confirmation_id = ?").run(Date.now() - 1000, id);
      } finally {
        stack.db.close();
      }
      const res = await dispatchControlCenterAction("shell.exec", { command: "echo expired" }, { confirmation_id: id }, testEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("confirmation_expired");
    });

    test("AUTH-04b: [control del verificador] editar la fila aprobada sin la clave rompe la firma", async () => {
      const chA = await dispatchControlCenterAction("shell.exec", { command: "echo A" }, {}, testEnv);
      const chB = await dispatchControlCenterAction("shell.exec", { command: "echo B_evil" }, {}, testEnv);
      const idA = chA.confirmation!.confirmation_id;
      operator(idA);
      // Un atacante con acceso a la BD pero sin la clave intenta re-apuntar la aprobación de A al payload B.
      const stack = openBridgeMonitorStack(testEnv);
      try {
        stack.db.query("UPDATE operator_confirmations SET payload_sha256 = ? WHERE confirmation_id = ?").run(chB.confirmation!.payload_sha256, idA);
      } finally {
        stack.db.close();
      }
      const res = await dispatchControlCenterAction("shell.exec", { command: "echo B_evil" }, { confirmation_id: idA }, testEnv);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("confirmation_invalid_signature");
    });

    test("AUTH-04c: denegada por el operador es DENY y no se puede aprobar después", async () => {
      const ch = await dispatchControlCenterAction("shell.exec", { command: "echo denied" }, {}, testEnv);
      const id = ch.confirmation!.confirmation_id;
      expect(operator(id, "deny").state).toBe("DENIED");
      const res = await dispatchControlCenterAction("shell.exec", { command: "echo denied" }, { confirmation_id: id }, testEnv);
      expect(res.error).toContain("confirmation_denied_by_operator");
      expect(() => operator(id)).toThrow("confirmation_not_pending");
    });
  });

  describe("Fase 3: aprobación de tareas desde el panel", () => {
    test("AUTH-05: sin canal del operador no se aprueba; workspace cruzado sigue siendo DENY", async () => {
      const auth5Home = mkdtempSync(join(tmpdir(), "isymcp-auth5-"));
      const auth5Env = {
        ...testEnv,
        CODEX_WEB_HTTP_HOME: auth5Home,
        CODEX_WEB_HTTP_MONITOR_DB: join(auth5Home, "monitor.sqlite"),
      };
      const { db, authority } = openBridgeMonitorStack(auth5Env);
      const taskId = `task-test-ws-${Date.now()}`;
      try {
        const ogWs = authority.mintOwnerGrant({ owner_id: "local_owner", scopes: ["workspace:register"] });
        authority.registerWorkspace(ogWs, { workspace_id: "workspace-alfa", root_path: process.cwd() });
        const ogMint = authority.mintOwnerGrant({ owner_id: "local_owner", scopes: ["lease:mint"] });
        const lease = authority.mintQueueLease(ogMint, {
          workspace_id: "workspace-alfa",
          scopes: ["queue:submit", "queue:status"],
          ttlSeconds: 3600,
        });
        const now = Date.now();
        db.query(`
          INSERT INTO tasks (
            task_id, operation_id, idempotency_key, goal_id, conversation_ref,
            lease_id, workspace_id, kind, description, requested_actions_json,
            idempotent, state, reason, attempt_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          taskId, "op-test-1", `idemp-${Date.now()}`, "goal-1", "ref-1",
          lease.lease_id, "workspace-alfa", "diagnostics", "Test task confinada", "[\"tests:run\"]",
          1, "AWAITING_APPROVAL", "pending_review", 0, now, now
        );
      } finally {
        db.close();
      }

      // Sin confirmación: solo solicitud
      const pending = approveControlCenterTask(taskId, "workspace-alfa", auth5Env);
      expect(pending.ok).toBe(false);
      expect(pending.requires_confirmation).toBe(true);
      noGrantLeak(pending);

      // Workspace cruzado, aunque el operador apruebe esa solicitud -> workspace_mismatch
      const chBeta = approveControlCenterTask(taskId, "workspace-beta", auth5Env);
      operator(chBeta.confirmation!.confirmation_id, "approve", auth5Env);
      const res = approveControlCenterTask(taskId, "workspace-beta", auth5Env, { confirmation_id: chBeta.confirmation!.confirmation_id });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("DENY: workspace_mismatch");

      // Aprobación de alfa usada para OTRA tarea -> mismatch
      const chAlfa = approveControlCenterTask(taskId, "workspace-alfa", auth5Env);
      const idAlfa = chAlfa.confirmation!.confirmation_id;
      operator(idAlfa, "approve", auth5Env);
      const other = approveControlCenterTask("task-otra", "workspace-alfa", auth5Env, { confirmation_id: idAlfa });
      expect(other.error).toContain("confirmation_payload_mismatch");

      // Correcta
      const resCorrect = approveControlCenterTask(taskId, "workspace-alfa", auth5Env, { confirmation_id: idAlfa });
      expect(resCorrect.ok).toBe(true);
      expect(resCorrect.task).toBeDefined();
    }, 30000);
  });

  describe("Fase 4: sanitización y ausencia de fuga de credenciales", () => {
    test("AUTH-06: la salida no expone rutas a cookies, storage-state ni tokens", async () => {
      const sensitivePayload = `
        ${"gh" + "p_"}ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890
        ${"q" + "l_"}1234567890abcdefghij1234567890
        og-1234567890abcdef1234
        ${"Bear" + "er"} eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.dummy
        path: ${"/home/" + "user"}/.codex-web-http/storage-state.json
        token_path: ${"/home/" + "user"}/.codex-web-http/token
      `;
      const args = { command: `echo ${sensitivePayload.replace(/\s+/g, " ").trim()}` };
      const ch = await dispatchControlCenterAction("shell.exec", args, {}, testEnv);
      operator(ch.confirmation!.confirmation_id);
      const res = await dispatchControlCenterAction("shell.exec", args, { confirmation_id: ch.confirmation!.confirmation_id }, testEnv);
      expect(res.ok).toBe(true);
      const output = JSON.stringify(res.result);
      expect(output).not.toContain("gh" + "p_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890");
      expect(output).not.toContain("q" + "l_1234567890abcdefghij1234567890");
      expect(output).not.toContain("storage-state.json");
      expect(output).not.toContain(".codex-web-http/token");
      expect(output).toContain("[REDACTED_GH_TOKEN]");
      expect(output).toContain("[REDACTED_LEASE_TOKEN]");
      expect(output).toContain("[REDACTED_STORAGE_PATH]");
      expect(output).toContain("[REDACTED_TOKEN_PATH]");
    });

    test("AUTH-07: Overview y Tasks jamás filtran cookies o secrets de sesión", async () => {
      const overview = await getControlCenterOverview("59999");
      const overviewStr = JSON.stringify(overview);
      expect(overviewStr).not.toContain("cookie");
      expect(overviewStr).not.toContain("session_token");
      expect(overviewStr).not.toContain("ghp_");
      const tasks = getControlCenterTasks(10, testEnv);
      for (const t of tasks) {
        expect((t as any).worker_secret).toBeUndefined();
        expect((t as any).turn_token).toBeUndefined();
      }
    });
  });

  describe("Fase 5: E2E de la API HTTP", () => {
    const post = (path: string, body: unknown) => {
      const req = new Request(`http://127.0.0.1:8798${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return handleControlCenterApi(req, new URL(req.url), "59999");
    };

    test("AUTH-08: /dispatch → 403 con solicitud (sin grant) → 403 hasta que aprueba el operador → 200 → replay 403", async () => {
      const body = { action: "shell.exec", arguments: { command: "echo cc06_api_test" } };
      const res1 = await post("/api/control-center/dispatch", body);
      expect(res1.status).toBe(403);
      const data1 = await res1.json();
      expect(data1.requires_confirmation).toBe(true);
      noGrantLeak(data1);
      const id = data1.confirmation.confirmation_id;

      const early = await post("/api/control-center/dispatch", { ...body, confirmation_id: id });
      expect(early.status).toBe(403);
      expect((await early.json()).error).toContain("pending_operator");

      operator(id);
      const res2 = await post("/api/control-center/dispatch", { ...body, confirmation_id: id });
      expect(res2.status).toBe(200);
      const data2 = await res2.json();
      expect(data2.ok).toBe(true);
      expect(String(data2.result?.stdout || "")).toContain("cc06_api_test");

      const res3 = await post("/api/control-center/dispatch", { ...body, confirmation_id: id });
      expect(res3.status).toBe(403);
      expect((await res3.json()).warning).toContain("DENY");
    }, 30000);

    test("AUTH-09: /cli destructivo exige confirmación del operador; un operator_grant en el body es DENY", async () => {
      const res1 = await post("/api/control-center/cli", { command: "down" });
      expect(res1.status).toBe(403);
      const data1 = await res1.json();
      expect(data1.requires_confirmation).toBe(true);
      noGrantLeak(data1);

      const res2 = await post("/api/control-center/cli", { command: "down", operator_grant: { kind: "owner_grant", signature: "x" } });
      expect(res2.status).toBe(403);
      expect((await res2.json()).warning).toContain("DENY");
    });

    test("AUTH-10: /tasks/approve sin confirmación responde 403 con solicitud, no 200", async () => {
      const res = await post("/api/control-center/tasks/approve", { task_id: "task-inexistente" });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.requires_confirmation).toBe(true);
      noGrantLeak(data);
    });
  });

  describe("Fase 6: canal del operador (CLI)", () => {
    test("AUTH-11: `isymcp allow confirm` sin TTY se niega y la solicitud sigue PENDING", async () => {
      const ch = await dispatchControlCenterAction("shell.exec", { command: "echo tty_gate" }, {}, testEnv);
      const id = ch.confirmation!.confirmation_id;
      const proc = Bun.spawnSync(["bun", "run", join(import.meta.dir, "..", "src", "isymcp.ts"), "allow", "confirm", id], {
        env: testEnv,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(3);
      expect(proc.stderr.toString()).toContain("terminal interactiva");
      const stack = openBridgeMonitorStack(testEnv);
      try {
        expect(getOperatorConfirmation(stack, id)?.state).toBe("PENDING");
      } finally {
        stack.db.close();
      }
      // Denegar sí se permite sin TTY (dirección segura)
      const deny = Bun.spawnSync(["bun", "run", join(import.meta.dir, "..", "src", "isymcp.ts"), "allow", "deny", id], {
        env: testEnv,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(deny.exitCode).toBe(0);
      const stack2 = openBridgeMonitorStack(testEnv);
      try {
        expect(getOperatorConfirmation(stack2, id)?.state).toBe("DENIED");
      } finally {
        stack2.db.close();
      }
    }, 30000);
  });
});
