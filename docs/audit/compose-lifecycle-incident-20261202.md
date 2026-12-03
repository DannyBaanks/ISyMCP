# Incidente Genesis II: modo, OperatorGrant y cierre Compose ↔ Monitor (2026-12-02)

Compose origen: `isymcp-compactnvidia-compose-reconciliation-20261202` rev 1
(cuerpo sha256 `680b7895…24b2e3`). Despacho afectado: `dsp-mx6irxma-352c50`.
Ramas locales (sin push): `fix/operator-confirmation-channel` (4b26f23, Gate C) →
`fix/compose-mode-lifecycle` (6be39bf, Gates B/D).

## Gate A — atribución causal

| Hecho | Fuente | Etiqueta |
|---|---|---|
| El argv real de la consola (PID 47464, `claude`, lanzado 13:30:10) es `claude <prompt> --allowedTools Bash(... monitor:*)`: **no lleva `--permission-mode`** | `/proc/47464/cmdline` (leído sin imprimir el token) | OBSERVED |
| `compose approve --mode plan` sí pasaba `mode: "plan"` a `spawnAgentTui`; el perfil de consola de `claude` (`src/agents/catalog.ts`) ignoraba `o.mode`. Solo `agy` lo usaba | código en `8d282e8`/`4b26f23` | DEMONSTRATED (test AT-02 viejo afirmaba literalmente `argv("claude", plan) == [claude, prompt]`) |
| `~/.claude/settings.json` tiene `permissions.defaultMode = "auto"`, así que la consola heredó auto | lectura del archivo | OBSERVED |
| El transcript de la sesión delegada registra `permissionMode = auto` desde el primer registro y **0 compactaciones** | `~/.claude/projects/.../a62adea9-….jsonl` | OBSERVED |
| La compactación ocurrió solo en la sesión **solicitante** y no relanzó nada (control positivo de no-duplicación) | handoff de claude-dash | OBSERVED |

**CompactNVIDIA: incidental, no causal.** El modo se perdió en el lanzamiento, antes
de cualquier compactación, y el ejecutor nunca se compactó. No es amplificador en este
incidente; el riesgo general de la continuidad textual se trata en el Gate E.

**Cierre incompleto:** la consola sí emitió `monitor respond --complete` (tarea
`SUCCEEDED`, `reason=console_complete`, con receipt HMAC). Nadie ligaba ese evento al
registro Compose: `compose.complete` dependía de que el modelo lo recordara.

## Gate B — modo efectivo (IMPLEMENTED_LOCAL, 6be39bf)

- `requested_mode` / `approved_mode` / `launched_mode` quedan en el registro.
- `claude`: `plan` → `--permission-mode plan`, `accept-edits` → `--permission-mode acceptEdits`
  (antes del prompt; `--allowedTools` es variádico). `auto` = sin flag (hereda el default
  del harness; no escala a quien tenga `manual`).
- Agentes sin forma de imponer el modo (`opencode`, `codex`, `gemini`, `kimi`…) **fallan
  cerrados** (`mode_unsupported`) antes de registrar consola o tarea.
- Si el lanzador no confirma el modo restringido, el despacho queda `FAILED`
  (`mode_not_enforced`), nunca `DISPATCHED`.
- Límite honesto: `plan` es conducta del harness. No es un sandbox de solo lectura: el
  mismo UID puede escribir por otras vías. READ_ONLY real exige enforcement independiente
  (bwrap/landlock/usuario aparte) — NOT_TESTED/pendiente.

## Gate C — OperatorGrant

Hecho en `4b26f23` (sesión anterior): confirmación por canal separado
`isymcp allow confirm <id>` (TTY), aprobación de un solo uso atada a acción+payload,
caduca, el solicitante nunca recibe grant. 76/76 afectados; la suite nueva falla 15/16
contra el código previo. Límite: un agente con el mismo UID puede fabricar una TTY y leer
`monitor-owner.key`; el canal prueba "terminal del operador", no humanidad.
Pendiente observado aquí: `compose.complete` por gateway no autentica al llamante
(cualquier cliente del gateway puede cerrar/cancelar un despacho). Mitigado por las
transiciones del Gate D, no resuelto.

## Gate D — ciclo de vida (IMPLEMENTED_LOCAL, 6be39bf)

Transiciones: `PENDING_APPROVAL → {DISPATCHED, FAILED, CANCELLED}`;
`DISPATCHED → {COMPLETED, FAILED, CANCELLED}`; terminales absorbentes; repetir el mismo
cierre es idempotente (sin segundo ancla en ISyMem). Sin estados nuevos: la vista derivada
va en `observed.lifecycle` = `RUNNING | RESULT_PENDING | RECONCILIATION_REQUIRED | TERMINAL_READY`.

`compose reconcile <id> [--apply]` (y automáticamente tras `monitor respond --complete|--fail`
autenticado con el token de consola):

