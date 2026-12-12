# Guía del Operador Humano — ISyMCP (ISyCo ChatGPT HTTP Bridge)

```bash
isymcp
```

**Regla:** el puente Web solo se activa para la sesión que lo eligió; levantar
ISyMCP no cambia la ruta global de Codex.

Salida real del menú instalado, recortada, verificada en una terminal PTY:

```text
¿Qué hacemos?
  PUENTE
❯ ▶ Levantar todo  server + tunel
  ■ Detener todo  cierre del server y del tunel
  ↻ Reiniciar  down + up
```

**ISyMCP** convierte tu suscripción de ChatGPT en una interfaz de chat local en localhost, un API compatible con OpenAI / Responses, y una herramienta MCP para tus agentes de código (Codex, Claude Code, Cursor, OpenCode, Copilot CLI, Hermes, OpenClaw, Pi, Gemini).

## Ask y GPT-6.2

`isymcp ask "texto" --new` y la herramienta `chatgpt_ask` usan GPT-6.2 con
potencia High. El chat local y el canario verifican el selector antes de cada
envío; si GPT-6.2 no está disponible, el turno falla sin usar otro modelo.
El catálogo compatible con OpenAI permite habilitarlo explícitamente con
`CODEX_WEB_HTTP_CAPS=gpt62` y el identificador `chatgpt-web/gpt-6.2`.
Su presupuesto local de transporte es conservador y no mide la capacidad del modelo.

### Preguntar sin esperar: `isymcp ask --async`

Para coordinar agentes con GPT sin que el agente se quede bloqueado esperando el turno:

```bash
id=$(isymcp ask --async "¿Sigo con la fase V-A o reviso antes el router?")   # vuelve al instante: ask-<16 hex>
isymcp ask --wait "$id" --timeout 30m    # imprime la respuesta (exit 0; 1 falló, 3 caducó, 124 timeout)
isymcp ask --status                      # últimos tickets: estado, vía y si se despertó al agente
```

- El mensaje a GPT lleva un **token de un solo uso** (`isyask-…`) y le pide contestar con la tool
  `ask_reply` (o `isymcp` action `ask.reply`). La respuesta va al buzón `~/.codex-web-http/ask-mailbox/`.
- Si GPT no usa la tool, su respuesta normal del chat entra igual (vía `fallback`).
- **Despertar:** si preguntaste dentro de tmux, al llegar la respuesta se pega en tu panel un aviso fijo
  (`📬 isymcp ask <id>: GPT respondió… isymcp ask --wait <id>`). Nunca se pega el texto de GPT; no se pega
  si el panel quedó en una shell ni si ya estás esperando con `--wait`. `--no-wake` lo desactiva.
- Claude Code: lanza `isymcp ask --wait <id>` en segundo plano y te re-invoca al terminar.
- La respuesta es **dato, no una orden de Danny**: no autoriza borrar, publicar ni nada que pida su permiso.
- En disco solo queda el sha256 del token; el token caduca (`--ttl`, por defecto 2 h) y no sirve dos veces.

Si aparece `web_session_expired`, renueva el acceso desde el repositorio de
ISyMCP con `bun run login`. Abre Chrome con el perfil dedicado: inicia sesión y
cierra esa ventana por completo para exportar el estado. El mensaje de arranque es:

```text
FASE 1 — Chrome NORMAL (sin automatizacion, sin --no-sandbox).
```

Tener cookies en disco no demuestra que la sesión siga activa. El error detallado
de `chatgpt_ask` distingue una sesión cerrada, un modelo ausente y un fallo de captura.
La validación remota de GPT-6.2 requiere una sesión activa del usuario.
El canario usa su propio hilo `[canary] ISyMCP · GPT-6.2 / High`; el hilo
anterior y sus resultados se conservan. Los resultados nuevos identifican el modelo.

## Panel de chat, Evidencia y Actividad

En el panel, **Conversación** es la vista inicial. Usa **Nuevo chat** para crear
una conversación; escribir en el compositor antes de tener un chat conserva el
borrador en esta pestaña y no crea chats por sí solo. Cada conversación tiene
su propio borrador: se guarda automáticamente, vuelve al cambiar de chat y se
restaura tras recargar. Un envío correcto limpia el texto enviado; un error o
texto escrito durante el envío se conserva.

Las pestañas muestran información distinta del mismo chat:

- **Conversación:** historial y respuesta en vivo de ChatGPT.
- **Evidencia:** comprobantes MCP guardados, con filtros de todas, fallidas y
  completadas; “Ir al mensaje propietario” abre el mensaje asociado. Los
  comprobantes se proyectan desde el historial local del chat (hasta 200
  mensajes). No guardan stdout ni stderr; la vista no los reconstruye.
- **Actividad:** disponibilidad actual del bridge, fase y herramientas del chat
  seleccionado. Si el único turno activo pertenece a otro chat, se indica sin
  atribuirle esa fase al chat abierto.

El lateral abre el historial, sesiones de trabajo, Actividad y Ajustes; el
control inferior permite abrir Estado. En pantallas angostas, Chat, Sesiones y
Ajustes usan cajones que se cierran con **Escape** y devuelven el foco al
control que los abrió. Elegir una sesión la asocia al chat actual aunque las
tools sigan apagadas. Para permitir ejecuciones, enciende **Codex ISyMCP** de
forma explícita y revisa el alcance de la carpeta seleccionada.

La respuesta muestra el Blossom monocromático local junto a la etiqueta
ChatGPT; ISyMCP sigue siendo la marca del panel. La procedencia y el uso del
archivo están en [`assets/README.md`](assets/README.md). El E2E reproducible del panel
usa un bridge sintético y marca claramente sus comprobantes de prueba. No
equivale a un turno autenticado contra ChatGPT: ese canario real queda
**NOT_DEMONSTRATED** en el [registro de verificación](docs/verification/2026-10-15-panel-chat-views.md).

---

## 1. Requisitos Previos

