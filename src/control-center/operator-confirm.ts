// src/control-center/operator-confirm.ts — Confirmación de operador por canal separado.
//
// Antes (hasta 2026-12-02) el Control Center respondía a una acción peligrosa
// sin permiso con un 403 que TRAÍA el OperatorGrant firmado: el mismo cliente
// que pedía la acción podía reenviarla con ese grant y autoaprobarse. Tampoco
// estaba atado a la acción: un grant servía para cualquier acción peligrosa.
//
// Ahora:
//   1. El solicitante (panel o cualquier cliente con token) solo recibe una
//      SOLICITUD: confirmation_id + hash del payload. Nunca un grant.
//   2. El operador decide por otro canal: `isymcp allow confirm <id>` en una
//      terminal interactiva (TTY). La aprobación queda firmada en el servidor,
//      atada a (tipo, acción, payload exacto), con caducidad.
//   3. El solicitante reenvía la MISMA acción con confirmation_id. El servidor
//      recalcula el hash del payload, verifica firma, estado y caducidad y la
//      consume una sola vez (transacción).
//
// Threat model (honesto): esto separa "tener el token del panel" de "aprobar".
// No prueba humanidad: un proceso del mismo usuario con TTY y acceso a la clave
// del monitor puede aprobar. Ese límite es del modelo de UID compartido.
import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { sha256Hex } from "../crypto";
import type { LeaseAuthority } from "../monitor/authority";

export type ConfirmationKind = "dispatch" | "cli" | "task.approve";
export type ConfirmationState = "PENDING" | "APPROVED" | "DENIED" | "CONSUMED";

export interface OperatorConfirmation {
  confirmation_id: string;
  kind: ConfirmationKind;
  action: string;
  payload_sha256: string;
  payload_preview: string;
  warning: string;
  state: ConfirmationState;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_via: string | null;
  consumed_at: number | null;
}

/** Lo que recibe el solicitante: suficiente para pedir al operador, nada que autorice. */
export interface ConfirmationChallenge {
  confirmation_id: string;
  payload_sha256: string;
  expires_at: number;
  approve_command: string;
}

const DEFAULT_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 3600;

interface Stack {
  db: Database;
  authority: LeaseAuthority;
}

function ensureTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS operator_confirmations (
      confirmation_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      action TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      payload_preview TEXT NOT NULL,
      warning TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      decided_at INTEGER,
      decided_via TEXT,
      approval_sig TEXT,
      consumed_at INTEGER
    );
  `);
}

/** JSON con claves ordenadas: el mismo payload siempre da el mismo hash. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

export function confirmationPayloadHash(kind: ConfirmationKind, action: string, payload: unknown): string {
  return sha256Hex(stableStringify({ kind, action, payload }));
}

function approvalCanonical(row: { confirmation_id: string; kind: string; action: string; payload_sha256: string; expires_at: number }): string {
  return stableStringify({
    confirmation_id: row.confirmation_id,
    kind: row.kind,
    action: row.action,
    payload_sha256: row.payload_sha256,
    expires_at: row.expires_at,
  });
}

function mapRow(r: Record<string, unknown>): OperatorConfirmation {
  return {
    confirmation_id: String(r.confirmation_id),
    kind: r.kind as ConfirmationKind,
    action: String(r.action),
    payload_sha256: String(r.payload_sha256),
    payload_preview: String(r.payload_preview),
    warning: String(r.warning),
    state: r.state as ConfirmationState,
    created_at: Number(r.created_at),
    expires_at: Number(r.expires_at),
    decided_at: r.decided_at == null ? null : Number(r.decided_at),
    decided_via: r.decided_via == null ? null : String(r.decided_via),
    consumed_at: r.consumed_at == null ? null : Number(r.consumed_at),
  };
}

/** Crea una solicitud pendiente. No concede nada. */
export function requestOperatorConfirmation(
  stack: Stack,
  req: { kind: ConfirmationKind; action: string; payload: unknown; warning: string; ttlSeconds?: number },
  now: number = Date.now(),
): ConfirmationChallenge {
  ensureTable(stack.db);
  const ttl = req.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_TTL_SECONDS) throw new Error("invalid_confirmation_ttl");
  const confirmation_id = `oc-${randomBytes(8).toString("hex")}`;
  const payload_sha256 = confirmationPayloadHash(req.kind, req.action, req.payload);
  const preview = stableStringify(req.payload).slice(0, 400);
  const expires_at = now + ttl * 1000;
  stack.db
    .query(
      `INSERT INTO operator_confirmations
        (confirmation_id, kind, action, payload_sha256, payload_preview, warning, state, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
    )
    .run(confirmation_id, req.kind, req.action, payload_sha256, preview, req.warning.slice(0, 400), now, expires_at);
  return {
    confirmation_id,
    payload_sha256,
    expires_at,
    approve_command: `isymcp allow confirm ${confirmation_id}`,
  };
}