- tarea ligada por `task_id` y consola (`conversation_ref`), si no → `RECONCILIATION_REQUIRED`;
- `SUCCEEDED` exige resumen no vacío, receipt del monitor y ≥1 `[[slug]]` que exista en
  ISyMem distinto del propio compose; si no → `RESULT_PENDING` con razón;
- `FAILED/CANCELLED` del monitor → mismo estado; `UNKNOWN`, tarea perdida, JSON corrupto o
  monitor ilegible → `RECONCILIATION_REQUIRED`;
- nunca por exit 0, resumen del LLM o PID muerto solos. Solo lectura del monitor.

## Gate E — cápsula de continuidad (DISEÑO, NOT_IMPLEMENTED)

Archivo fuera del resumen, p. ej. `~/.local/state/claude-dash/capsules/<session>.json` (0600),
escrito por el hook de compactación **desde el servicio**, no desde el texto del modelo:

```
{ v, session_id, role: requester|executor, generation,
  refs: [{kind: dispatch|task|console, id, state_at_capture, revision, content_sha256}],
  approved_mode, launched_mode, scope_ref,          // copias para detectar deriva, NO autoridad
  pending_prompt_sha256, last_op: {kind, idempotency_key},
  captured_at, expires_at, capsule_sha256 }
```

- Sin tokens ni secretos: solo ids, hashes y estados. Su contenido no concede nada.
- Al reanudar: por cada ref, consulta autenticada al servicio (`compose list --json`,
  `monitor tasks`); si estado/hash/modo difieren o la cápsula caducó o falta → avisar y no
  actuar (fail-safe), nunca reconstruir autoridad desde el resumen.
- Fencing: `generation` monotónica por consola en el monitor; un comando de una sesión con
  generación vieja se rechaza (evita padre viejo + relanzado actuando a la vez).
- Reintentos de approve/dispatch/complete con `idempotency_key`; complete ya es idempotente.
  Efectos externos sin exactly-once se marcan `ambiguous` y se reconcilian, no se repiten.

## Gate F — matriz

| Escenario | Estado | Prueba |
|---|---|---|
| plan pedido → argv con `--permission-mode plan` | DEMONSTRATED (unidad + lanzador real en dry-run) | AT-02b, B3 |
| plan no imponible → falla cerrado | DEMONSTRATED | AT-02b, B3 |
| lanzador no confirma modo → FAILED | DEMONSTRATED | B2 |
| SUCCEEDED + DISPATCHED con evidencia → COMPLETED una vez | DEMONSTRATED | D2 |
| SUCCEEDED sin evidencia/receipt/refs → no COMPLETED | DEMONSTRATED | D3 |
| identidad tarea/consola, tarea perdida, corrupta, UNKNOWN, FAILED | DEMONSTRATED | D4 |
| duplicate delivery / complete repetido | DEMONSTRATED | D1, D2 |
| gancho por tarea no toca otros despachos | DEMONSTRATED | D5 |
| controles negativos (6 mutaciones, cada una rompe ≥1 test) | DEMONSTRATED | ver abajo |
| sesión claude real en `plan` niega una escritura sintética | NOT_TESTED (E2E vivo, requiere autorización) |
| padre/hijo/ambos compactados; relaunch; PID reutilizado | NOT_TESTED (Gate E no implementado) |
| enforcement READ_ONLY independiente del harness | BLOCKED (decisión de diseño/permiso) |

Mutaciones: M1 quitar flags de claude → AT-02b+B3; M2 quitar `mode_not_enforced` → B2;
M3 no exigir evidencia → D3; M4 terminal no absorbente → D1; M5 sin chequeo de consola → D4;
M6 sin receipt → D3. Suite completa: 1267 pass / 8 fail (GR-02, GR-03, HUB-11/24/25/26/27/28,
preexistentes en el commit base).

## Propuesta para `dsp-mx6irxma-352c50` (NO aplicada)

`isymcp compose reconcile dsp-mx6irxma-352c50` (solo lectura, store sin cambios: sha256
antes = después) devuelve `TERMINAL_READY / evidence_sufficient`, propuesto `COMPLETED`,
evidencia `[[isyos-genesis-ii-report-20261202]]`, artifact `sha256:ab374713…69b254`.
Nota: el registro histórico no guardó `console_id` (código viejo), así que el chequeo de
consola no aplica a él. Aplicar requiere autorización explícita de Danny:
`isymcp compose reconcile dsp-mx6irxma-352c50 --apply` (registra `completion_source =
reconcile:monitor` y un ancla en ISyMem). La ejecución en `auto` en lugar de `plan` queda
documentada aquí; el informe declara READ_ONLY pero eso no es verificable a posteriori.

## Requisitos transferibles a ISyOS APM

Identidad de instancia estable (task/console/generation), modo pedido ≠ aprobado ≠ impuesto
≠ observado, evento terminal autenticado que cierra el ciclo sin depender del modelo,
evidencia resoluble antes de certificar, continuidad en estado de servicio y no en texto.
