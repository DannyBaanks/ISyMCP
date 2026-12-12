// src/control-center/contracts.ts — Tipos y contratos para el ISyMCP Control Center.

import type { TaskCounts } from "./operator-service";
import type { TaskState } from "../remote-monitor";

export interface ServiceHealthItem {
  id: string;
  name: string;
  status: "up" | "down" | "ready" | "stopped" | "warn";
  detail: string;
  endpoint?: string;
  pid?: number | null;
}

export interface ControlCenterOverview {
  ts: string;
  computer?: { name: string; platform: string };
  services: ServiceHealthItem[];
  monitor: {
    status: "up" | "down";
    url: string;
    pid: number | null;
    counts?: TaskCounts;
    activeLeasesCount: number;
    totalTasksCount: number;
    unackedTasksCount: number;
  };
  bridge: {
    port: string;
    status: "up" | "down";
    auth: "ok" | "token_required";
    tunnel: "ready" | "stopped";
    activeBroker: boolean;
  };
  metrics?: {
    memoryRssMb: number;
    uptimeSeconds: number;
    loadAvg?: number[];
  } | null;
}

export interface ControlCenterTaskItem {
  recipient?: { console_id: string; name: string; agent: string } | null;
  reason?: string;
  task_id: string;
  operation_id: string;
  workspace_id: string;
  kind: string;
  description: string;
  state: TaskState;
  requested_actions: string[];
  attempt_count: number;
  created_at: number;
  updated_at: number;
  has_receipt: boolean;
  receipt_hmac?: string | null;
  result_summary?: string | null;
  exit_code?: number | null;
}

export interface ControlCenterDispatchRequest {
  action: string;
  arguments?: Record<string, unknown>;
  confirmed?: boolean;
  /** Id de la confirmación aprobada por el operador (`isymcp allow confirm <id>`). */
  confirmation_id?: string;
  /** OBSOLETO: un grant enviado por el solicitante se rechaza siempre (DENY). */
  operator_grant?: unknown;
}

/** Solicitud de aprobación devuelta al solicitante. No autoriza nada por sí misma. */
export interface OperatorConfirmationChallenge {
  confirmation_id: string;
  payload_sha256: string;
  expires_at: number;
  approve_command: string;
}

export interface ControlCenterDispatchResponse {
  ok: boolean;
  action: string;
  result?: unknown;
  error?: string;
  requires_confirmation?: boolean;
  warning?: string;
  confirmation?: OperatorConfirmationChallenge;
}

export interface CliExecutionRequest {
  command: string;
  args?: string[];
  confirmed?: boolean;
  confirmation_id?: string;
  /** OBSOLETO: se rechaza siempre. */
  operator_grant?: unknown;
  cwd?: string;
  timeoutMs?: number;
}

export interface CliExecutionResult {
  ok: boolean;
  command: string;
  full_command: string;
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
  requires_confirmation?: boolean;
  warning?: string;
  confirmation?: OperatorConfirmationChallenge;
  error?: string;
}

