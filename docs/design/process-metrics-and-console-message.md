# Métricas de procesos (ISyTask) y mensajes a una consola registrada

Compose: `isytask-process-mcp-console-targeting-20261203` (rev 1).

## A. `process.top` / `process.get` (solo lectura)

- **Fuente**: `isytask-metrics` (repo ISyTask, rama `feat/headless-metrics`): el mismo `Sampler` de la GUI en
  modo headless (sin ventana, sin X11, sin discos/red/GPU, sin cmdline). Dos muestras separadas por
  `interval_ms`, un documento JSON `isytask.process-metrics` v1, y termina. Sin puerto ni socket.
- **Binario**: `ISYMCP_ISYTASK_METRICS_BIN` > `isytask-metrics` en PATH > `~/.local/bin/isytask-metrics`.
- **Sin sondeo por agente**: un snapshot completo por proceso MCP cada `ISYMCP_PROCESS_CACHE_MS` (2000 ms);
  llamadas concurrentes comparten la misma ejecución (single-flight). `overhead.cache` dice `miss|shared|hit`.
- **Campos**: `pid`, `ppid`, `name`, `state`, `threads`, `uid`, `kernel`, `cpu_pct` (% de TODA la máquina),
  `mem_private_bytes` (statm resident − shared ≈ RssAnon; no es RSS total), `io_bps` (read_bytes+write_bytes /s),
  `identity = {boot_id, pid, starttime_ticks}`. Desconocido ≠ 0: `cpu_pct: null` + `cpu_unknown: "cold"`;
  `io_bps: null` + `io_unknown: "cold" | "not_readable"`. Nunca argv, entorno, ruta del ejecutable ni usuario.
- **`process.get`** con `starttime_ticks`/`boot_id` exige el mismo proceso → `identity_mismatch` si el PID se recicló.
- **`console_id`** solo si la consola registró ese PID, sigue viva y el proceso arrancó en la ventana de lanzamiento
  (created_at − 5 s … + 10 min). Ver un proceso o su console_id no concede ningún permiso.
- **Medido** (12 CPU, ~570 procesos): ~23 ms por muestra, ~50 ms de CPU propia por ejecución, latencia ≈ intervalo
  + 30–60 ms (1050–1080 ms con interval 1000). Contra ISyTask directo en otra ventana: Δ ≤ 0,2 pp con tolerancia ±3 pp.
- **Desactivar**: `ISYMCP_DISABLE_PROCESS_METRICS=1` (no registra `process_top/process_get`; el gateway responde
  `process_metrics_disabled`).

## B. `tui.message` (escritura, gate `agent_spawn`)

Flujo de cliente: `console_list` (o `tui.consoles`) → elegir `console_id` exacto con `message_capable: true` →
`console_message_send` (o `tui.message`) → recibo → `console_message_status` cuando haga falta.

- **Destino**: solo `console_id` exacto (`con-xxxxxxxx`). No acepta sesión/socket tmux, pane, PID ni task_id.
- **Compatibilidad**: hoy solo `claude` (adaptador que distingue editor vacío / texto a medio escribir / diálogo
  de confirmación o trust / modo shell `!`; el placeholder atenuado `Try "…"` se lee con `capture-pane -e`).
  Otra TUI → `tui_unsupported`.
- **Validación cerca del envío**: sesión exacta (`-t =nombre`) en el socket registrado, un solo pane cuyo PID es el
  agente registrado, starttime del PID dentro de la ventana de lanzamiento (no reciclado), `tpgid == pgrp`
  (el agente tiene el primer plano del TTY) y editor vacío. Se revalida entre pegar y pulsar Enter.
- **Texto literal**: ≤ 4000 caracteres, ≤ 16 KiB, ≤ 200 líneas; CRLF → LF; se rechazan ESC, CR suelto, C0 (salvo
  `\n` `\t`), DEL, C1 y los prefijos de modo `/ ! # ?`. Bracketed paste: multilínea = un mensaje.
- **Serialización** por destino (lock en `~/.codex-web-http/consoles/<id>.msg.lock`), **idempotencia** por
  `message_id` (nunca se reinyecta; reutilizarlo con otro texto/destino = `message_id_conflict`).