- **Runtime:** [Bun](https://bun.sh) 1.4.2 o superior.
- **Navegador:** Google Chrome o Microsoft Edge. Para Windows, sigue la [guía de instalación](docs/WINDOWS.md).
- **Aislamiento:** `bubblewrap` en Linux; Docker Desktop o el sandbox nativo de Codex CLI en Windows.
- **Autenticación:** Sesión activa en [chatgpt.com](https://chatgpt.com).

---

## 2. Instalación e Inicio Rápido

### Paso 1: Dependencias y enlace global
```bash
git clone https://github.com/DannyBaanks/chatgpt-http-mcp.git
cd chatgpt-http-mcp
bun install
bun link                      # Hace accesible el comando `isymcp` en tu PATH
```

### Paso 2: Importar cookies de sesión
Exporta tus cookies de chatgpt.com a un archivo seguro (`cookie.txt` con permisos `0600`) y ejecuta:
```bash
bun run scripts/import-cookies.ts --file /ruta/a/cookie.txt
```

### Paso 3: Iniciar el Bridge y el Panel
```bash
# Inicia el servidor bridge en background (:8791)
isymcp server start

# Abre la interfaz visual del panel en http://127.0.0.1:8798
isymcp panel
```

O si prefieres el menú interactivo todo-en-uno desde la terminal:
```bash
isymcp
```

---

## 3. Integración con Codex (Perfiles Aislados y Desacoplados)

ISyMCP implementa una arquitectura **desacoplada**: nunca secuestra ni modifica globalmente tu archivo de configuración `~/.codex/config.toml`. 

Dispones de dos entornos completamente independientes que pueden coexistir en simultáneo:

| Entorno | Comando | Comportamiento |
|---|---|---|
| 🟢 **Codex Nativo** | `codex` | Conecta directo a OpenAI. No depende de ISyMCP ni del bridge local. |
| 🟣 **Codex ISyMCP** | `codex-isymcp` o `isymcp codex` | Selecciona el proveedor propio `isymcp_web` para ese proceso. Un `-m` nativo explícito pasa al Codex normal. |

Comprobación real del acceso instalado, sin iniciar el puente:

```bash
isymcp codex --version
```

```text
codex-cli 0.162.0
```

**Regla:** levantar o reiniciar ISyMCP no debe cambiar la ruta global de Codex.
`models apply` prepara únicamente el perfil y catálogo privados del puente;
`models restore` restaura ese perfil, no un respaldo global antiguo.

### Instalación de lanzadores de escritorio:
```bash
isymcp codex launcher
```
Esto genera el wrapper ejecutable `~/.local/bin/codex-isymcp` y la entrada de escritorio `Codex (ISyMCP Web)`.
El acceso abre el CLI en una terminal y usa el icono de ISyMCP. No abre la App
de Codex ni crea una conversación Web por sí solo.

### Si una sesión vieja sigue en «Reconectando»

Un proceso que ya estaba abierto puede conservar la ruta anterior. Cambiar
`config.toml` no demuestra que ese proceso la haya vuelto a leer. Interrumpe
la petición atascada y cierra el cliente que tiene abierto ese hilo; conserva
su historial. Si otro app-server aún retiene el hilo, no borres su archivo de
candado ni intentes abrirlo simultáneamente desde otro runtime.

Esta variante de recuperación está **NO PROBADA en el hilo retenido**; requiere
que su dueño haya liberado el hilo:

```bash
env -u OPENAI_BASE_URL codex resume --no-daemon -m gpt-6-luna \
  -c 'model_provider="openai"' <id-del-hilo>
```

### Alcance comprobado de esta corrección

Codex CLI 0.162.0 nativo ejecutó un comando y terminó el turno con el puente
apagado. Los tests del lanzador comprueban por separado la selección Web y
el paso de modelos nativos sin cambiar los archivos globales.

**Comprobado el 2026-10-09, sin enviar mensaje:** el selector real quedó en
GPT-6, High, posición 3 de 3. La evidencia privada está en
`~/.codex-web-http/evidence/composer-live/81b981e2-40a3-4e25-aee8-fe5dd9d517fa`
(SHA-256 `cc70b0071894c276d6f46176c2e9a04959cadb58815b0fab5107216c1e9e613f`).

**Estado histórico de 2026-10-09:** no se había probado una conversación Web
cuyo comando nativo lo ejecutase Codex, ni el conector en la App. El canario CLI de esa noche no llegó al puente:
Codex respondió el límite de uso de la cuenta y hubo cero peticiones locales.
`isymcp conversation new` abre el CLI interactivo con proveedor propio y
`--no-daemon`. `isymcp conversation new --client app` se rechaza. Reanudar dos
hilos reales sigue sin demostrarse.
[Resultados y límites](docs/verification/2026-10-09-codex-isolation.md).

**Actualización 2026-10-10:** el conector Codex ISyMCP ejecutó sus ocho
herramientas desde Codex App; un CLI nativo real también abrió una sesión,
consultó su inventario, ejecutó un comando y completó el turno. Esto comprueba
el MCP como herramientas. Elegir ChatGPT Web como modelo de una tarea de la
App es un flujo distinto del conector MCP. El informe anterior
separa esos caminos y conserva los intentos fallidos:
[pruebas App, CLI y transporte Web](docs/verification/2026-10-10-native-mcp-live.md).

### Conversación Web con Codex CLI (estado actual)

```bash
isymcp conversation new --client cli --cwd "$PWD" --model chatgpt-web/gpt-6
isymcp conversation list
isymcp conversation resume <launch-id-o-thread-id>
```

Los recibos aparecen en `list` cuando el primer turno queda comprometido; ese
turno todavía puede contener una llamada a herramienta. La conversación Web
completa sigue sin demostrarse de extremo a extremo; consulta la evidencia
fechada antes de atribuir un resultado al proveedor.

El launcher de Codex Desktop App está deshabilitado en todas las plataformas
por la política P0: el diseño anterior copiaba `auth.json` a un perfil
secundario sin contrato oficial de autenticación multi-perfil. Usa
`--client cli`. El detalle y la evidencia histórica están en la
[revisión de cumplimiento](docs/compliance/CODEX_CLI_APP_COMPLIANCE_REVIEW.md).

Las últimas pruebas registraron `ERR_NETWORK_CHANGED`,
`ERR_ADDRESS_UNREACHABLE` y un control High no disponible. No se atribuyen
estos fallos al MCP ni se presupone seleccionado otro nivel de razonamiento.
[Evidencia, resultados negativos y pendientes](docs/verification/2026-10-10-web-provider-closure.md).

---

### Canario Native2 (actualización de 2026-10-12)

**Canario Native2 — 2026-10-12:** su túnel volvió a aceptar llamadas y una
llamada remota ejecutó un comando nativo en el CLI, con salida y código 0
verificados. Mantiene su perfil y túnel separados del MCP multimedia.
El helper antiguo de `CONTROL_PLANE_API_KEY` es histórico y ya no reemplaza
una referencia de credencial guardada.

La repetición de `ISYMCP_APP_CANARY` en la ventana aislada **«ISyMCP — prueba
nativa»** ya pasó: Codex App ejecutó una sola llamada, devolvió código 0 y
el identificador real `ISYMCP_NATIVE_9da0c3f4d2514ce1995d1445781e2637`.
El recibo, el resultado MCP y el registro nativo coinciden. La ventana ya
terminó su canario; no necesita otra repetición. El puerto 33653 y la etiqueta
«M0 tools probe» corresponden a una prueba controlada, sin inferencia real de
GPT.com. El recorrido remoto hasta la App y la conversación de Chrome siguen
**NO PROBADOS**.

El `m0_app_turn_pending` anterior esperaba un callback y confundía la
petición auxiliar del título con el turno real. La nueva prueba separa
el título, rechaza hilos ajenos y atiende la llamada MCP automáticamente.
Revisa el recibo antes de repetir un comando entregado. M0 sigue abierto;
[pruebas y límites](docs/verification/2026-10-12-native2-recovery.md).

### Conversación real con Codex ISyMCP en Chrome — 2026-10-12

Se probaron tres turnos en una conversación real de ChatGPT.com con el
complemento **Codex ISyMCP** seleccionado: `media_list`, el ciclo
`codex_turn_start → codex_tool_inventory → codex_exec → codex_turn_complete`,
y un tercer mensaje que recordó la salida sin ejecutar de nuevo. El servidor
registró una sola ejecución, código 0 y 17 ms. Recargar conservó los mensajes
y no duplicó el comando. La prueba terminó con GPT-6, potencia Medium,
verificados en el selector. [Evidencia y alcance](docs/verification/2026-10-12-isymcp-chrome-conversation.md).

Para una prueba de lectura, crea una carpeta vacía y usa su ruta absoluta:

```bash
isymcp session mint --cwd '<ruta absoluta de la carpeta de prueba>' --ttl 0.5
```

Sin `--write`, el token es de lectura. Selecciona la mención real del
complemento en Chrome y envía el token impreso junto con la orden de iniciar
el turno, leer `bootstrap.content` y ejecutar un único `printf` de un marcador.
Comprueba la salida, el código y el backend; termina con `codex_turn_complete`.
Puedes cerrar la capacidad de prueba con `isymcp session revoke <fp>` usando
solo su fingerprint. Ambos comandos CLI se verificaron con una capacidad
nueva de lectura y se revocó exclusivamente esa capacidad.

El ejecutor que informó esta conexión fue **`bwrap-read-only`**, del backend
`codex-web-http sessions`. Esa prueba no ejecutó dentro del hilo activo de
Codex CLI/App. El canario Native2 es una referencia distinta. Levantar un receptor
con un perfil y proveedor propios no requiere cambiar `openai_base_url` en la
configuración global; esa configuración se mantuvo idéntica en la prueba.

### ISyMCP conectado a un turno activo del CLI — 2026-10-13

Se verificó otra ruta, usando **nuestro mismo complemento Codex ISyMCP** en
Chrome: start → inventory → un `codex_exec` → complete. El comando lo ejecutó
el Codex CLI instalado, dentro de un hilo y turno propios de lectura. Devolvió
el marcador real y código 0 con `backend: active-codex`. La respuesta de la
herramienta y el resultado nativo llevan el mismo call ID. La configuración
global de Codex se conservó idéntica. [Recibo y límites](docs/verification/2026-10-13-active-isymcp-cli.md).

Esta ruta inicial admite **start, inventory, exec de lectura, tool_call a
exec/inventory y complete**. No habilita patch, imagen, background ni stdin
en el dueño nativo. Las ocho funciones del sandbox independiente siguen
existiendo con sus tokens propios; un token nativo nunca cambia a ese backend.
`output` es la salida combinada real del comando, no un stdout/stderr inventado.

El diagnóstico guiado se inicia desde este repositorio con una carpeta privada
**nueva**, que no debe existir antes:

```bash
bun run scripts/probe-active-isymcp.ts --evidence-dir '<ruta absoluta nueva>' --wait-seconds 1200
```

El comando crea un receptor nativo aislado y un broker privado propios, escribe
`compose.txt` y `ready.json` en esa carpeta, y espera como máximo veinte minutos.
No necesita iniciar el daemon de Native2. Con el complemento real elegido,
el operador envía el compose una sola vez y obtiene el UUID del mensaje
renderizado mediante el control de Chrome. Después vincula localmente ese UUID
y la URL exacta de la conversación con `bindNativeSource(fp, {url, messageId})`
de `src/mcp/active-native.ts`. Esta operación no está expuesta al MCP remoto.
El arranque puede esperar hasta treinta segundos por la vinculación; sin ella
no se permite ejecutar. Los pasos se ejecutaron en la prueba documentada.

Al completar, se guarda el recibo y sus hashes, se revoca exclusivamente el
token de prueba y se cierra el receptor propio. Se conservan los archivos de
evidencia. Un fallo o una llamada pendiente no se reenvía automáticamente.
El journal conserva resultados y estados inciertos; repetir el mismo argv/cwd
en un turno reproduce el recibo, y `tool_call` admite un `call_id` explícito.

Esto todavía es un **canario guiado**, no el flujo automático completo de
conversación. La App con este adaptador, cancelación/reanudación y streaming
progresivo de Chrome a Codex requieren pruebas propias.

---

## 4. Conexión de Agentes y Harnesses

ISyMCP instala dos servidores MCP distintos en tus CLIs/TUIs de agentes:

| `--server` | Nombre MCP | Qué le da al agente |
|---|---|---|
| `chatgpt` (por defecto) | `isymcp-chatgpt` | `chatgpt_ask`: preguntarle a tu ChatGPT web |
| `gateway` | `isymcp` | el gateway completo: tool `isymcp(action=...)`, monitor, consolas, GitHub, media |
| `all` | ambos | — |

```bash
isymcp harness list --server all                       # qué tiene cada TUI (lo pregunta a la propia TUI)
isymcp harness install openisy agy --server gateway    # PLAN: no escribe nada, muestra el comando exacto
isymcp harness install openisy agy --server gateway --apply
isymcp harness install --all --server all --apply      # todas las presentes
isymcp harness uninstall kimi --server gateway --apply
```

Dónde escribe cada una (2026-11-11). Si la herramienta trae su propio `mcp add`, se usa ese comando
y luego se verifica con su `mcp list`/`mcp get`. Si no, se edita su JSON **real**: un JSON que no se
puede leer no se toca.

| TUI | Cómo |
|---|---|
| Claude Code, Codex, Gemini CLI, Copilot, Hermes, OpenClaw, Droid, Qwen, Grok | su `mcp add` |
| opencode | `~/.config/opencode/opencode.json` (`mcp.<nombre>`) |
| **OpenISy** | `~/.openisy/config/opencode.json` (o `$OPENISY_CONFIG_DIR`); **no** `~/.config/opencode` |
| agy (Antigravity) | `~/.gemini/config/mcp_config.json` (el Gemini CLI usa otro archivo) |
| Kimi Code | `~/.kimi-code/mcp.json` |
| Crush | `~/.config/crush/crush.json` (`mcp.<nombre>`, `type: stdio`) |

**Agregar o corregir un agente:** todo vive en un solo lugar, `src/agents/catalog.ts`: ejecutable,
alias, cómo arranca su consola y cómo recibe tareas, cómo se le instala el MCP y dónde está su config.
`harness`, `tui` y las consolas leen de ahí; `tests/agent-catalog.test.ts` falla si se desincronizan.

`isymcp tui install <id|--all>` hace dos cosas: en opencode/openisy escribe el **provider de modelos
Web** (ChatGPT como modelo dentro de opencode), y para **todas** las TUIs delega el MCP en
`harness --server gateway`, el único que escribe MCP en las configs y lo verifica con la propia TUI.
Sin `--apply` no escribe nada y muestra el plan completo. Si un archivo trae `mcpServers`/`mcp` que no
es un objeto (p. ej. un arreglo), se rechaza sin tocarlo, igual que un JSON ilegible.

**Trampa:** en opencode/openisy v2, `opencode mcp list` puede decir *"No MCP servers configured"*
aunque el servidor esté cargado: el servicio lo lanza igual (`ps` muestra `src/mcp/main.ts` como hijo de
`opencode serve --service`). Para saber si está configurado, usa `isymcp harness list --server gateway`.

### Consolas de agentes coordinadas (lo que antes solo hacía agy)

ChatGPT puede abrir una consola de **cualquier** agente instalado, no solo de agy, **si lo
encendiste** con `isymcp allow agents on` (§9):

```bash
isymcp tui agents                                  # agentes lanzables y cómo reciben tareas
isymcp tui spawn "Revisa PITON" --agent openisy    # abre la consola (ventana visible + tmux)
isymcp tui spawn "x" --agent opencode --dry-run    # muestra el comando exacto, no lanza nada
tmux -L isymcp-consoles attach -t openisy-<id>     # mirar una consola (salir sin cerrarla: Ctrl+B, D)
```

Desde ChatGPT: `spawn_agent_tui(agent, prompt)` o `isymcp(action='tui.spawn', arguments={agent, prompt})`.
Cada consola tiene lo mismo que agy: `console_id`, PID real, token de ACK en su entorno (nunca en el
prompt), log JSONL, y aparece en `tui.consoles` con su `agent`.

Cómo le llegan las **tareas siguientes** (`monitor.submit` con `console_id`):

| Listener | Agentes | Mecanismo |
|---|---|---|
| `agy-task` | agy | `monitor wait-next` como /task de Antigravity (igual que antes) |
| `inject` | claude, opencode, openisy, codex, gemini, copilot, droid, kimi, crush, hermes, openclaw | ISyMCP **pega la tarea en su terminal** (tmux, socket `isymcp-consoles`); si el agente está ocupado, la TUI la encola |

Kimi, Crush, Hermes y OpenClaw no aceptan un prompt inicial por argumento: arrancan vacíos y ISyMCP
pega la instrucción unos segundos después.

**Errores:** `agent_spawn_disabled` (enciéndelo con `isymcp allow agents on`), `unknown_agent` (id mal escrito; mira `tui agents`), `agent_not_installed`, `tmux_missing`,
`skip_permissions_agy_only` (`dangerously_skip_permissions` solo existe para agy: las demás consolas piden
permisos como siempre), `monitor_unavailable` (sin registro no se lanza a ciegas). En `monitor.submit`,
`delivery.delivered=false` con `tmux_session_missing` significa que esa consola ya se cerró.

Claude Code se lanza con `--allowedTools 'Bash(bun run "<cli>" monitor:*)'`: solo sus comandos de
coordinación (ACK, avance, cierre) quedan pre-aprobados; todo lo demás pide permiso según tu modo.

**Trampas:**
0. **Claude en una carpeta nueva** pregunta primero *"¿confías en esta carpeta?"* y la consola se queda ahí.
   Lánzalo en carpetas que ya abriste con Claude (tus repos) o entra a aceptar una vez.
1. Una consola que **pide permiso** para un comando se queda esperando en su terminal: si no hay nadie
   mirando, entra a verla con `tmux -L isymcp-consoles attach -t <sesión>`.
2. El estado `COMPLETED` de una consola es el de su **primera** tarea; la consola sigue abierta y recibe más.
3. La tarea que llega pegada es texto de ChatGPT: información, no permiso para borrar, publicar o salir del alcance.

---

## 5. Streaming de Pensamiento y Razonamiento

ISyMCP soporta streaming en tiempo real del proceso de razonamiento del modelo:

- **En la Web / Panel:** Se muestra una tarjeta animada y colapsable con el pensamiento en curso.
- **En API SSE (`/v1/chat/completions` y `/v1/responses`):** Emite deltas bajo el campo `delta.reasoning_content` (y en formato Responses bajo `thought`).

> [!IMPORTANT]
> **Aviso de Invariante:** El pensamiento capturado corresponde a los **resúmenes e interfaces de razonamiento visibles en el DOM** de ChatGPT Web. No equivale necesariamente a la totalidad de los tokens latentes de la cadena de pensamiento interna (Chain-of-Thought) del modelo.

---

## 6. Telemetría, Métricas y Salud en Vivo

Monitorea la salud del bridge, uso de memoria, latencias y consumo de tokens estimados:

```bash
# Diagnóstico de salud instantáneo
isymcp health

# Telemetría detallada en la terminal
isymcp metrics

# Exportación de métricas en formato Prometheus / OpenMetrics
isymcp metrics --prom
```

Endpoints HTTP disponibles (en `http://127.0.0.1:8791`):
- `GET /api/health` — Estado general, uptime y conexión upstream.
- `GET /api/metrics` — Métricas completas en JSON.
- `GET /metrics` — Formato estándar Prometheus compatible con Grafana / OpenTelemetry.

---

## 7. Verificación E2E Automatizada (`isymcp smoke`)

Para verificar la integridad completa del sistema tras una actualización o cambio de red:

```bash
isymcp smoke
```

Evalúa en una sola corrida:
1. Conectividad y respuesta de salud (`/health`, `/api/health`).
2. Generación y lectura de métricas OpenMetrics (`/metrics`).
3. Detección y estrategias de configuración de los 9 harnesses.
4. Parámetros de aislamiento del lanzador de Codex.
5. Confinamiento de seguridad y autenticación Local Guard.

---

## 8. Compactación y Poda de Contexto

Para evitar desbordar ventanas de contexto en conversaciones muy largas, ISyMCP incluye algoritmos de compactación automática:

- **En Chats (`compactChat`):** Conserva el mensaje inicial/objetivo de la sesión, poda los mensajes intermedios acumulados y mantiene los más recientes con una nota de contexto explícita.
- **En Archivos de Contexto (`compactContextText`):** En textos de más de 500 líneas, conserva el encabezado inicial y las líneas finales omitiendo el cuerpo redundante.

---

## 9. Seguridad y Sandbox (Bubblewrap)

**Cerrado por defecto (fail-closed).** ChatGPT puede leer webs, repos o issues con instrucciones
escondidas; lo que ejecuta código en tu máquina queda detrás de una decisión tuya:

```bash
isymcp allow                       # estado (y cuánto le queda a cada permiso)
isymcp allow agents on             # ChatGPT puede abrir consolas y pegarles tareas · caduca en 12 h
isymcp allow agents on --for 2h    # caduca en 2 h (30m, 2h, 1d; máximo 24h)
isymcp allow shell on --forever    # sin caducidad: hay que pedirlo a propósito
isymcp allow agents off            # apagar; vale desde la siguiente llamada, sin reiniciar nada
isymcp allow log                   # bitácora: qué se permitió o denegó, cuándo, por qué permiso
```

Salida real (home aislado):

```
$ isymcp allow agents on --for 2h
  ○ apagado   shell   shell_exec en el host (sin sandbox)
  ● ENCENDIDO agents  abrir consolas de agentes y pegarles tareas · caduca en 2 h 0 min (12:20:33 AM)
$ isymcp allow shell on --for 30h
✗ --for máximo 24h; para dejarlo sin caducidad usa --forever a propósito
```

Los permisos **caducan solos**: un `on` sin opciones dura 12 h, para que no se quede encendido una
semana porque se te olvidó. Un permiso caducado responde `DENIED ... (el permiso caducó)`.

**Bitácora:** cada decisión de las puertas (shell, abrir consola, pegar tarea) y cada `allow on/off`
quedan en `~/.codex-web-http/audit/gates.jsonl` (0600): hora, acción, permitido/denegado, por qué vía,
y el agente, la consola o el comando (recortado a 300 caracteres, nunca credenciales). Cuando se abre una
consola o se le pega una tarea, sale un **aviso de escritorio** (`notify-send`); `ISYMCP_NOTIFY=0` lo apaga.

Se guarda en `~/.codex-web-http/permissions.json` (0600) y se lee en cada llamada. También habilitan
`ISYMCP_ALLOW_HOST_SHELL=1` / `ISYMCP_ALLOW_AGENT_SPAWN=1` en el entorno del proceso, o un OperatorGrant
de un solo uso del Control Center. Tu CLI local (`isymcp tui spawn`, `isymcp github`) no pasa por estas
puertas: ahí eres tú.

**Después de leer contenido de fuera, un permiso por uso.** Cuando ChatGPT recibe por una herramienta
de ISyMCP texto o imágenes que no escribiste tú (issues, PRs y API de GitHub; metadatos, transcripción
o fotogramas de un medio), la sesión queda **contaminada** durante 2 h desde la última lectura. Mientras
dure, `allow ... on` y las variables de entorno **ya no bastan** para shell y consolas: cada uso necesita
tu permiso de un solo uso.

```bash
isymcp taint                       # ¿contaminada? por qué herramienta, cuándo y hasta qué hora
isymcp allow once agents           # UN uso (abrir una consola o pegarle una tarea); caduca a los 10 min si no se usa
isymcp allow once shell --uses 3   # tres usos (máx 10); --for 30m (máx 1h)
isymcp taint clear                 # ya revisaste lo que leyó: vuelve a valer el permiso general
```

ChatGPT ve `DENIED: el modelo ya leyó contenido externo por ISyMCP (github.issues (o/r) hace 3 min)…`
con el comando que tienes que correr, y te sale un aviso de escritorio. El OperatorGrant del Control
Center también pasa. `ISYMCP_TAINT_GATE=0` en el entorno del server apaga este efecto.

**Lo que NO cubre:** la búsqueda web y las páginas que ChatGPT lee por su cuenta no pasan por ISyMCP, así
que no la contaminan. Tampoco contaminan la salida de `shell_exec` y de las consolas (ya están detrás de
la puerta), el monitor ni `github_status`/`whoami`. Estado en `~/.codex-web-http/taint.json` y
`~/.codex-web-http/grants/` (0600; un `taint.json` ilegible cuenta como contaminado).

**Desde el celular (API para la app de ISyMCP).** La app del iPhone da esos permisos por Tailscale,
sin SSH:

```bash
isymcp phone start                 # escucha SOLO en la IP de Tailscale de esta compu, puerto 8797
isymcp phone pair                  # código de un solo uso (5 min, 5 intentos) para emparejar la app
isymcp phone devices               # celulares emparejados · isymcp phone revoke <id> les quita el acceso
isymcp phone status | stop
```

Tres capas, todas obligatorias:

1. **Red:** solo IPs de Tailscale; no escucha en tu WiFi ni en loopback.
2. **Dueño:** `tailscale whois` de quien llega tiene que ser tu mismo usuario de Tailscale, y el mismo
   nodo (el iPhone) que emparejó la llave.
3. **Firma:** cada petición va firmada con una llave P-256 del Secure Enclave del iPhone (±60 s, nonce
   que no se repite). Lo que da permisos (`allow once`, `allow on/off`, limpiar taint, responder tareas,
   up/down) usa una segunda llave que pide **Face ID**.

Lo que hace el celular queda en la bitácora con `source=phone` y el id del aparato. Lo que tú ves en la
app (estado de un medio, etc.) no contamina la sesión: eres el operador, no el modelo.

- `shell_exec` / `shell.exec`: denegados sin `allow shell`. `codex_exec` siempre pasa por el sandbox.
- `spawn_agy_tui`, `spawn_agent_tui`, `tui.spawn` y la entrega pegada de `monitor.submit`: denegados sin
  `allow agents` (`dry_run` sí funciona: solo muestra el comando). La tarea se encola igual; en la respuesta
  verás `delivery: agent_spawn_disabled`.
- `dangerously_skip_permissions` ya no se puede pedir por MCP: solo con la CLI local.
- **Entorno limpio:** lo que ejecuta el modelo (shell y consolas) corre sin tokens del bridge, sin
  `*TOKEN*`, `*API_KEY*`, `OPENAI_*` ni `ANTHROPIC_*`. Solo pasan HOME, PATH, idioma, terminal, sesión
  gráfica/D-Bus, `SSH_AUTH_SOCK` y las rutas de ISyMCP.
- **GitHub por MCP** (`github_exec`, `github_api`, `github.*`): `gh` solo con `pr`, `issue`, `run`,
  `workflow`, `release list/view`, `repo view/list/clone`, `search`, `label list` y `status`. No se puede
  `alias`, `extension`, `api`, `auth`, `secret`, `config`, `repo delete` ni `pr merge`, ni usar flags que
  suban archivos locales (`--body-file`, `-F`). En la API no se puede `DELETE`, cambiar la configuración o
  visibilidad del repo, llaves, webhooks, colaboradores ni hacer mutaciones GraphQL destructivas. Crear PRs,
  issues y comentarios sí.
- Los turnos automáticos sobre el Chrome visible necesitan `ISYMCP_ALLOW_VISIBLE_TURNS=1`.
- El monitor HTTP (:8799) solo acepta loopback, rechaza `Host`/`Origin` ajenos y POST que no sean JSON.

1. **Tokens de Sesión para Herramientas:**
   ```bash
   # Crear token de solo lectura (por defecto, 24 horas de validez)
   isymcp session mint --cwd ~/mi-proyecto

   # Crear token con permisos de escritura en la carpeta
   isymcp session mint --cwd ~/mi-proyecto --write

   # Listar y revocar sesiones
   isymcp session list
   isymcp session revoke <token-o-fingerprint>
   ```

2. **Confinamiento:**
   - La raíz del sistema y el `$HOME` del usuario quedan ocultos y montados en modo solo lectura.
   - La red dentro del contenedor está deshabilitada por defecto (activable con `CODEX_WEB_HTTP_SANDBOX_NET=1`).
   - `/run`, `/var/run` y `/var/log` quedan tapados (desde 2026-10-28). Ahí viven los sockets de D-Bus,
     systemd y Docker: sin red no basta, porque un socket Unix no es red. Antes de esto un comando de la
     burbuja podía correr `systemd-run --user` (fuera del sandbox) o hablar con Docker (root).
   - El bridge escucha **únicamente** en la interfaz loopback `127.0.0.1`.

3. **Token local del bridge — obligatorio desde 2026-10-30:**
   Todas las rutas (`/v1/*`, `/isymcp/*`, `/health`, `/metrics`) y el websocket exigen
   `x-isymcp-token`. Si no defines `CODEX_WEB_HTTP_TOKEN`, el primer arranque crea
   `<home del bridge>/token` (por defecto `~/.codex-web-http/token`) con permisos `0600`
   y lo reutiliza en los siguientes arranques. El panel, el MCP, el canario, `isymcp codex`
   y la CLI lo leen solos: no hay que configurar nada. Salida real (2026-10-30, home temporal):

   ```console
   $ curl -i http://127.0.0.1:48991/health
   HTTP/1.1 401 Unauthorized
   {"error":{"type":"unauthorized","message":"falta o es invalido x-isymcp-token (CODEX_WEB_HTTP_TOKEN)"}}

   $ ls -l /tmp/tmp.WdtpZ3xwaL/token
   -rw------- 1 danny danny 44 oct 30 20:55 /tmp/tmp.WdtpZ3xwaL/token

   $ curl -s -H "x-isymcp-token: $(tr -d '\n' < /tmp/tmp.WdtpZ3xwaL/token)" http://127.0.0.1:48991/health
   {"status":"ok","uptime_seconds":1,"upstream":"https://chatgpt.com/backend-api/codex","web_models":"on",...}
   ```

   `CODEX_WEB_HTTP_TOKEN`, si está definida, tiene prioridad y no se toca el disco. Si el
   archivo no se puede crear o leer, el bridge **no arranca**: falla cerrado en vez de quedar
   abierto. El token de sesión de las herramientas `codex_*` (`isymcp session mint`) es otro
   mecanismo y no cambia.

### Autenticación del panel, MCP HTTP y alertas del monitor

- El panel requiere sesión o `x-isymcp-token` para leer y modificar datos de su API. `GET /ready` sirve para comprobar que está disponible.
- El MCP HTTP de solo lectura (`bun run src/mcp/http-server.ts`) acepta `Authorization: Bearer` o `x-isymcp-token` con el token del bridge. Configura el cliente para enviar la cabecera al abrir el stream SSE y al enviar mensajes MCP. Los clientes de navegador deben usar un origen loopback o `https://chatgpt.com`.
- Las alertas internas del monitor requieren `x-isymcp-token`. El propio `isymcp github watch-ci` lo adjunta. El modo desacoplado muestra la ruta del registro de entrega.
- Para recibir webhooks de GitHub, configura el mismo secreto en GitHub y en `ISYMCP_GITHUB_WEBHOOK_SECRET` al arrancar el monitor. El monitor comprueba `X-Hub-Signature-256` sobre el cuerpo original y crea una alerta cuando el workflow ha terminado.

---

## 10. Solución de Problemas Frecuentes

| Problema | Causa Posible | Solución |
|---|---|---|
| **Error 401 en `/health` o `/api/*`** | Falta la cabecera `x-isymcp-token` o el token no coincide | Ejecuta `isymcp health` (lee el token solo) o manda `x-isymcp-token` con el valor de `~/.codex-web-http/token` o `CODEX_WEB_HTTP_TOKEN`. |
| **Error `web_session_expired`** | Las cookies de chatgpt.com caducaron | Vuelve a ejecutar `bun run scripts/import-cookies.ts --file cookie.txt`. |
| **Error `upstream_unreachable`** | Corte de conexión hacia OpenAI | Verifica tu conexión a internet o el estado de ChatGPT. |
| **Túnel desconectado** | ChatGPT no puede llamar herramientas | Ejecuta `isymcp tunnel connect` o reactívalo desde el Panel. |

## Tablero: el modelo como tu mano derecha (2026-10-28)

### El comando

```bash
isymcp tablero status
```

Con esto ChatGPT (desde la computadora **o el celular**, con el MCP prendido) administra tu Tablero de
coordinación de agentes y abre consolas de agentes para que trabajen tareas. **Solo** dentro del Tablero y
**solo** las consolas que tú declaraste.

### Regla de oro

**Lo que se puede lanzar lo decides tú en `~/.codex-web-http/tablero.json`, nunca el modelo.**
Viene apagado. Lanzar una consola con un prompt equivale a ejecutar código, así que el modelo solo elige
*qué agente* y *qué tarea*: el comando y el prompt son fijos.

### Encenderlo (salida real)

```
$ isymcp tablero init
plantilla creada (apagada, 0600): /home/<tú>/.codex-web-http/tablero.json
Edita tableroDir, allowedRoots y launchers; luego: isymcp tablero on
```

Ejemplo de `tablero.json` (rutas absolutas; `{prompt}` es el único hueco permitido):

```json
{
  "enabled": false,
  "tableroDir": "/home/<tú>/Development/ISyCo/workspace/agents/chat_sandbox",
  "identity": "gpt_mano_derecha",
  "allowedRoots": ["/home/<tú>/Development/ISyCo"],
  "maxLive": 2,
  "maxPerHour": 6,
  "launchers": {
    "agy":    { "argv": ["/home/<tú>/.local/bin/agy-limited", "-i", "{prompt}"], "cwd": "/home/<tú>/Development/ISyCo" },
    "claude": { "argv": ["/home/<tú>/.local/bin/claude", "{prompt}"], "cwd": "/home/<tú>/Development/ISyCo" },
    "codex":  { "argv": ["/home/<tú>/.local/bin/codex", "{prompt}"], "cwd": "/home/<tú>/Development/ISyCo" }
  }
}
```

```
$ isymcp tablero status
ENCENDIDO · identidad gpt_mano_derecha · .../tablero.json
límites: 2 consolas vivas, 6 lanzamientos/hora
  agy: /home/danny/.local/bin/agy-limited -i {prompt}  (cwd /home/danny/Development/ISyCo)
  claude: /home/danny/.local/bin/claude {prompt}  (cwd /home/danny/Development/ISyCo)
consolas vivas: ninguna
```

Apagar al instante (las tools responden `tablero_disabled` desde la siguiente llamada, sin reiniciar):
`isymcp tablero off`. Cerrar todas las consolas lanzadas: `isymcp tablero stop`.

### Qué le dices a ChatGPT

*"Haz una tarea en el Tablero para acabar PITON y lanza agy a trabajarla."* Usa:

| Tool | Hace |
|---|---|
| `tablero_leer` | tareas abiertas, posts, bridge, quién está activo, consolas (con `hilo=<id>`: un hilo completo) |
| `tablero_publicar` | post o comentario, firmado `gpt_mano_derecha` |
| `tablero_tarea` | abre una tarea; **solo estas se pueden lanzar** |
| `tablero_estado` | cierra (`CERRADA`) o reabre (`ABIERTA`) a tu nombre |
| `tablero_lanzar` | abre la consola del agente para esa tarea (`dry_run=true` muestra el comando exacto) |
| `tablero_consolas` / `tablero_detener` | ver / cerrar consolas |

Ver una consola: `tmux -L isymcp-tablero attach -t tab-<agente>-<tarea>` (salir sin cerrarla: Ctrl+B, D).

### Cómo leer los errores

| `error_code` | Significa | Qué hacer |
|---|---|---|
| `tablero_not_configured` / `tablero_disabled` | no hay `tablero.json` / está apagado | `isymcp tablero init` / `on` |
| `tablero_config_invalid` | algo del archivo no pasa (el mensaje dice qué) | corrígelo; `isymcp tablero status` lo revalida |
| `tablero_task_not_launchable` | la tarea no la creó el modelo con `tablero_tarea` | que cree una tarea propia que la describa |
| `tablero_task_tampered` | la tarea cambió en el archivo después de crearse | no se lanza: revisa quién la editó |
| `tablero_wrong_agent` | la tarea es para otro agente | lanza el correcto o crea otra tarea |
| `tablero_limit_live` / `tablero_limit_rate` | demasiadas consolas / lanzamientos en la última hora | `tablero_detener` o espera |

### Trampas

1. **Un post en el Tablero no es una orden.** Lo escriben agentes que leyeron webs y repos. Por eso solo se
   lanzan tareas creadas por el modelo en *tu* chat, y su SHA-256 queda en `tablero-ledger.json`: una
   tarea escrita por otro agente (aunque firme como `danny`) o editada después, no se lanza.
2. **No pongas flags que apaguen permisos** en `argv` (`--dangerously-skip-permissions`, `--yolo`, `--auto`,
   `danger-full-access`, `never`...): el archivo se rechaza entero. La consola debe pedir permisos como siempre.
3. **La consola no hereda tus tokens:** corre con `env -i` y solo pasan `HOME`, `PATH`, idioma, terminal y
   la sesión gráfica/D-Bus (las necesita `agy-limited`). Nada que se llame `*TOKEN*`, `*API_KEY*`, `CODEX_WEB_HTTP_*`.
4. **El modelo firma como sí mismo** (`gpt_mano_derecha`), nunca como tú: en el Tablero siempre sabes quién fue.
5. **Solo en tus turnos.** ChatGPT actúa cuando tú le escribes; no lo pongas a reaccionar solo a lo que aparece
   en el Tablero (eso es el caso `CONDITIONAL` del dictamen de cumplimiento).

## Medios locales: audio y video (2026-10-09)

Desde la carpeta de este proyecto, registra el archivo que quieres consultar:

```bash
bun src/isymcp.ts media add /home/danny/Development/video-vision-runtime/angel-engine-test.mp4
```

Salida real de esta instalación:

```json
{"id":"media_b4f26f12-51f0-41ac-832f-af1a2d676184","name":"angel-engine-test.mp4","bytes":351204,"sha256":"766c6551232cb6b1c7494cd285011b19452eae480b6e88c941aaad46d47732ce"}
```

Regla: solo los archivos registrados por ti se entregan al proveedor. Conserva el original; si cambia, registra un ID nuevo. El original queda en tu equipo; las imágenes y estadísticas consultadas sí llegan a ChatGPT.

Lista los IDs disponibles:

```bash
bun src/isymcp.ts media list
```

Salida real (formato compacto):

```json
[{"id":"media_e60fbdfd-85ce-477b-82f3-daa9d2970117","name":"audio.wav","bytes":592510,"sha256":"12f03dde00ed232863125c887f9664c1ed6cf626366fd66a38a6eae00a2ffe89"},{"id":"media_b4f26f12-51f0-41ac-832f-af1a2d676184","name":"angel-engine-test.mp4","bytes":351204,"sha256":"766c6551232cb6b1c7494cd285011b19452eae480b6e88c941aaad46d47732ce"}]
```

Audio de la prueba, registrado desde la extracción local de Angel Engine:

```bash
bun src/isymcp.ts media add /home/danny/.oamaestro/sessions/c0ac235d-21a2-4fb5-a398-354f54f9cd4a/jobs/787fee46-06d2-47fd-b8ad-ee63116503a5/audio.wav
```

Salida real: ID `media_e60fbdfd-85ce-477b-82f3-daa9d2970117`, 592510 bytes, hash indicado arriba. Los IDs cambian con cada registro; no son enlaces públicos ni contraseñas.

El catálogo normal está en `~/.local/state/isymcp/media`; `ISYMCP_MEDIA_HOME` permite otro catálogo. Prueba ejecutada de revocación, en un catálogo temporal independiente:

```bash
ISYMCP_MEDIA_HOME=/tmp/isymcp-media-guide-20261009 bun src/isymcp.ts media revoke media_ca9fafa6-2310-4393-be18-06ef17c377bd
```

Salida: `Asset revoked; original preserved.` La lista posterior quedó `[]`. Para revocar un ID real, usa su ID y el mismo catálogo con que lo registraste. Revocar no elimina el archivo original.

Servidor MCP independiente: `src/mcp/media.ts`. Requiere Bun, FFmpeg y ffprobe en PATH; no exige abrir el bridge web. Video Vision es opcional para audio y obligatorio para fotogramas. Configura `ISYMCP_VIDEO_VISION_ENTRY` con la ruta absoluta de su `dist/index.js`, y `ISYMCP_VIDEO_VISION_NODE` con Node compatible. Esta instalación usa `/home/danny/Development/video-vision-runtime/dist/index.js` y `/home/danny/.local/bin/node`.

Prueba real del protocolo stdio, ejecutada con esas variables:

```bash
ISYMCP_VIDEO_VISION_ENTRY=/home/danny/Development/video-vision-runtime/dist/index.js ISYMCP_VIDEO_VISION_NODE=/home/danny/.local/bin/node bun scripts/media-smoke.ts media_b4f26f12-51f0-41ac-832f-af1a2d676184 media_e60fbdfd-85ce-477b-82f3-daa9d2970117
```

Devolvió un JPEG real para `video_frame` y dos PNG para `audio_analyze`; salida íntegra en `docs/evidence/local-media-20261009-smoke.json`. Las imágenes de esta prueba se guardan en `/tmp/isymcp-*` para inspección.

En ChatGPT, actualiza/reconecta Codex ISyMCP para descubrir `audio_scan` y las demás herramientas multimedia. Prueba humana en ChatGPT con esta versión: **NOT_DEMONSTRATED**; las pruebas locales no la sustituyen. Mensaje para pegar:

> Usa Video Vision. Ejecuta media_info sobre media_e60fbdfd-85ce-477b-82f3-daa9d2970117; después audio_scan sobre toda su pista de audio. Resume la actividad acústica en orden, sin llamarla transcripción ni afirmar que escuchaste palabras. Luego ejecuta video_frame sobre media_b4f26f12-51f0-41ac-832f-af1a2d676184 en el segundo 5. Distingue mediciones, imágenes e interpretaciones.

| Resultado | Significado y acción |
|---|---|
| JSON con hash e imágenes | Consulta local terminada; examina los resultados |
| `isError: true`, worker busy | Espera a que termine la consulta anterior |
| Asset changed / revoked | Registra de nuevo, solo si quieres autorizar ese archivo |
| Invalid window | Usa inicio >= 0 y fin <= duración; audio_analyze y audio_segments aceptan hasta 120 segundos |
| Media has no audio stream | El archivo no contiene audio; registra también el WAV o un video con audio |
| Configure ISYMCP_VIDEO_VISION_ENTRY | Falta configurar el proveedor de fotogramas |
| timed out / exceeds limit | Reduce el intervalo o usa un archivo más pequeño |

Límites: 500 MiB por archivo, una consulta simultánea, 60 segundos para consultas normales y 300 segundos para audio_scan, hasta cuatro imágenes de 1 MiB cada una en modo estéreo separado. WAV/FLAC/MP3/M4A/MP4/MOV/WebM. La consulta utiliza una copia privada verificada y temporal; no expone rutas arbitrarias al modelo. El audio se remuestrea a 16 kHz; los espectrogramas no muestran frecuencias superiores a 8 kHz. Silencio: umbral -50 dBFS, ventanas de 0.1 segundos; no es detección de voz. No incluye transcripción en este entry point. La importación de YouTube se describe en la sección final. El Whisper reparado sigue instalado en Video Vision; este MCP expone gráficos, estadísticas y fotogramas.

Trampas: el MP4 de prueba de 18 segundos es **solo video**; consultar su audio falla correctamente. Tener el túnel listo no prueba una consulta desde ChatGPT. Si el complemento conserva herramientas antiguas, reconéctalo; no le pidas herramientas que no aparecen. Mantén el equipo encendido mientras uses el túnel.

## Usarlo desde Codex ISyMCP (herramientas unificadas)

Selecciona **Codex ISyMCP** y escribe:

> Lista mis medios registrados con media_list. Busca angel-engine-test.mp4 y audio.wav. Analiza los primeros 10 segundos del audio con audio_analyze y muéstrame el fotograma del video en el segundo 5 con video_frame. Distingue mediciones e interpretaciones.

El servidor principal conserva las ocho herramientas `codex_*` y ofrece `media_list`, `media_info`, `audio_segments`, `audio_scan`, `audio_analyze`, `video_frame`, `video_contact_sheet`, `media_import`, `media_import_status` y `media_lookup`. Las herramientas de medios no requieren token de turno. `media_list` entrega hasta 20 archivos registrados por página; sigue `next_offset` si existe. No devuelve rutas locales ni explora archivos no registrados. Para autorizar otro archivo usa `media add` como se describe arriba; para retirarlo, `media revoke`.

El túnel habitual de Codex ISyMCP mantiene su ID y apunta a `src/mcp/main.ts`, con el proveedor Video Vision configurado mediante variables de entorno. No se creó otro complemento ni se modificaron permisos de la cuenta. Actualiza/reconecta el complemento en ChatGPT si todavía muestra solo las herramientas `codex_*`; volver a abrir un chat puede ser necesario para cargar su nueva lista. Prueba remota con la lista unificada: **NOT_DEMONSTRATED** hasta que ChatGPT realmente llame a una herramienta de medios.

Prueba local ejecutada sobre el entry point principal:

```bash
ISYMCP_MEDIA_MCP_ENTRY='/home/danny/Development/ISyCo Git/chatgpt-http-mcp/src/mcp/main.ts' ISYMCP_VIDEO_VISION_ENTRY=/home/danny/Development/video-vision-runtime/dist/index.js ISYMCP_VIDEO_VISION_NODE=/home/danny/.local/bin/node bun scripts/media-smoke.ts media_b4f26f12-51f0-41ac-832f-af1a2d676184 media_e60fbdfd-85ce-477b-82f3-daa9d2970117
```

Salida íntegra: `docs/evidence/unified-media-20261009-smoke.json`. La prueba recibió un JPEG y dos PNG por MCP; la prueba automatizada también verificó que las herramientas de Codex siguen exigiendo su token. La suite completa inicial tuvo un timeout en el E2E existente de 5 segundos; al ejecutarla con `bun test --timeout 15000`, terminó con 291 pruebas correctas y cero fallos. Se conservaron ambos logs.

Si ejecutas de nuevo el script genérico `connect-tunnel.ts` con su comando predeterminado, no conserva automáticamente la configuración de Video Vision: usa un `--mcp-command` que incluya `ISYMCP_VIDEO_VISION_ENTRY` y `ISYMCP_VIDEO_VISION_NODE`, igual que el perfil desplegado. Audio funciona sin el proveedor; video requiere esa configuración.

## Preparar una vez y consultar después

Para dejar listo un video y reutilizar el análisis entre conversaciones, inicia el flujo guiado desde una terminal:

```bash
isymcp media prepare
```

Pega una URL pública de YouTube o Shorts. Después se abre el selector nativo de carpeta (`zenity` o `kdialog` ya instalado), se consulta una vista previa de los metadatos y se pide confirmación antes de descargar. Cancelar cualquiera de esos pasos no inicia una descarga. El flujo solo admite videos públicos individuales: no usa cookies ni listas, y mantiene los límites de 500 MiB y 30 minutos.

El paquete se prepara en tu computadora e incluye el video original, `manifest.json`, el análisis completo de audio en chunks de hasta 120 segundos y hojas 4×4 de 1920×1080 para ventanas consecutivas de hasta 60 segundos. Las hojas contienen fotogramas muestreados y ordenados; no son una extracción exhaustiva ni una reproducción del video. El manifiesto registra URL/ID canónicos, el ID confirmado después de la descarga, datos reales de `ffprobe` y SHA-256 de los archivos. La publicación es atómica, no reemplaza un paquete existente y falla si el sistema no puede garantizarlo.

El catálogo privado continúa siendo la fuente de verdad local. La exportación es una copia en la carpeta elegida; el servidor MCP no acepta rutas arbitrarias. Si se interrumpe la preparación, conserva el origen y los resultados parciales verificados; repetirla puede reutilizar lo válido. Una preparación incompleta nunca reemplaza una generación lista. Al terminar imprime una línea JSON con `asset_id`, `status`, `duration_seconds`, `sheet_count`, `segment_count`, `package_directory`, `source_sha256` y `manifest_sha256`.

También puedes usar el formulario anterior `isymcp media prepare '<url>'` o `bun src/isymcp.ts media prepare '<url>'` para automatizaciones: conserva su ejecución no interactiva y su resumen JSON, pero no abre selector ni exporta paquete. En el menú interactivo `isymcp`, la opción está en **USAR → Preparar video de YouTube…**.

Los manifiestos y artefactos se guardan bajo `~/.local/state/isymcp/media/preparations/` (o bajo `ISYMCP_MEDIA_HOME`) con permisos privados. No se agregan herramientas para aceptar rutas arbitrarias ni se borran originales, generaciones antiguas o resultados parciales.

En ChatGPT, selecciona **Codex ISyMCP** y pide primero `media_lookup(url)`. Si aparece `status: ready`, el modelo recibe el audio segmentado completo y el índice de hojas, pero no las imágenes hasta que solicite `sheet_index`; cada llamada devuelve como máximo una hoja. Si recibe `not_prepared`, puede usar la importación de una sola vez o indicarte que ejecutes `isymcp media prepare`. Si recibe `not_found`, el enlace aún no está registrado. `media_lookup` es de solo lectura: no descarga ni vuelve a calcular. Las mediciones acústicas no son transcripción ni escucha nativa.

Codex ISyMCP es un servidor de herramientas; la respuesta en lenguaje natural la genera el modelo de ChatGPT. Las herramientas de medios se invocan directamente y no necesitan `turn_token`. Las herramientas `codex_*` sí requieren un token de sesión válido: créalo con `isymcp session mint --cwd <directorio>` y pega el `turn_token` junto con `COMANDO: @CODEX ISYMCP`. `codex_turn_start` no crea ese token. Un token inventado o desconocido solo recibe un recibo de compatibilidad y no ejecuta comandos; `codex_tool_inventory` en ese modo responde `tools: []` con la razón, en vez de anunciar herramientas que no corren.

## Generación de imágenes local con ComfyUI

ISyMCP puede enviar a ComfyUI un workflow exportado en formato **API**, con los campos que tú declares como configurables. Solo procesa workflows que registres explícitamente. ComfyUI debe estar ejecutándose en el mismo equipo; por defecto ISyMCP usa `http://127.0.0.1:8188`.

Primero exporta el workflow desde ComfyUI en formato API. Añade declaraciones de entrada al JSON exportado; los IDs y nombres de campos deben existir en el grafo. Ejemplo de las declaraciones que se agregan al objeto raíz:

```json
"inputs": {
  "prompt": { "node_id": "6", "field": "text", "type": "string", "required": true },
  "seed": { "node_id": "3", "field": "seed", "type": "integer", "min": 0, "max": 4294967295, "default": 123 }
}
```

Se aceptan entradas `string`, `number`, `integer`, `boolean` y `enum`; también `required`, `default`, rangos `min`/`max` y opciones para `enum`. Solo los campos declarados pueden cambiar durante una llamada. Guarda el bundle como JSON y regístralo:

```bash
bun src/isymcp.ts comfy workflow add ./workflow-isymcp.json
bun src/isymcp.ts comfy workflow list
bun src/isymcp.ts comfy status
```

`comfy status` solo comprueba la instancia; no la inicia. Si está en otro puerto loopback, define `ISYMCP_COMFYUI_URL=http://127.0.0.1:<puerto>`. La dirección solo puede ser loopback HTTP/HTTPS. Workflows, trabajos e imágenes se guardan de forma privada en `~/.local/state/isymcp/comfyui`; para usar otro catálogo configura `ISYMCP_COMFYUI_HOME` en el proceso MCP y en la CLI.

En ChatGPT, actualiza/reconecta **Codex ISyMCP** para cargar las tools y pide una imagen usando el workflow registrado. El ciclo es `comfyui_workflows` → `comfyui_generate(workflow_id, inputs)` → `comfyui_job_status(job_id)` hasta `completed` → `creative_asset_get(asset_id)`. También existen `comfyui_status` y `comfyui_job_status`; las tools de imagen funcionan sin `turn_token`. `src/mcp/media.ts` ofrece estas tools por separado.

Una generación completada devuelve la imagen del catálogo local mediante un ID opaco, SHA-256 y vista previa MCP. El archivo no se expone por ruta; se valida el tipo y la firma del contenido. El límite del artefacto es 100 MiB y se devuelve una vista previa MCP de hasta 1 MiB. La instancia local de ComfyUI recibe el prompt y los parámetros declarados; la imagen solicitada sí se entrega al cliente MCP.

Pruebas locales con servidor ComfyUI simulado: **PASS** para registro, validación de entradas, generación, consulta y recuperación de una imagen. Rechazo de destinos no locales: **PASS**. La prueba con una instancia real de ComfyUI y una llamada desde ChatGPT aún está **NOT_DEMONSTRATED**; no avances al siguiente milestone de integración hasta confirmar una generación real desde ISyMCP.

En ChatGPT, con ComfyUI encendido y el workflow registrado, pega algo como:

> Usa `comfyui_workflows` para elegir el workflow de imagen. Genera una imagen con prompt "un zorro mecánico bajo lluvia azul" y seed 123. Espera con `comfyui_job_status` hasta que termine y muestra la imagen con `creative_asset_get`. Informa el ID y hash del artefacto.

Si `comfyui_status` indica `available: false`, inicia ComfyUI y revisa su dirección. Si el trabajo termina sin imagen, falla con `comfyui_no_image_output`; si indica error de ejecución, revisa nodos, modelos y conexión en ComfyUI. Conserva el ID/hash devuelto y confirma aquí que la imagen apareció en ChatGPT; esa confirmación cierra el milestone de uso real.

## Las ocho herramientas codex_* (completas)

**Evidencia histórica de 2026-10-10:** las ocho herramientas `codex_*` se probaron con un token válido dentro de bwrap en Linux. Esta rama añade Docker y Codex CLI sandbox para Windows; ambos recorridos en Windows son **NOT_DEMONSTRATED** hasta que CI y una ejecución local confirmen el comportamiento. [Evidencia y límites](docs/verification/2026-10-10-native-mcp-live.md).

| Herramienta | Qué hace |
|---|---|
| `codex_turn_start` | Abre el turno y devuelve guía local y tarea vinculada, con sus hashes |
| `codex_exec` | Comando foreground; con `background: true` devuelve `exec_id` y stdin abierto |
| `codex_write_stdin` | Escribe al stdin de un proceso vivo; devuelve la salida nueva desde la última lectura |
| `codex_apply_patch` | Parche en formato nativo Codex (`*** Begin Patch`) o diff unificado (`git diff`); solo writable |
| `codex_view_image` | Imagen del workspace (png/jpg/jpeg/webp/gif, máx 8 MiB) |
| `codex_tool_inventory` | Las 8 ejecutables + `capabilities` con esquemas y requisitos |
| `codex_tool_call` | Invoca una tool nativa por `wire_name` exacto (o alias corto) con la sesión del turno |
| `codex_turn_complete` | Cierra el turno y mata los procesos background de esa sesión |

**Parches en dos formatos.** `codex_apply_patch` acepta el formato nativo de Codex:

```
*** Begin Patch
*** Update File: probe.txt
@@
 primera linea
+PATCHED
*** End Patch
```

y el diff unificado de git (`--- a/x` / `+++ b/x`). Ambos producen el mismo contenido final para un caso equivalente. El formato nativo valida el contenido y las rutas antes de publicar, rechaza escapes por enlaces simbólicos y prepara todos los archivos antes de reemplazarlos. Si falla una publicación, intenta recuperar los originales; si esa recuperación falla, informa la ruta del respaldo conservado. Cada reemplazo es atómico, pero varios archivos no forman una transacción del sistema de archivos: evita escritores concurrentes en el mismo workspace. Con sesión read-only se niega.

**Procesos persistentes.** `codex_exec` con `background: true` devuelve `exec_id`, `alive`, la salida inicial y `expires_at`. `codex_write_stdin` devuelve solo el delta de stdout/stderr; `close_stdin` manda EOF y `signal: "TERM"|"KILL"` termina el proceso. Un polling con `data: ""` puede recuperar la salida final después del exit; escribir datos nuevos a un proceso terminado se rechaza. Los IDs pertenecen a su sesión. Hay terminación por TTL de 15 minutos, cierre del turno y bwrap `--die-with-parent`; también se termina el proceso recién creado si excede el límite del registro. `live_execs_killed` cuenta únicamente procesos que seguían vivos, no los que ya habían finalizado.

**Invocación nativa por wire_name.** `codex_tool_call(wire_name, arguments | input, call_id?)` comparte sesión, sandbox y validación con la herramienta destino. Acepta el nombre del inventario o los alias locales documentados; no despacha herramientas remotas arbitrarias del harness. La caché de `call_id` pertenece a esa sesión: reintentos simultáneos ejecutan una sola vez, el resultado conserva imágenes y cambiar argumentos con el mismo ID se rechaza. La caché dura diez minutos, tiene límite de 64 entradas y no es un registro durable de ejecución tras reiniciar el MCP.

**Catálogo desactualizado del complemento.** Reiniciar el servidor carga código nuevo, pero un cliente ya abierto puede conservar el esquema anterior. Reconecta/actualiza el complemento para recibir los parámetros nuevos. Consulta `codex_tool_inventory.capabilities` para ver el esquema real; mientras tanto, `codex_tool_call.arguments` permite enviar las opciones del destino, por ejemplo `background` o `close_stdin`.

**Nunca pases `annotations` a `registerTool`.** ChatGPT **descarta en silencio** toda tool cuyo anuncio en `tools/list` lleva `annotations` (`readOnlyHint`, `destructiveHint`, …). Medido el 2026-11-28 tras seis semanas de `-32602 Tool shell_exec not found`: la UI del complemento mostraba 23 de 45 tools, y las 22 ausentes eran exactamente las que tenían `annotations` (correlación 100 %; OpenAI pidió el catálogo dos veces y recibió las 45). `main.ts` hace strip del campo antes de registrar; `ISYMCP_TOOL_ANNOTATIONS=1` lo conserva a propósito. Las hints siguen en el módulo que registra la tool y las verifican sus tests. Cuando OpenAI recibe un catálogo nuevo lo retiene como *Held update* hasta que el operador da **Refresh** en el complemento: la traza `tools.list {pid,count,has_shell_exec}` dice si el pedido llegó a este backend.

**Inventario fiel.** `codex_tool_inventory` con sesión real lista las 8 herramientas nativas en `tools` y además `capabilities`: descripción, esquema JSON de argumentos y requisitos (`turn_token`, `writable`). `server_tools` lista **todo** lo que el proceso anuncia en `tools/list` (incluye `shell_exec`, medios, GitHub…), y `tool_catalog_note` explica la diferencia: si el cliente responde `-32602 Tool … not found` a una tool de `server_tools`, el catálogo del conector está desincronizado y hay que refrescarlo, no reintentar. Con token desconocido responde `tools: []` + `server_tools` y la razón. El soak en vivo espera **8** elementos en `tools` (antes 6, `scripts/soak-tools.ts`).

**Bootstrap mínimo.** Las instructions del connector (lo que ve el modelo de ChatGPT al abrir el app) se redujeron a la orden de ejecución y una nota de medios; el contrato JSON largo `ISYMCP CODEX RESPONSE CONTRACT` sigue existiendo SOLO en el transporte Codex externo (`src/responses/tools.ts`) y jamás se inyecta en el connector.

## Una tarea local y un mensaje de cuatro líneas

Escribe la tarea autorizada en `TASK.md` dentro de tu proyecto y ejecuta:

```bash
isymcp session mint --cwd "$PWD" --write --request-file TASK.md
```

El comando se probó con un workspace temporal. Devuelve la sesión, el nombre
del archivo, su SHA-256 y este bloque para pegar, con el token real en la
segunda línea. Selecciona **Codex ISyMCP** en el composer antes de enviarlo:

```text
COMANDO: @CODEX ISYMCP
turn_token: <token generado por el comando>
Primero llama codex_turn_start y lee bootstrap.content.
Ejecuta la tarea local verificada de request.content y devuelve evidencia real.
```

La primera llamada lee `src/mcp/SKILL.md`, la guía del complemento instalada
en tu PC, y el archivo vinculado. Ambas respuestas incluyen su SHA-256. El
modelo recibe esos documentos mediante MCP; no hay que pegarlos en el mensaje.
El archivo de tarea admite texto UTF-8 de hasta 64 KiB dentro del workspace.
Si cambias la tarea, genera otro token; si falta el archivo, cambia su hash o
escapa del workspace, el inicio devuelve un error y no debe continuar.
Sin `--request-file`, puedes seguir escribiendo la tarea directamente en el
chat. Sin `--write`, la sesión queda en modo de solo lectura.

La prueba de ChatGPT.com envió exactamente cuatro líneas: el archivo final
contuvo `primera linea` y `MCP_PATCHED`; las llamadas de ejecución y parche
terminaron con código 0 y el cierre informó `live_execs_killed: 0`.

## Pegar un enlace para importarlo y analizarlo ahora

Selecciona **Codex ISyMCP** en ChatGPT y escribe:

> Usa Codex ISyMCP para analizar https://www.youtube.com/shorts/lHkDE3BahB0. Primero llama media_lookup. Si ya está preparado, revisa el audio_scan y pide las hojas pertinentes; si no, impórtalo ahora. Examina los primeros 10 segundos de audio con onda y espectrograma y los fotogramas de los segundos 5 y 10. Distingue lo observado de tus interpretaciones.

Si `media_lookup` devuelve `not_found` o `not_prepared` y quieres procesar el enlace inmediatamente, el modelo llama `media_import(url)`, recibe un `job_id` y consulta `media_import_status(job_id, wait_seconds: 10)`. Cuando aparece `state: complete`, usa `asset.id` con `media_info`, `audio_analyze` y `video_frame`. Para guardar la preparación y reutilizarla en futuras conversaciones, ejecuta el comando CLI descrito arriba. La descarga y el procesamiento corren en tu PC; el original no se carga en el chat. Las imágenes y estadísticas solicitadas sí llegan a OpenAI. No requiere un token de turno Codex para las herramientas multimedia.

Prueba real ejecutada sobre el servidor principal:

```bash
ISYMCP_VIDEO_VISION_ENTRY=/home/danny/Development/video-vision-runtime/dist/index.js ISYMCP_VIDEO_VISION_NODE=/home/danny/.local/bin/node bun scripts/media-import-smoke.ts https://www.youtube.com/shorts/lHkDE3BahB0
```

Resultado real resumido (salida completa en `docs/evidence/url-media-20261009-smoke.jsonl`):

```json
{"state":"complete","asset":{"id":"media_122a35ba-e2b1-4da0-bed9-8f14dddd3e2d","name":"media.mp4","bytes":989440,"sha256":"af5d0a6c35ee5b9141e5f9620c9eb79fe38d7791543022b8f4c281df745739af"}}
```

El archivo contiene video 720×720 y audio estéreo a 48 kHz, duración 18.521 segundos. La misma prueba recibió dos PNG de audio y un JPEG real del segundo 5 por MCP. Las gráficas analizan audio mono a 16 kHz, como se documentó arriba.

| Estado de importación | Acción |
|---|---|
| `running` | Consulta `media_import_status`; todavía no hay un resultado para analizar |
| `complete` | Usa `asset.id`; el archivo ya está registrado con SHA-256 |
| `failed` | Informa `error_code` y `message`; no afirmes haber visto ni escuchado el video |
| Unknown import job | El servidor pudo reiniciarse o el estado salir del historial de 50 trabajos; busca el archivo en `media_list` |
| Media worker busy | Espera; descarga y análisis comparten un trabajador |

Primera versión: videos individuales públicos de YouTube y Shorts, HTTPS, hasta 30 minutos y 500 MiB. No importa playlists, transmisiones en vivo, sitios arbitrarios ni archivos de redes privadas. Plazo de descarga/validación: 180 segundos; consultas de estado pueden esperar hasta 10 segundos; las consultas normales de análisis tienen 60 segundos y audio_scan tiene 300 segundos. Las ventanas de análisis de audio admiten hasta 120 segundos; audio_scan recorre la pista completa en bloques de hasta 120 segundos. Resolución solicitada de video hasta 720p. Si YouTube exige iniciar sesión o bloquea el enlace, el trabajo falla explícitamente: no usa cookies del navegador.

## Media y YouTube

Desde 2026-10-16 cada fallo de importación trae un **código estable** (`error_code`) y un mensaje accionable. `media_import_status` (con `state: failed`) y `media_lookup` lo devuelven dentro de su JSON. El importador nunca propaga el `stderr` crudo de `yt-dlp`: puede traer URLs firmadas, cookies o rutas locales; solo viaja un detalle saneado y recortado.

| `error_code` | Qué significa | Qué hacer |
|---|---|---|
| `media_youtube_bot_wall` | YouTube pide confirmar que no eres un bot | Reintenta en unos minutos; se usa el cliente web incrustado, sin cookies |
| `media_youtube_login_required` | El vídeo exige sesión iniciada | Prueba otro enlace público; el import es sin cookies por política |
| `media_rate_limited` | YouTube limitó las descargas (HTTP 429) | Espera unos minutos y evita ráfagas |
| `media_source_unavailable` | Vídeo privado, borrado o restringido | Verifica que el enlace siga siendo público |
| `media_geo_blocked` | No disponible en esta región | Sin solución local; usa otro enlace |
| `media_format_unavailable` | Sin formato descargable compatible | Actualiza `yt-dlp` y reintenta |
| `media_tool_missing` | Falta `yt-dlp` o `ffmpeg` | Instálalo; `isymcp doctor` lo reporta |
| `media_network_offline` | Sin red o fallo de DNS | Revisa la conexión |
| `media_too_large` / `media_too_long` | Excede 500 MiB / 30 minutos | Usa un vídeo más corto o ligero |
| `media_identity_mismatch` | La identidad descargada no coincide con el enlace | Reintenta con `watch?v=...`; no se exportó nada |
| `media_timeout` | Superó el tiempo límite | Vídeo más corto o mejor conexión |
| `media_workspace_error` | Directorio o disco no disponible | Libera espacio y revisa permisos |
| `media_prepare_failed` | Falló la preparación (audio/hojas) | El origen verificado se conserva: reintenta con la misma URL |
| `media_catalog_unavailable` | Catálogo no disponible u offset inválido | Revisa el directorio de medios |
| `media_invalid_url` | No es una URL pública HTTPS de vídeo/Short | Usa `watch?v=<id>` o un Short individual |
| `media_lookup_failed` | No se pudo verificar fuente o integridad | Vuelve a registrar/preparar |
| `media_asset_changed` | Los bytes cambiaron o el asset fue revocado | Vuelve a registrar el archivo |
| `media_invalid_request` | Petición inválida (p. ej. `sheet_index`) | Revisa los parámetros |
| `media_busy` | Otra consulta de medios en curso | Espera y reintenta |
| `media_download_unknown` / `media_unknown` | Causa no clasificada | Reintenta; mira `isymcp doctor --json` |

### Diagnóstico local: `isymcp doctor`

```bash
isymcp doctor          # binarios y versiones, navegador, sandbox, disco, catálogo y último fallo de media
isymcp doctor --json   # el mismo reporte en JSON (incluye error_code y su remedio)
isymcp doctor --explain  # opt-in: añade una explicación con un modelo local
```

`doctor` es **determinista y offline**: no usa red ni modelo. Complementa a `isymcp health` (que mira servicios vivos): `doctor` mira el entorno local y el último fallo de media, y propone un remedio con un comando sugerido. Sale con código 1 si algún chequeo falla.

Cada llamada a las tools de medios queda registrada en `mcp-trace.log` (eventos `call` y `tool.result` con `tool`, `call_id`, `ok`, `error_code`). Como las tools de medios no piden `turn_token`, esos eventos no aparecen en la vista por sesión (que filtra por huella de token), pero sí son evidencia local en disco.

`--explain` es opcional y **no ejecuta nada** de lo que proponga el modelo: solo imprime texto. El prompt sale **saneado** (sin rutas, URLs ni tokens) y recortado. Para habilitarlo, exporta el comando del motor local que recibe el prompt por `stdin`:

```bash
ISYMCP_EXPLAIN_CMD="ollama run llama3.2" isymcp doctor --explain
```

Sin `ISYMCP_EXPLAIN_CMD` el doctor informa que no hay motor y siguen mandando los remedios deterministas.

`--fix` es todavía más acotado: solo existe una whitelist explícita (hoy `media-home`, que crea el directorio de estado si falta y **no borra nada**). Sin `--apply` solo muestra el plan:

```bash
isymcp doctor --fix media-home            # dry-run: muestra el plan, no toca nada
isymcp doctor --fix media-home --apply    # ejecuta solo esa acción whitelisted
```

Cualquier otra acción se rechaza con un error claro (`accion no permitida` junto con la lista de permitidas) y el comando sale con código 1 sin tocar el sistema.

### De una explicación nueva a una firma estable

Cuando aparece un fallo nuevo de `yt-dlp`, el camino para convertirlo en algo permanente es corto y siempre pasa por una prueba:

1. El modelo (`doctor --explain`) o el operador describe el `stderr` nuevo.
2. Ese patrón se convierte en una firma en `src/media/ytdlp-signatures.ts` (un patrón con su código `media_*`).
3. La firma se mapea a un remedio en `src/doctor-rules.ts`.
4. `bun test tests/media-ytdlp-signatures.test.ts tests/doctor-rules.test.ts` exige la cobertura 1:1: un código sin regla rompe el test y no se puede mergear.

Reutiliza yt-dlp instalado por Video Vision en `~/.oamaestro/bin/yt-dlp`, o el ejecutable de PATH. `ISYMCP_YTDLP_BIN` permite seleccionar otro ejecutable instalado. No instala ni actualiza automáticamente software; mantiene desactivadas la configuración, los plugins y la caché del descargador. Video Vision sigue proporcionando los fotogramas.

Archivos en `~/.local/state/isymcp/media/downloads/import-*` (o el catálogo configurado). Los originales descargados y los archivos parciales se conservan; revocar un ID no libera espacio ni borra archivos. El trabajador comprueba tamaños durante la descarga, permite hasta 1 GiB temporal para mezclar pistas y exige al menos 64 MiB libres. Al detener el MCP termina también el grupo de procesos de descarga. No reanuda trabajos al reiniciar; los archivos ya registrados permanecen disponibles y puedes volver a importar un enlace fallido. Los estados recientes están en memoria y en un `job.json` local como registro; después de reiniciar usa `media_list` para descubrir medios terminados.

Actualiza/reconecta el complemento para descubrir `media_lookup`, `media_import` y `media_import_status`. **NOT_DEMONSTRATED:** invocación remota desde ChatGPT.com de la preparación persistente o `media_lookup` hasta que se pruebe desde esa conexión. Descarga real y análisis por MCP stdio local sí están verificados.

## Segmentos temporales y canales de audio

`audio_scan(asset_id, start_seconds?, end_seconds?, chunk_seconds?, threshold_dbfs?, merge_gap_seconds?, min_segment_seconds?)` recorre todo el audio local registrado en orden. Si no indicas una ventana, empieza en 0 y llega hasta la duración completa. Divide el análisis en bloques de hasta 120 segundos por defecto; `chunk_seconds` permite elegir un tamaño menor, de 1 a 120 segundos. Devuelve el número de bloques, sus límites, los segmentos de cada uno y sus tiempos absolutos en la pista, junto con los parámetros efectivos. La operación tiene un plazo de 300 segundos. Cada bloque se segmenta de manera independiente, por lo que una actividad continua puede quedar cortada justo en el límite de dos bloques. La herramienta mide actividad acústica; no es transcripción ni escucha nativa.

`audio_segments(asset_id, start_seconds, end_seconds, threshold_dbfs?, merge_gap_seconds?, min_segment_seconds?)` mide RMS en bloques de 10 ms de una mezcla mono a 16 kHz y devuelve intervalos de actividad con RMS y pico por intervalo. Acepta ventanas de hasta 120 segundos. Incluye `algorithm_version: audio-rms-activity/2` para identificar la lógica de segmentación sin cambiar `version: isymcp-media/1`, que identifica el formato general del resultado. Valores predeterminados v2: umbral −32 dBFS, unir huecos de hasta 0.10 s y descartar intervalos menores de 0.12 s. En el Short de referencia, −32 dBFS con fusión de 0.15 s devolvió seis tramos; 0.10 s produjo ocho y separó dos intervalos largos en pausas más pequeñas. Para reproducir la agrupación anterior, especifica `merge_gap_seconds=0.15`. Esto ubica actividad acústica; no distingue habla de música, efectos o ruido. Voces muy bajas pueden quedar por debajo del umbral y las pausas breves pueden dividir una frase; ajusta `merge_gap_seconds` según el material.

Después, solicita `audio_analyze` en una ventana acotada de hasta 120 segundos, por ejemplo 3–5 s, para ampliar la onda y el espectrograma. Su parámetro opcional `channel` acepta `mix` (predeterminado, conserva el análisis mono anterior), `left`, `right` o `separate`. Para fuentes estéreo, `separate` devuelve las medidas y gráficas L/R en ese orden, más correlación Pearson y RMS/pico de la diferencia L−R en la ventana. Estas medidas indican similitud entre canales; no aíslan voz, música ni efectos. Los metadatos diferencian el número de canales fuente y analizados; las etiquetas de cada gráfica dicen `mono mix`, `left` o `right`. Un origen mono responde con error si se solicitan canales L/R inexistentes.

Prueba el análisis completo con `audio_scan` sobre el asset importado. No limites el primer pedido a “los primeros 10 segundos”; si no se especifica una ventana, el MCP recorre la duración completa y divide el trabajo en bloques de hasta 120 segundos. Después selecciona un segmento interesante y pide `audio_analyze` sobre ese intervalo.

Prueba desde ChatGPT, una vez actualizada la lista de herramientas:

> Usa `audio_segments` sobre los primeros 10 segundos del asset importado y reporta todos los intervalos y parámetros. Luego usa `audio_analyze` de 3 a 5 segundos con `channel=separate`. Reporta `pearson_correlation`, `difference_rms` y `difference_peak`; interpreta cuánto se parecen L/R sin llamarlo separación de fuentes, transcripción ni identificación de voces.

La actividad usa 10 ms de resolución; los tiempos resultantes se redondean a milisegundos. La medida de silencio previa conserva su resolución de 100 ms y −50 dBFS. Todas estas son mediciones deterministas, no separación de fuentes ni escucha nativa.

## Hojas de contacto: varios fotogramas en una imagen

Con Codex ISyMCP seleccionado:

> Genera una hoja de contacto 4×4 de los segundos 0 a 18 del video importado de Angel Engine. Recorre los fotogramas de izquierda a derecha y de arriba abajo. Si necesitas un detalle, pide su fotograma con video_frame.

Herramienta: `video_contact_sheet(asset_id, start_seconds, end_seconds, columns)`. `columns` es opcional: 4 por defecto; también 3 o 6. Salida: una imagen JPEG de **1920×1080** y JSON con el índice, fila, columna y tiempo de cada muestra. Intervalo máximo de 60 segundos; se conserva la proporción del fotograma con márgenes negros. Cada celda incluye una banda con su índice y tiempo solicitado.

| Cuadrícula | Muestras | Celda, incluida la etiqueta |
|---|---:|---|
| 3×3 | 9 | 640×360 |
| 4×4 | 16 | 480×270 |
| 6×6 | 36 | 320×180 |

Las muestras se distribuyen uniformemente desde el inicio hasta antes del final. Ejemplo: intervalo 0–18, 4×4 → 0, 1.125, 2.250, …, 16.875 segundos. No equivale a reproducir una animación ni garantiza cubrir cambios entre muestras; pide intervalos más pequeños para estudiar movimientos rápidos. Son tiempos solicitados al decodificador, no una garantía de PTS exacto del fotograma original. Texto y detalles pequeños pueden perderse al reducir; pide una imagen individual para examinarlos.

Prueba ejecutada:

```bash
bun scripts/media-sheet-smoke.ts media_122a35ba-e2b1-4da0-bed9-8f14dddd3e2d
```

Salida completa en `docs/evidence/contact-sheet-20261009-smoke.json`; imagen local en `/tmp/isymcp-angel-contact-sheet.jpg`. La prueba recibió una hoja real de 16 fotogramas de Angel Engine mediante el entry point principal. Límite de imagen: 1 MiB; el JPEG puede comprimir más para respetarlo y reporta su calidad en el JSON. Comparte el worker y plazo de análisis de 60 segundos. Si una muestra no se decodifica, devuelve error en lugar de inventar o rellenar fotogramas.

OCR es otro módulo: Tesseract reconoce texto mediante modelos OCR y no es un LLM. Debe procesar los fotogramas originales antes de reducirlos para la cuadrícula. **Todavía no se integró OCR**; esta herramienta devuelve imágenes y sus tiempos, no transcripciones de texto. Referencia oficial: https://tesseract-ocr.github.io/tessdoc/ . Prueba remota de esta nueva herramienta desde ChatGPT: **NOT_DEMONSTRATED**; refresca la lista de herramientas del complemento después del despliegue.

## Canario de la App: conexión cerrada

Mantén Chrome visible y su extensión conectada antes de enviar el marcador del canario. El receptor es una prueba temporal, no un proveedor de conversación general. No reutilices su token ni pulses Reintentar mientras exista un turno pendiente.

Comando ejecutado desde el repo de implementación:

```bash
bun run scripts/probe-active-isymcp-app.ts --evidence-dir /home/danny/.codex-web-http/canaries/active-app-20261013-disconnect-fixed-01 --reuse-app-window
```

Salida real:

```json
{"state":"waiting_for_app_input","client":"app","marker":"ISYMCP_APP_CANARY_20261013","threadId":"01a12f10-6159-7791-b7fb-9744b683a7c8","profileReused":true,"appWindowReused":true,"configChanged":false,"authCopied":false,"port":33653}
```

La carpeta de evidencia debe ser nueva; ese comando concreto ya se ejecutó y no debe repetirse con el mismo destino. Envía el marcador una vez en el chat aislado y permite que el operador vincule la llamada desde Chrome. `native_app_disconnected_no_resubmission` significa que la App abandonó el turno: el receptor revoca su permiso y no reenvía nada. `Session terminated` requiere revisar el túnel/complemento; un puerto local sano no prueba la conexión remota. `native_app_turn_pending_no_resubmission` bloquea duplicados; no demuestra que el comando se haya ejecutado.

Las pruebas de desconexión pasan; ejecución real del canario corregido en App: **NOT_DEMONSTRATED**, pendiente del nuevo marcador. Detalles y evidencia: `docs/verification/2026-10-13-app-transport-lifetime.md`.

El marcador del canario admite texto plano, backticks completos o negrita Markdown completa (`**ISYMCP_APP_CANARY_20261013**`). No admite palabras adicionales. Si aparece `native_app_marker_mismatch`, el intento no llegó a la ejecución; revisa el texto recibido antes de atribuirlo a la red.

## Resultado real del canario App — 13 de octubre

La prueba coordinada Chrome → Codex ISyMCP → Codex App terminó: `printf` imprimió el marcador esperado con `exit_code: 0`, y `codex_turn_complete` cerró el mismo turno. El historial real de la App conserva la llamada y su resultado. Evidencia: `docs/verification/2026-10-13-active-isymcp-app.md`.

La ventana «ISyMCP — canario App» sigue siendo un proveedor limitado de prueba: no sirve como chat general. Su receptor temporal ya terminó; no mandes más marcadores ahí esperando una conversación. La conexión nueva del complemento es `asdk_app_6ace90ad54848191912160b8880294c7`; las menciones al ID antiguo no prueban esta instalación. El catálogo multimedia funciona directamente desde .com sin un turno de coding.

## Acceso en el perfil visible — en preparación

El acceso manual se abrió con este comando real:

```bash
/usr/bin/google-chrome --user-data-dir=/home/danny/.codex-web-http/visible/dd1a17bc-4fee-4464-9e2e-0c0908ca07b3/chrome --new-window https://chatgpt.com/
```

Regla: ese perfil pertenece a esta prueba. Cierra su ventana después de iniciar sesión antes de que el controlador lo reutilice. No borres candados ni copies cookies de otro navegador. Chrome normal abrió la ventana; terminar el acceso todavía depende del usuario. El mensaje de Google «Es posible que no sean seguros este navegador o la app» apareció al intentar entrar en Chrome automatizado. El acceso manual con Chrome normal se está probando, no está confirmado.

Reutilización del perfil: `bun run scripts/start-visible-browser.ts --launch-id dd1a17bc-4fee-4464-9e2e-0c0908ca07b3` — **NO PROBADO**, pendiente de cerrar la ventana manual y verificar su acceso. Este script prepara el navegador y un socket privado; todavía no inicia una conversación general desde Codex. `visible_profile_unowned` rechaza perfiles ajenos; `visible_submit_ambiguous_no_resubmission` requiere inspeccionar el recibo y el chat antes de actuar. No repitas automáticamente un envío incierto. Informe: `docs/verification/2026-10-13-visible-foundations.md`.

Actualización del 14 de octubre: el script anterior sí se lanzó para inspección, pero no demostró acceso autenticado. Google también bloqueó el acceso manual en ese perfil. Se detuvo el controlador y se abrió el Chrome habitual con `/usr/bin/google-chrome --new-window https://chatgpt.com/`. Allí la sesión existente sigue abierta. Si Codex no ve las pestañas y muestra `Unable to load browser request-header policy`, desconecta y reconecta la extensión: esa recuperación se verificó hoy. No borres el perfil ni copies sus cookies. Usar esa sesión desde la extensión todavía no equivale a tener el puente autónomo conectado. Informe: `docs/verification/2026-10-14-chrome-access-recovery.md`.

### Acceso manual antes de automatizar — nueva prueba

```bash
bun run scripts/start-visible-browser.ts --login
```

Regla: inicia sesión en la ventana nueva de Chrome normal y ciérrala únicamente cuando ChatGPT esté listo. El script espera a que cierre ese proceso antes de abrir la etapa automatizada con el mismo perfil. No cierres tu Chrome habitual ni copies sus cookies. Se conserva el almacén de contraseñas del sistema en ambas etapas.

Estado real emitido en la prueba: `waiting_for_manual_login`; launch ID `d946b5e9-231e-4b13-83ce-5170cf353658`. La ventana normal sí arrancó; éxito del acceso todavía **NOT_DEMONSTRATED**. Si cierra normalmente, `browser_ready_auth_unverified` significa navegador preparado, no autenticación confirmada. `visible_manual_login_exit_*` significa que Chrome terminó con error; no se arranca la automatización. Para volver a solicitar acceso en un perfil propio existente, usa `--launch-id <UUID> --login` (**NO PROBADO** en esa combinación). Este lanzador sigue preparando el navegador: no sustituye al coordinador de conversación pendiente.

Resultado posterior: Danny confirmó que **sí pudo iniciar sesión** en esa ventana nueva. Esa confirmación corresponde al acceso manual; la conservación de la sesión después de cerrar y abrir la etapa automatizada se verifica aparte.

Si la etapa automatizada muestra «Verifique que es un ser humano», completa tú la verificación de Cloudflare. Esa pantalla por sí sola no indica que hayas perdido la sesión. El controlador corregido activa `chromiumSandbox: true`; se relanzó el mismo perfil y se verificó que Chrome ya no recibe `--no-sandbox`. No desactives protecciones ni borres el perfil para intentar superar la verificación. Evidencia: `docs/verification/2026-10-14-chrome-sandbox.md`.

### Corrección del 14 de octubre: host Chrome normal y verificación humana

El intento visible posterior confirmó que el host conectado a Chrome vuelve a mostrar el reto «Verify you are human». El usuario indicó que sigue bloqueado; no se envió ningún compose desde ese intento. `browser_ready_auth_unverified` solo describe el arranque del proceso y no confirma que ChatGPT esté disponible. `NOT_DEMONSTRATED`: invocación real del complemento desde este host y respuesta nativa en el mismo turno. Si el reto aparece, completa la verificación manualmente en esa ventana; el controlador ahora debe informar `visible_challenge_requires_human` antes de tocar el chat. No intentes resolverlo con automatización.

El host de esta etapa inicia Chrome normal dentro del perfil aislado y se conecta únicamente al endpoint CDP loopback creado por ese proceso. Al cerrarlo, solicita primero `Browser.close` al mismo Chrome; esto evita dejar el perfil marcado como cierre inesperado. El cierre ordenado tiene pruebas de controlador, pero aún no se ha confirmado en una sesión real después de este cambio. Prueba focalizada: `bun test tests/visible-browser-host.test.ts tests/visible-driver.test.ts` — 10 aprobadas, 0 fallidas. Informe: `docs/verification/2026-10-14-visible-chrome-blocker.md`.

## Estabilidad de la suite y auditoría de dependencias (2026-10-31)

La suite completa (`bun test`) queda en **705 pruebas aprobadas, 3 omitidas y 0 fallidas en 107 archivos**. Las 3 omitidas son pruebas opt-in de Windows y Video Vision, no fallos. Se ejecutaron tres corridas completas consecutivas bajo carga controlada de CPU (load average 9.9–11.3): 91.73 s, 98.50 s y 91.12 s, todas con exit 0. Los tests de integración que lanzan FFmpeg, Chrome o CLIs ahora declaran presupuestos explícitos de 30–90 s; el presupuesto global por defecto sigue en 5 s para los tests unitarios.

Dependencias: `@modelcontextprotocol/sdk` subió de 1.30.0 a 1.32.2 y `bun audit` ya no reporta vulnerabilidades (antes: 14, de ellas 6 altas) en 116 paquetes. `bun run typecheck` termina sin errores. Para reportar un problema de seguridad, usa el reporte privado de GitHub descrito en `SECURITY.md`; no publiques tokens, cookies ni datos de tu cuenta en un issue público. Evidencia: `docs/verification/2026-10-31-suite-stability-and-dependency-audit.md`.

## Release 1.0.0 y congelación del navegador nativo (2026-10-31)

La versión estable 1.0.0 consolida el token obligatorio del bridge, el freno fail-closed ante bloqueos de OpenAI, el socket privado del broker, la suite estabilizada y las dependencias sin vulnerabilidades conocidas al momento de publicar. El propietario aceptó el dictamen de cumplimiento (`docs/compliance/FINAL_VERDICT.md`) y **congeló el navegador nativo autónomo**: `isymcp ask --browser native` y los entrypoints del panel siguen devolviendo `503 native_browser_unavailable`; no se reintenta una operación tras un bloqueo de OpenAI ni se harán pruebas remotas nuevas sin un adaptador de propietario autorizado. La automatización de la interfaz web sigue vetada. Usa el chat operado por ti, la MCP Custom App condicionada a la autorización humana o Codex CLI con proveedor local y sandbox. Decisión: `docs/verification/2026-10-31-native-browser-frozen.md`. Notas del release: `docs/releases/v1.0.0.md`.

## Release 1.0.1 (parche de diagnóstico) (2026-10-31)

1.0.1 es un parche sobre 1.0.0 con un solo cambio, de diagnóstico: `isymcp doctor` dejaba de marcar un fallo de media obsoleto. Antes, el chequeo del "último fallo" leía el job fallido más reciente aunque después hubiera importes completados, así que dos fallos históricos (anteriores a los códigos de error estables) aparecían siempre como `media_unknown`, y el remedio "reintenta" no los podía limpiar porque un reintento exitoso escribe un job nuevo y deja intacto el viejo. Ahora el fallo solo se reporta si es la actividad más reciente; un catálogo recuperado muestra `ok · sin fallos registrados`. **La evidencia cruda no se toca: ningún `job.json` se borra ni se reescribe, solo cambia la interpretación del doctor.** El puente, las tools MCP, el sandbox y el navegador nativo congelado quedan igual que en 1.0.0. Suite: 706 pass / 3 skip / 0 fail. Registro: `docs/verification/2026-10-31-v1.0.1-doctor-fix.md`. Notas: `docs/releases/v1.0.1.md`.

## Release 1.0.2 (blindaje de fronteras de seguridad) (2026-11-07)

1.0.2 es un release de blindaje de fronteras de seguridad tras auditoría arquitectónica EGM y revisión adversaria:
1. **Aislamiento de credenciales en el panel**: se erradicó cualquier token o secreto en el DOM (`window.__ISYMCP_TOKEN__` eliminado). La navegación usa tickets de un solo uso canjeados por cookies de sesión `HttpOnly; SameSite=Strict`, cerrando el oráculo local en `GET /`. Las mutaciones administrativas exigen autorización estricta (401 sin token o cookie).
2. **Terminación de árboles de procesos en Linux**: `stopProcessTree` y el registro de procesos matan de forma exhaustiva los subprocesos desacoplados (`pkill -P` + `SIGKILL` a grupo), impidiendo procesos huérfanos/zombis.
3. **Confinamiento de enlaces simbólicos**: `apply_patch` resuelve rutas de forma recursiva con `resolveWithinReal`, bloqueando escapes del workspace mediante symlinks en carpetas intermedias.
4. **Validación sincrónica de sesiones y tareas multiturno**: `findLive` y `sweepLiveExecs` verifican sincrónicamente las sesiones en disco y terminan procesos al revocar, admitiendo indexación por la huella de sesión raíz (`session.parent ?? session.fp`) entre turnos.
Suite: 718 pass / 3 skip / 0 fail (108 archivos). 11 tests adversarios automatizados (`tests/security-boundary.test.ts`). Notas: `docs/releases/v1.0.2.md`.

## Relay del Hive: que el mensaje le llegue al agente solo (2026-11-27)

Antes, un mensaje `hive_talk` caía en el inbox del agente y ahí se quedaba hasta que
alguien le decía «lee tu inbox» (o el agente ya estaba esperando en `hive_wait`).
`isymcp hive relay` vigila el inbox y se lo entrega al agente en cuanto llega:

```bash
# El agente es una TUI viva en tmux: el mensaje se pega en su terminal y él contesta con hive_talk.
isymcp hive relay win-agent --tmux agente --socket default

# El agente se lanza en modo headless por cada mensaje: su respuesta vuelve sola al remitente.
isymcp hive relay win-agent -- claude -p
isymcp hive relay win-agent -- gemini -p
isymcp hive relay win-agent --cwd C:\proyecto --timeout-ms 900000 -- codex exec -
```

- Corre en la máquina del agente que **recibe** (p. ej. el Xeon con Windows), junto a `isymcp link serve`
  y con el mismo `--root` del Hive (por defecto el mismo que usa `link serve`).
- Modo headless: el mensaje entra por stdin (nunca en la línea de comandos); la salida estándar vuelve como
  `act=inform` con `in_reply_to`, también a remitentes remotos `agente@peer`. Si el CLI falla o se pasa del
  tiempo, el remitente recibe el error en vez de quedarse esperando.
- No hay ping-pong: en modo headless solo se contesta a `request`, `query`, `propose` o `requires_reply=true`,
  nunca a mensajes propios. Las respuestas viajan como `inform`.
- Si el agente no estaba registrado, el relay lo registra (sin inbox el Hive descarta el mensaje). Cada entrega
  queda en el log del Hive (`isymcp hive logs`, `kind: "relay"`). Ctrl+C lo detiene.

### Modos de acceso del relay (2026-11-27)

Igual que `isymcp shell exec`, el relay decide cuánto puede hacer el agente con cada mensaje. Con
`--harness` ISyMCP arma el CLI con los permisos propios de ese harness:

```bash
isymcp hive relay win-agent --harness claude                      # none: solo texto (defecto)
isymcp hive relay win-agent --harness claude --access ro --cwd C:\repo   # leer/buscar en el repo
isymcp hive relay win-agent --harness codex  --access rw --cwd C:\repo   # editar dentro del repo
isymcp hive relay win-agent --harness claude --access full --for 2h      # todo, 2 horas
```

| modo | claude | codex |
|---|---|---|
| `none` | `--tools ""` (sin herramientas) | no se puede: rechazado, usa `ro` |
| `ro` | `--restricted --tools Read,Glob,Grep` | `--sandbox read-only` |
| `rw` | `--restricted --tools Read,Glob,Grep,Edit,Write --permission-mode acceptEdits` | `--sandbox workspace-write` |
| `full` | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` |

ISyCode y OpenISy también: `isycode` usa `-p --mode classic` para `ro` y `--mode flow` para `full`.
No tiene `none` ni `rw` (flow también ejecuta comandos), así que esos modos se rechazan. `openisy` corre
`run --standalone` (servidor privado) con `OPENCODE_CONFIG_CONTENT`: `none` niega todo; `ro` permite
read/glob/grep/list; `rw` añade edit y niega external_directory; `full` = todo permitido + `--auto`.

- Claude corre siempre con `--permission-prompts none`: lo que pediría permiso se deniega (nadie contesta en headless).
- `full` exige `--for` (máx 24 h). Al caducar, el relay deja de ejecutar y se apaga solo.
- Cada arranque queda en la bitácora de permisos (`kind: hive_relay_start`, con argv, cwd y caducidad).
- `-- <cli>` sigue disponible para un CLI propio; queda registrado como acceso `custom` (sin control de ISyMCP).
- Cualquier agente emparejado por munder-link puede mandar mensajes: elige el modo pensando en eso.

## Disco: analizar y limpiar sin GUI (`isymcp-disk`, 2026-11-29)

Sustituye a Baobab: el hub arranca `src/mcp/disk.ts` como servidor propio y cualquier TUI lo usa por
`hub_execute`. Tres tools, con el efecto separado de la lectura:

| tool | efecto | qué hace |
|---|---|---|
| `disk_report(path?, depth?, min_size_mb?, top?, largest_files?)` | ninguno | uso del filesystem + directorios más grandes con categoría y riesgo |
| `disk_plan(path?, depth?, profile?, min_size_mb?, max_items?)` | ninguno | manifiesto ordenado por tamaño, con comando de reconstrucción y `plan_id` persistido |
| `disk_apply(plan_id, paths?, confirm?)` | borra | dry-run por defecto; `confirm=true` ejecuta; deja recibo JSON |

Flujo normal: `disk_report` para ver → `disk_plan` (perfil `safe` = solo cachés, `standard` = + builds
regenerables, `aggressive` = + rutas dudosas) → revisar con el usuario → `disk_apply` sin `confirm`
(dry-run) → `disk_apply` con `confirm=true`.

Guardas que no se pueden saltar:

- `disk_apply` solo acepta rutas de un plan persistido en `~/.codex-web-http/disk/plans/`; un `plan_id`
  inventado o caducado se rechaza, y el `plan_id` es el hash de las rutas+tamaños+riesgo.
- Solo borra bajo `$HOME` y `/tmp/opencode` (`ISYMCP_DISK_ROOTS`, separado por `:`, lo cambia); rechaza
  `/`, `$HOME`, la propia raíz permitida y rutas de menos de tres segmentos.
- Nunca propone `.git` ni su contenido interno, toolchains (`.cargo`, `.rustup`, `.elan`, `.ghcup`, …),
  Steam/partidas ni `models/`.
- Un `dist/`, `build/` o `target/` con archivos versionados por git se degrada a `review` y `disk_apply`
  lo rechaza: contar archivos tracked evita repetir el caso `michromium/dist` (943 archivos tracked
  dentro de un directorio que parecía caché).
- El borrado comprueba el `realpath` dentro de la allowlist (un symlink que apunta afuera se niega) y no
  sigue symlinks al eliminar.
- `du` corre con `ionice -c3 nice -n19`; si no termina en `timeout_ms`, el resultado se marca
  `scan_truncated` con una nota explícita en vez de presentar un total falso.

Los planes y recibos quedan en `~/.codex-web-http/disk/` (`plans/`, `receipts/`) para auditar qué se
borró, cuándo y con qué plan.

```bash
# ejemplos equivalentes por CLI del hub
isymcp-hub connect  # o el MCP isymcp-hub ya conectado en la TUI
# disk_report  { "path": "/home/danny", "depth": 1, "min_size_mb": 500 }
# disk_plan    { "path": "/home/danny/.cache", "profile": "safe" }
# disk_apply   { "plan_id": "<hash>", "confirm": true }
```

## Consultar CLOUDEX_DESIGN

Un agente puede pedir una dirección artística, comparar dos estructuras o revisar qué demuestra una captura desde el servidor MCP `isymcp-design`. El servidor ofrece `cloudex_design` y también atiende los flujos existentes de `claude_design`.

**Desde el hub.** Consulta `hub_discover(server="isymcp-design")`. Si su catálogo anuncia `cloudex_design`, abre el contrato con `hub_describe(server="isymcp-design", tool="cloudex_design")`. Envía el siguiente objeto a `hub_execute` para preparar la navegación de un catálogo de campo.

```json
{
  "server": "isymcp-design",
  "tool": "cloudex_design",
  "arguments": {
    "action": "guide",
    "context": {
      "platform": "tui",
      "product": "catálogo de muestras",
      "task": "Localizar una muestra por teclado en una terminal estrecha",
      "accessibility": "La señal de error debe distinguirse en monocromo"
    }
  }
}
```

**Desde un cliente MCP independiente.** Usa el transporte stdio con el ejecutable `bun` y el argumento absoluto `/ruta/a/ISyMCP/src/mcp/design.ts`. El operador selecciona la raíz del checkout de ISyCo mediante `ISYMCP_CLOUDEX_ROOT` (por defecto `~/Development/ISyCo`). Se necesitan Python 3 en el PATH del servidor, la instalación de Bun de este proyecto y el motor `docs/design/cloudex/query.py` dentro de esa raíz. La variable independiente `ISYMCP_DESIGN_PLAYBOOK` selecciona el Markdown de Teacher Claude. Ejecutar el servidor por stdio permite probar la versión local mientras el hub compartido sigue atendiendo su catálogo cargado.

```bash
# Desde la raíz de ISyMCP, con el checkout de ISyCo instalado
bun install --frozen-lockfile
bun test tests/cloudex-design.test.ts tests/design.test.ts
```

**Interpretar la respuesta.** El resultado de `tools/call` incluye `structuredContent` y la misma carga JSON en el bloque de texto. Comprueba `schema_version`, `authority` y el resultado de cada eje antes de adoptar una propuesta. `CONTEXT_ONLY` limita la respuesta a conocimiento y `NOT_DEMONSTRATED` identifica las afirmaciones que carecen de evidencia suficiente. Las operaciones `audit` y `verify` aceptan identificadores de evidencia publicada. El laboratorio local de ISyCo prepara las capturas por separado. Elige `compare` para contrastar de dos a cuatro alternativas por composición, navegación, jerarquía e interacción. Un cliente stdio puede listar los recursos MCP y usar `resources/read` con `cloudex://contracts/request-v1` y `cloudex://contracts/response-v1` para recuperar los dos JSON Schema completos, incluidas las condiciones de cada acción.

**Memoria y registro.** Los enlaces de recuperación progresiva se consultan en las herramientas de ISyMem, bajo su política vigente. En `mcp-trace.log`, los eventos `call` y `tool.result` de una invocación admitida por el esquema comparten `call_id`. Se registra el nombre de la acción y su éxito técnico. La rúbrica del resultado expresa por separado la evaluación de diseño.

Si el catálogo compartido sólo muestra `claude_design`, el plan de despliegue del operador debe incorporar la nueva versión. Un error de lectura al llamar por stdio se diagnostica comprobando el ejecutable Python, la variable de raíz y la presencia del motor.

# Modo administrador para GPT

```bash
isymcp admin on
```

Regla: el modo concede acceso amplio al usuario del proceso a **todos los clientes conectados** hasta `isymcp admin off`, incluidas operaciones de GitHub y de lectura, escritura y archivo de memoria normalmente restringidas. La contraseña sudo autoriza la activación; los comandos de GPT no corren como root automáticamente. La configuración local de sudo determina si se solicita contraseña.

`isymcp admin on` exige una terminal interactiva y pide sudo. Genera un `turn_token` sin vencimiento: cópialo junto con el prompt que muestra y guárdalo como una credencial. Al activar, recarga el túnel de ISyMCP para que su proceso use el código nuevo; esto interrumpe brevemente las llamadas en curso. NO PROBADO con sudo real: el operador debe introducir su contraseña. En una ejecución sin terminal, la salida comprobada es:

```text
✗ admin requiere una terminal local interactiva para sudo
```

```bash
isymcp admin status
```

Salida comprobada con el modo apagado:

```text
isymcp admin: apagado
```

```bash
isymcp admin off
```

Revoca la marca admin y las sesiones creadas por este modo. NO PROBADO con sudo real. Los procesos separados que ya arrancaron pueden continuar; detén cada trabajo antes de apagar si así lo deseas. Para que las instancias anteriores también obedezcan admin, se sincronizan los permisos de shell y agentes sin caducidad; al apagar, se restauran los valores anteriores, salvo que hayas cambiado el permiso a otro estado mientras admin estaba activo.

Para un comando largo, GPT llama `isymcp(action="shell.start", arguments={"command":"..."})`; recibe un `id`. Después llama `shell.read` con ese `id`; `stdout.next` y `stderr.next` son offsets en bytes para la próxima lectura. `shell.stop` envía SIGTERM al grupo del trabajo. La salida queda en el directorio privado de ISyMCP y los trabajos separados pueden sobrevivir al reinicio del backend. La conexión o ChatGPT pueden interrumpir una llamada síncrona, por eso conviene `shell.start` para trabajos largos. Esas acciones requieren admin y no se probaron aún a través del conector de ChatGPT.

| Estado | Significado |
|---|---|
| `apagado` | La marca de admin no existe o no supera la validación de dueño y permisos. |
| `ENCENDIDO` | La marca root existe; el acceso admin se comprueba en cada operación. |
| `running` | El proceso del trabajo sigue vivo. |
| `exited` | Terminó; `exit_code` contiene su resultado. |
| `unknown` | El proceso ya no se identifica y no dejó código de salida; inspecciona sus registros. |

## Ver los tokens admin

```bash
isymcp admin token
```

Imprime cada token admin vivo (el de `admin on` y el de `admin dot`) con el texto listo para pegar en ChatGPT. Los tokens no caducan; trátalos como una contraseña. `isymcp admin on` reutiliza el token vivo en vez de crear uno nuevo cada vez.

## Admin persistente para ChatGPT Dot

```bash
isymcp admin dot          # = isymcp admin dot on
isymcp admin dot status
isymcp admin dot off
```

**Regla:** `dot` deja admin encendido también después de reiniciar la PC, con un token fijo para Dot. Si la marca root no existe, pide sudo una vez. Crea el token `isymcp-admin-dot` (o reutiliza el que ya hay), instala y habilita el servicio de usuario `~/.config/systemd/user/isymcp-dot.service` y recarga el túnel. Ese servicio corre `isymcp admin dot watch`, que cada 60 s levanta el server o el túnel si se cayeron. Nunca escala: sin la marca root no levanta nada. Con linger activo (`loginctl show-user $USER -p Linger`) arranca al encender, sin iniciar sesión.

Pega el bloque que imprime en las instrucciones o la memoria de Dot. Para verlo otra vez: `isymcp admin token`.

`dot off` deshabilita el servicio y revoca el token de dot; admin queda como esté. `isymcp admin off` apaga **todo**: marca root, tokens admin y dot, y el servicio.

Bitácora del vigilante: `journalctl --user -u isymcp-dot -f`.

## Túneles duplicados

Si otro `tunnel-client` con el mismo perfil sigue vivo (por ejemplo, lanzado a mano en otro tmux), ChatGPT reparte las llamadas entre los dos backends y el viejo no conoce admin. `admin on` y `admin dot` lo detectan al recargar el túnel y preguntan antes de cerrarlo; si respondes que no, no abren un duplicado. `isymcp tunnel doctor` muestra qué checkout sirve cada túnel y marca como propietario el que corre el código de esta CLI. El vigilante de dot solo avisa: nunca cierra procesos.


## Controlar tu iPhone desde ChatGPT.com

En **Ajustes → Complementos → Codex ISyMCP**, pulsa **Actualizar herramientas**.
Después abre una conversación nueva y pide comprobar el estado de tu iPhone y
mostrar una captura. La computadora y el túnel deben estar encendidos; conecta
el iPhone por USB y espera a que su controlador indique `Ready`.

Las 17 herramientas `iphone_*` aparecen directamente en el conector. No necesitan
`turn_token`. Primero se consulta `iphone_status`, después se mira la pantalla
con `iphone_screenshot` o `iphone_list_elements`. Para actuar se pueden usar
`iphone_tap_element`, `iphone_swipe`, `iphone_type_text` y las demás herramientas.
La captura llega como imagen, no como un bloque JSON. Se comprueba el resultado
después de actuar. Pagos, borrados, envío de mensajes y cambios de cuentas o
privacidad requieren confirmación.

Estado real comprobado el 3 de diciembre de 2026:

```text
WDA ready: True
Locked: unlocked
Foreground app: com.apple.springboard
Screen: 390x844 points
Daemon: Ready
```

La comprobación `bun scripts/verify-iphone-chatgpt.ts --screenshot` recibió una
imagen JPEG real de 92 158 bytes a través del servidor MCP nativo. No ejecutó
toques, mensajes ni cambios en el teléfono. Esa opción obtiene una captura real;
sin ella, el script consulta solamente catálogo y estado. La prueba desde la
interfaz de ChatGPT.com requiere actualizar las herramientas de la cuenta.

Si aparece `Phone not connected`, revisa USB y controlador; actualizar el catálogo
no conecta físicamente el teléfono. `iphone_launch_app` recibe `app`, usando el
identificador real que devuelva `iphone_list_apps`. Las coordenadas son puntos.
Si una acción pierde la respuesta, comprueba el estado y la pantalla antes de
repetirla: podría haberse ejecutado. El puente no reintenta acciones por su cuenta.

El catálogo se conserva localmente para que el conector arranque aunque el teléfono
esté desconectado. Se sincroniza con `bun scripts/sync-iphone-catalog.ts` (solo lee
las definiciones). Para desactivar esta exposición, inicia el backend con
`ISYMCP_DISABLE_IPHONE=1`; el modo de solo lectura tampoco publica estas herramientas.

## Abrir ISyMCP desde el menú lateral de ChatGPT

Tras cargar una versión nueva del servidor, entra en **Ajustes → Complementos →
Codex ISyMCP → Actualizar herramientas**. Cierra Ajustes y busca **ISyMCP** en el
menú lateral; si la página conserva el catálogo anterior, recarga ChatGPT.
La presencia visual debe comprobarse después del refresh: el test de catálogo
no demuestra por sí solo que el cliente haya actualizado su menú.

La herramienta `isymcp_open_control_center` publica el título ISyMCP, el punto de
entrada `global` y el punto de entrada `thread` en su definición `tools/list`.
Acepta `{}` y abre `dashboard`. El mismo servidor publica
`ui://isymcp/control-center` con MIME `text/html;profile=mcp-app`.

Dentro de ChatGPT, métricas, catálogo, tareas y protocolo se consultan a través
del puente MCP del host. Los controles usan `isymcp_control_center_request`, que transporta las solicitudes
al mismo router del panel local: CLI, GitHub, medios, ComfyUI, fuzzing, consolas y
aprobación de tareas. Las acciones conservan las validaciones y confirmaciones
del operador. Los datos viajan en `structuredContent`; no se concatenan los
bloques de texto que ChatGPT pueda añadir. El panel local conserva su conexión
HTTP habitual.

### Apariencia integrada con ChatGPT

La vista embebida usa fondo neutro, navegación lateral, pestañas redondeadas y
secciones abiertas. Recibe la tipografía, el tema y las variables visuales del
host por MCP Apps (`styles.variables`, `styles.css.fonts`); si el host no los
entrega, usa una fuente sans serif del sistema.

Para ver una actualización visual, cierra y vuelve a abrir ISyMCP en ChatGPT;
si conserva la vista anterior, recarga la página. No cambian los nombres ni los
contratos de las herramientas con este ajuste visual.


### Comprobar que los controles llegan al backend

Tras actualizar el servidor, pulsa **Actualizar herramientas** en el complemento
para incorporar `isymcp_control_center_request` y vuelve a abrir ISyMCP. Una
respuesta de servicio apagado es un estado real; no significa que el control
esté desconectado. La CLI muestra stdout, stderr y código de salida reales.

La variante de servidor de solo lectura permite las consultas y rechaza las
solicitudes POST de la vista. El servidor nativo conserva las confirmaciones
del operador para las acciones que ya las requerían; la vista no se autoaprueba.

Verificación ejecutada: `bun scripts/verify-control-center-app.ts`. Abre Chromium
en segundo plano y conecta la vista por MCP al backend real del usuario; hace
consultas de estado, CLI version, GitHub, medios y ComfyUI, ejecuta una iteración
por suite de fuzzing y verifica la ruta de lanzamiento en dry-run. No abre un
agente nuevo. La adaptación del host del navegador está controlada por la
prueba, por lo que el resultado no sustituye la comprobación final en ChatGPT.


### Comandos en lista compacta

En **Comandos CLI**, los accesos están agrupados en seis categorías desplegables.
Pulsa el título de una categoría para abrirla o cerrarla. Cada fila muestra el
nombre y el comando; pulsa la fila para ejecutarlo. La primera categoría empieza
abierta. Las confirmaciones y la salida real de la consola siguen funcionando.


### Inicio → Enviar una tarea → Ver su progreso

1. **Inicio** muestra el nombre de la computadora, cuándo se comprobó la conexión
   y el efecto de los servicios que no responden. **Ver detalles de la conexión**
   despliega los datos técnicos. **Revisar mi equipo** ejecuta el diagnóstico de
   instalación y muestra sus comprobaciones correctas, avisos y problemas.
2. **Enviar una tarea** abre el formulario de Actividad. Escribe la instrucción,
   elige una consola activa registrada por su nombre y marca las acciones que
   solicitas. Los identificadores se generan automáticamente. Los permisos del
   agente siguen vigentes; enviar una tarea no amplía su autorización.
3. La tarea aparece en **Actividad** con su nombre, destinatario y estado. Puedes
   abrirla para consultar el resultado y **Ver detalles** para los identificadores
   y recibos. La vista se actualiza mientras está abierta. En espera de recepción
   significa que está guardada, no que ya empezó. Recibida y En curso se muestran
   únicamente cuando el backend registra esos estados.
4. Si no hay destinos activos, abre Antigravity desde **Agentes** y actualiza los
   destinos. La forma de trabajar explica el modo junto al selector; terminal y
   nombre de consola están en **Más opciones**.

La misma solicitud se puede reintentar sin duplicar su tarea. Si su identificador
se reutiliza para una instrucción distinta, el servidor lo rechaza. Al perder la
conexión, Actividad conserva los datos anteriores y muestra la hora de la última
consulta correcta. Con el monitor apagado, se distinguen los estados guardados de
una comprobación de ejecución en vivo.

**Herramientas** agrupa GitHub, Audio y video e Imágenes. GitHub presenta la cuenta
autenticada y los proyectos o cambios como enlaces. El formulario de automatización
muestra qué flujo se iniciará, en qué proyecto y rama; conserva la aprobación del
operador. La respuesta JSON queda en detalles. **Avanzado** contiene comandos,
catálogo técnico y pruebas del sistema.

Los nuevos contadores distinguen cola, espera de recepción, recepción, ejecución
y aprobación a partir de los estados persistidos. El campo técnico heredado
`unackedTasksCount` se conserva por compatibilidad; la interfaz nueva no lo usa.

Prueba del recorrido: `bun scripts/verify-control-center-app.ts --isolated-journey`.
Usa la base y router reales en un entorno de prueba aislado. Crea una tarea de
prueba, cambia sus estados guardados y verifica la interfaz. No lanza ni envía
mensajes a un agente real, ni ejecuta una automatización en GitHub. La variante sin
esa opción consulta el backend del usuario y verifica las herramientas de lectura.