export function getOperatorConfirmation(stack: Stack, id: string): OperatorConfirmation | null {
  ensureTable(stack.db);
  const row = stack.db.query("SELECT * FROM operator_confirmations WHERE confirmation_id = ?").get(id) as Record<string, unknown> | null;
  return row ? mapRow(row) : null;
}

export function listOperatorConfirmations(stack: Stack, opts: { all?: boolean } = {}, now: number = Date.now()): OperatorConfirmation[] {
  ensureTable(stack.db);
  const rows = (opts.all
    ? stack.db.query("SELECT * FROM operator_confirmations ORDER BY created_at DESC LIMIT 100").all()
    : stack.db
        .query("SELECT * FROM operator_confirmations WHERE state = 'PENDING' AND expires_at > ? ORDER BY created_at ASC")
        .all(now)) as Record<string, unknown>[];
  return rows.map(mapRow);
}

/**
 * Decisión del operador. Solo debe llamarse desde el canal del operador
 * (`isymcp allow confirm|deny`), nunca desde el router HTTP del panel.
 */
export function decideOperatorConfirmation(
  stack: Stack,
  id: string,
  decision: "approve" | "deny",
  via: string,
  now: number = Date.now(),
): OperatorConfirmation {
  ensureTable(stack.db);
  const tx = stack.db.transaction(() => {
    const row = getOperatorConfirmation(stack, id);
    if (!row) throw new Error("DENY: confirmation_not_found");
    if (row.state !== "PENDING") throw new Error(`DENY: confirmation_not_pending:${row.state}`);
    if (row.expires_at <= now) throw new Error("DENY: confirmation_expired");
    if (decision === "deny") {
      stack.db
        .query("UPDATE operator_confirmations SET state='DENIED', decided_at=?, decided_via=? WHERE confirmation_id=? AND state='PENDING'")
        .run(now, via, id);
    } else {
      const sig = stack.authority.signOperatorApproval(approvalCanonical(row));
      stack.db
        .query(
          "UPDATE operator_confirmations SET state='APPROVED', decided_at=?, decided_via=?, approval_sig=? WHERE confirmation_id=? AND state='PENDING'",
        )
        .run(now, via, sig, id);
    }
  });
  tx.immediate();
  return getOperatorConfirmation(stack, id)!;
}

/**
 * Consume (una vez) una confirmación aprobada para EXACTAMENTE esta acción y payload.
 * Lanza `DENY: ...` en cualquier otro caso.
 */
export function consumeOperatorConfirmation(
  stack: Stack,
  id: unknown,
  req: { kind: ConfirmationKind; action: string; payload: unknown },
  now: number = Date.now(),
): OperatorConfirmation {
  if (typeof id !== "string" || !/^oc-[0-9a-f]{16}$/.test(id)) throw new Error("DENY: confirmation_id_malformed");
  ensureTable(stack.db);
  const expectedHash = confirmationPayloadHash(req.kind, req.action, req.payload);
  const tx = stack.db.transaction(() => {
    const raw = stack.db.query("SELECT * FROM operator_confirmations WHERE confirmation_id = ?").get(id) as Record<string, unknown> | null;
    if (!raw) throw new Error("DENY: confirmation_not_found");
    const row = mapRow(raw);
    if (row.state === "PENDING") throw new Error("DENY: confirmation_pending_operator");
    if (row.state === "DENIED") throw new Error("DENY: confirmation_denied_by_operator");
    if (row.state === "CONSUMED") throw new Error("DENY: confirmation_replay_detected");
    if (row.state !== "APPROVED") throw new Error(`DENY: confirmation_bad_state:${row.state}`);
    if (row.expires_at <= now) throw new Error("DENY: confirmation_expired");
    if (row.kind !== req.kind || row.action !== req.action || row.payload_sha256 !== expectedHash) {
      throw new Error("DENY: confirmation_payload_mismatch");
    }
    if (!stack.authority.verifyOperatorApproval(approvalCanonical(row), String(raw.approval_sig ?? ""))) {
      throw new Error("DENY: confirmation_invalid_signature");
    }
    const res = stack.db
      .query("UPDATE operator_confirmations SET state='CONSUMED', consumed_at=? WHERE confirmation_id=? AND state='APPROVED'")
      .run(now, id);
    if (res.changes !== 1) throw new Error("DENY: confirmation_replay_detected");
  });
  tx.immediate();
  return getOperatorConfirmation(stack, id)!;
}