- **Estados**: `PREPARED → DELIVERED_TO_EDITOR → SUBMITTED`; `REFUSED`, `PASTE_UNCERTAIN` (no se pulsa Enter),
  `SUBMIT_UNCERTAIN`, `FAILED`. `acknowledged` es siempre `false`: Claude no emite ACK de lectura y SUBMITTED solo
  dice que el editor aceptó el envío. Incierto ⇒ sin reintento automático.
- **Recibo**: `text_sha256`, chars, líneas, línea de tiempo, HMAC (secreto worker del monitor). El texto nunca se
  guarda; el log JSONL de la consola registra `MESSAGE_<ESTADO>` con hash y longitud.
- **Autoridad**: lectura (`console_list`, `tui.consoles`, `tui.message_status`, `process.*`) sin gate; envío con
  `checkGate("agent_spawn", "tui.message")`, igual que `tui.send` hoy. `tui.send`/`tui.keys` siguen como estaban.
- **Desactivar**: `ISYMCP_DISABLE_CONSOLE_MESSAGE=1`.

## Pruebas

- ISyTask: `zig build test` (21 tests nuevos de deltas/filtros/JSON) y `scripts/metrics-smoke.sh` (proceso real acotado).
- ISyMCP: `tests/process-metrics.test.ts` (incluye prueba real contra el binario si existe),
  `tests/console-message.test.ts` (rechazos, parciales, duplicados, permisos), `tests/console-message-tmux.test.ts`
  (dos TUIs desechables A/B en socket propio) y `scripts/console-message-claude-canary.ts` (Claude real desechable,
  canario inocuo; si aparece un diálogo NO lo acepta y reporta REFUSED).

## Pendiente para Danny (clientes)

Demostrado: backend, gateway y servidor MCP local por stdio (tools/list con las 5 tools, sin annotations; tools/call
real). NO demostrado en ChatGPT.com ni en Dot: requiere desplegar la rama en el checkout vivo, reiniciar el backend
del túnel y pulsar **Refresh** en el conector. Prueba exacta en cada cliente:

1. `process_top {"sort":"cpu","limit":5}` → `schema: isytask.process-metrics/v1`, `overhead.cache`.
2. `console_list {}` → elegir una consola `message_capable: true`.
3. `console_message_send {"console_id":"con-…","text":"Prueba inocua: responde solo CANARIO-<x>","message_id":"<cliente>-canary-0001"}`
   con `isymcp allow once agents` concedido por Danny → recibo `SUBMITTED`; repetir la llamada → `duplicate: true`.
4. Ver en la consola la respuesta con el canario (evidencia aparte del recibo).

## Diseño futuro (no implementado): targets opacos por superficie

- **Target opaco** `tgt_<surface>_<random>` emitido por un registro, nunca derivado de PID, título de ventana ni nombre
  de sesión. Superficies: `tui` (consola registrada, lo de hoy), `window` (ventana de escritorio autorizada
  explícitamente por Danny), `browser` (sesión Playwright DEDICADA, perfil propio, nunca el navegador personal).
- **Registro voluntario**: cada target nace de una acción del operador (lanzar la consola, "compartir esta ventana",
  abrir la sesión Playwright). No se registran retroactivamente los procesos ni ventanas actuales.
- **Permisos y adaptadores separados** por superficie (`tui_message`, `window_input`, `browser_drive`), cada uno con
  su gate, su TTL y su bitácora; leer (listar/capturar) es otra autoridad distinta de escribir.
- **Visibilidad y cancelación**: indicador visible mientras un agente controla un target, cancelación de un gesto
  (tecla/botón) que revoca el target al instante, y recibo por acción.
- **Wayland**: sin inyección global de teclado/ratón ni captura de pantalla arbitraria; solo vía portales
  (xdg-desktop-portal RemoteDesktop/ScreenCast) con consentimiento por sesión, o la ventana propia de una app
  cooperante. X11 permite más pero no se usará como atajo. Ratón, captura global y automatización de navegador
  quedan fuera de este encargo.
