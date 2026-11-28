# HANDOFF 2026-11-28 — ISyMCP Operational Freedom

Repo: `~/Development/ISyCo Git/ISyMCP` (paquete `chatgpt-http-mcp`)
Rama: `feat/agy-handoff-ziggrep` — **sin push** (repo público, requiere aprobación de Danny)
Commits: `844bcc8..d11dea4` (5, separados por dominio)

## Qué se corrigió

| # | Defecto (diagnóstico) | Corrección | Gate |
|---|---|---|---|
| 1 | Taint **global**: una lectura de GPT bloqueaba a Neon, Link Monitor y Compute 2 h (Incidente B) | `taint.ts`: estado por `<home>/taints/<scope>.json`; `sessionTaintScope()` usa el fp de la sesión **padre** (un turno es efímero); `runWithTaintScope()` fija el ámbito del dispatch; `propagateHandoffTaint()` conserva procedencia | G1, G2 |
| 2 | `allow shell on` no bastaba: cada llamada pedía `allow once` | **MissionGrant** por workspace + owner, con `--for` (duración) o `--uses`; lo ordinario dentro del workspace pasa sin re-preguntar | G3 |
| 3 | La misión denegaba y el mensaje ofrecía `allow once` que nunca se consultaba | `checkGate()` marca `require_approval` y deja que `OnceGrant` lo apruebe de verdad | G3/G5 |
| 4 | `codex_turn_start` devolvía `{started:true}` para un token inexistente (Incidente A) | Distingue SESSION_NOT_FOUND / SESSION_EXPIRED / SESSION_CLOSED / BACKEND_READONLY / BACKEND_UNAVAILABLE; nunca inventa `started` | G6 |
| 5 | `MCP error -32602: Tool shell_exec not found` intermitente (Incidente A2) | **Causa raíz**: `shell_exec` no declaraba `turn_token` en su `inputSchema`; el SDK descarta campos no declarados -> la sesión no se resolvía. Declarado. | G0/G6 |
| 6 | `DENIED` mostraba el cwd del servidor (Incidente C) | Recibos con `requested_cwd` / `effective_cwd` / `executed`; `pwd` devuelve el cwd efectivo | G8 |
| 7 | `shell_exec` sin traza y leyendo el taint global (se saltaba el suyo) | Pasa por `tracedCall` + mismo ámbito de taint que `codex_*` | G8 |
| 8 | Dos `tunnel-client` sobre el mismo `tunnel_id` (PIDs 1397694 y 722477) repartiéndose requests | `liveTunnelProcesses()` + `splitTunnelOwnership()` + `isymcp tunnel doctor` (no mata nada solo) | G7 |

## Corrección operativa aplicada

- El duplicado **722477** (arrancado a mano en el socket tmux `default`, 17 h) se cerró con
  `tmux -L default kill-session -t tunnel-mcp__isymcp-native-media__d361ab7d`.
- Sobrevive **1397694** (servicio gestionado, sesión `claude-dash`, 34 h). `healthz: live`, `readyz: ready`.
- El duplicado había reescrito el archivo de health URL a 40525 (su puerto); se reescribió al del
  superviviente y se verificó.
- `isymcp tunnel doctor` ahora reporta `1 tunnel-client vivo(s)`.

**Ojo con `scripts/connect-tunnel.ts`**: `runtimes connect` ARRANCA su propio daemon en una sesión
tmux nueva sin socket `-L` (visto 2026-11-28 14:37: creó pid 3797787 junto al gestionado 1397694).
Es decir, ejecutar `connect` para "comprobar estado" fabrica un duplicado. Para diagnosticar usar
`isymcp tunnel doctor` (solo lectura); si aparece el duplicado, cerrar su sesión tmux
`tunnel-mcp__isymcp-native-media__<id>` y verificar que el superviviente siga en `healthz: live`.

## Evidencia

- `bun run tsc --noEmit`: limpio.
- Gates de código: G1 9/9, G2 9/9, G3 14/14, G4 14/14, G5 14/14, G6 7/7, G7 6/6, G8 6/6, regresión 35/35.
- **G0 + G3 + G4 + G5 + G9 contra el servidor MCP real (stdio): 12/12 PASS**, incluido el ciclo
  completo lectura -> edición -> prueba -> commit local (`dd16d2f esfera psicodelica`).
- Suite completa: **1119 pass / 4 skip / 1 fail**. El fallo (`tests/status-json.test.ts`) es
  **preexistente en el commit base**: `status.ts` ya emitía `cwd`+`expiresAt` y el test espera 4
  campos. Verificado con `git diff HEAD` vacío en ambos archivos.

## Rollback

```bash
cd "$HOME/Development/ISyCo Git/ISyMCP"
git revert --no-commit d11dea4 282986d 8b7c2a7 1b2f058 844bcc8 && git commit -m "revert: operational freedom"
```
O selectivo, por dominio: `git revert <sha>` del commit que corresponda (taint / permisos / mcp / tunnel / tests).

El estado en disco que introducen (todo aditivo, nada destructivo):

```bash
rm -rf ~/.codex-web-http/taints ~/.codex-web-http/missions   # ámbitos y misiones
# el taint.json global legado NO se toca; clearTaint() sin ámbito lo limpia
```

## Pendientes / riesgos abiertos

1. **Push + PR**: los 5 commits viven solo en local. El repo es público y el gate de push exige aprobación.
2. **Hooks reparados localmente**: `.git/hooks/{pre-commit,pre-push}` apuntaban a
   `.../chatgpt-http-mcp` (checkout inexistente) y bloqueaban todo commit con FileNotFoundError del
   repo-engine. Ahora usan `git rev-parse --show-toplevel`. Replicar si el repo se mueve.
3. **`status-json.test.ts`**: decidir si se actualiza la expectativa o se recorta el payload.
4. **Taint legado**: un `~/.codex-web-http/taint.json` previo sigue afectando solo a sesiones sin
   identidad; limpiar con `isymcp taint clear` si molesta.
5. `shell.exec` del gateway sigue aceptando `cwd` textual; la frontera de misión ya lo evalúa, pero
   no se añadió el token a esa acción (el gateway usa el ámbito de la sesión que llama).
