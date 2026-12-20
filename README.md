<div align="center">

<img src="docs/assets/hero.png" width="100%" alt="ISyMCP Control Center en Video y planillas, con cinco fotogramas elegidos de un video local">

# ISyMCP

**Abre el Control Center en ChatGPT, envía una tarea a un agente de tu equipo y revisa el resultado en la misma pestaña.**

[![CI](https://img.shields.io/github/actions/workflow/status/DannyBaanks/ISyMCP/ci.yml?style=flat-square&label=CI)](https://github.com/DannyBaanks/ISyMCP/actions/workflows/ci.yml)
[![Versión](https://img.shields.io/github/v/release/DannyBaanks/ISyMCP?style=flat-square&label=versi%C3%B3n)](https://github.com/DannyBaanks/ISyMCP/releases)
[![Bun](https://img.shields.io/badge/Bun-1.4.2-242833?style=flat-square)](package.json)
[![Licencia MIT](https://img.shields.io/badge/licencia-MIT-3673cc?style=flat-square)](LICENSE)

<sub>Vista previa del editor de planillas en desarrollo. La versión de esta rama permite consultar y compartir capturas de video.</sub>

**[Abrir en ChatGPT](#abrir-en-chatgpt)** &middot; **[Galería](#galería)** &middot; **[Instalar](#instalación-local)** &middot; **[Guías](#guías)** &middot; **[Diagnóstico](#diagnóstico)** &middot; **[Seguridad](#seguridad)**

</div>

<table>
<tr>
<td width="33%" valign="top">
<sub>01 &nbsp; AGENTES</sub>
<h3>Delega una tarea</h3>
Abre una consola, elige el agente y comprueba cuándo recibe el trabajo. En Actividad puedes leer su respuesta.
</td>
<td width="34%" valign="top">
<sub>02 &nbsp; MULTIMEDIA</sub>
<h3>Elige el instante</h3>
Abre un video registrado, amplía una captura y compártela con una pregunta en el chat.
</td>
<td width="33%" valign="top">
<sub>03 &nbsp; HERRAMIENTAS</sub>
<h3>Verifica el resultado</h3>
Consulta las pruebas de un cambio en GitHub o ejecuta un comando de ISyMCP y revisa su salida y duración.
</td>
</tr>
</table>

## Abrir en ChatGPT

Si ya tienes **Codex ISyMCP** conectado, elige **ISyMCP** en la barra lateral de ChatGPT. En **Inicio** verás el nombre del equipo y la hora de la última consulta. Pulsa **Comprobar de nuevo** y busca **Conexión activa**.

Para comprobar el recorrido completo sin modificar archivos, abre **Avanzado → Comandos**, pulsa el acceso rápido `version` y busca la versión instalada junto a `EXIT 0`.

> La pestaña requiere un conector configurado en tu cuenta y un túnel activo hacia el servidor MCP. Si acabas de actualizar el servidor, ve a **Ajustes → Complementos → Codex ISyMCP → Actualizar herramientas** y vuelve a abrir la pestaña. También puedes [probar el panel local](#instalación-local) sin conectar ChatGPT.

[Guía de la pestaña lateral](GUIA.md#abrir-isymcp-desde-el-menú-lateral-de-chatgpt) &middot; [Configuración del conector MCP](docs/CHATGPT_APP_INTEGRATION.md) &middot; [Si aparece «Aplicación no disponible»](#diagnóstico)

## Galería

Las capturas muestran la interfaz en desarrollo. En esta rama, **Herramientas** agrupa GitHub, Audio y video e Imágenes. **Avanzado** reúne Comandos, Catálogo técnico y Pruebas del sistema. El menú con nueve accesos directos, el selector de agentes y el editor de planillas están en desarrollo.

<table>
<tr>
<td align="center" width="50%" valign="top">
<a href="docs/assets/screen-inicio.png"><img src="docs/assets/screen-inicio.png" width="100%" alt="Inicio muestra la conexión, los contadores de tareas y la revisión del equipo"></a>
<strong>Inicio</strong><br>
<sub>Comprueba qué equipo responde y cuántas tareas siguen en curso.</sub>
</td>
<td align="center" width="50%" valign="top">
<a href="docs/assets/screen-actividad.png"><img src="docs/assets/screen-actividad.png" width="100%" alt="Actividad muestra tareas en curso, en espera y con un resultado desplegado"></a>
<strong>Actividad</strong><br>
<sub>Abre una tarea para leer el resultado que guardó el agente.</sub>
</td>
</tr>
<tr>
<td align="center" width="50%" valign="top">
<a href="docs/assets/screen-planillas.png"><img src="docs/assets/screen-planillas.png" width="100%" alt="Planilla de seis espacios y fotogramas individuales del segundo dos de Horizonte.mp4"></a>
<strong>Video y planillas</strong><br>
<sub>Elige fotogramas de distintos segundos y ordénalos antes de compartirlos.</sub>
</td>
<td align="center" width="50%" valign="top">
<a href="docs/assets/screen-comandos.png"><img src="docs/assets/screen-comandos.png" width="100%" alt="Comandos muestra la salida real de isymcp version y su código de salida cero"></a>
<strong>Comandos</strong><br>
<sub>Consulta el comando, la salida, la duración y el código de salida.</sub>
</td>
</tr>
</table>

<sub>Capturas directas de la vista embebida en Chrome a 2× con un adaptador de prueba. El equipo, las tareas y el diagnóstico son ejemplos. El servidor MCP procesó el video de muestra y ejecutó <code>isymcp version</code>. Pulsa una imagen para ampliarla.</sub>

### Las nueve secciones de la vista previa

| Sección | Qué puedes hacer |
|---|---|
| **Inicio** | Actualizar la conexión, revisar servicios y ver las tareas que esperan aprobación. |
| **Actividad** | Enviar trabajo a una consola activa, consultar la última actualización y abrir el resultado. |
| **Agentes** | Elegir entre los agentes instalados, definir una instrucción y abrir una consola en ventana o en segundo plano con `tmux`. |
| **Video y planillas** | Reproducir por tramos, recortar, inspeccionar un segundo y preparar tres planillas con hasta 36 espacios cada una. |
| **Imágenes** | Comprobar si ComfyUI responde y consultar los flujos de trabajo disponibles. |
| **GitHub** | Explorar repositorios y pull requests, revisar pruebas, revisiones y archivos modificados, o solicitar una automatización. |
| **Comandos** | Ejecutar subcomandos de `isymcp` mediante atajos o con argumentos propios. |
| **Catálogo técnico** | Buscar una acción MCP, examinar sus parámetros, cargar un ejemplo y consultar la respuesta. |
| **Pruebas del sistema** | Consultar el protocolo de coordinación y las pruebas de robustez disponibles. |

## Instalación local

Necesitas [Bun](https://bun.sh/) y Git. El proyecto fija la versión de Bun en [package.json](package.json). Para Windows consulta la [guía de instalación](docs/WINDOWS.md).

```bash
git clone https://github.com/DannyBaanks/ISyMCP.git
cd ISyMCP
bun install --frozen-lockfile
bun link
isymcp doctor
isymcp ui
```

`isymcp ui` abre el [Control Center local](http://127.0.0.1:8798/#control-center). Elige el punto de entrada según lo que quieras hacer.

| Comando | Abre o devuelve |
|---|---|
| `isymcp panel` | Panel web con Chat, Estado y Control Center. [Ver el chat local](docs/images/chat-live.png). |
| `isymcp panel control-center` | La misma vista local que `isymcp ui`. |
| `isymcp dash` | Servicios, permisos, sesiones y servidores del hub en la terminal. Pulsa `?` para ver los atajos. |
| `isymcp status --json` | Estado de los servicios para scripts. Un campo sin datos puede aparecer como `null`. |
| `isymcp tunnel doctor` | Procesos del túnel y ruta del servidor que atiende al conector. |

## Guías

<details open>
<summary><strong>Enviar una tarea y comprobar quién la recibió</strong></summary>

1. En **Agentes**, escribe la instrucción, revisa el modo de trabajo y pulsa **Abrir Antigravity**. Si ya tienes una consola activa, puedes usarla directamente.
2. En **Actividad → Enviar una tarea**, selecciona el destinatario. Prueba con «Revisa la guía de instalación y enumera los requisitos que faltan».
3. Revisa las acciones solicitadas y pulsa **Enviar tarea**. El agente conserva sus permisos actuales.
4. Pulsa **Actualizar actividad**. **Esperando recepción** indica que la tarea quedó guardada. **En curso** indica que empezó. En **Con resultado**, abre la fila y lee la respuesta antes de dar el trabajo por terminado.

Si el seguimiento está desconectado, el panel conserva el último estado conocido. Comprueba la consola antes de reenviar la tarea.

</details>

<details>
<summary><strong>Consultar capturas de video y explorar el editor en desarrollo</strong></summary>

Con FFmpeg y ffprobe instalados, registra un video en el equipo que ejecuta ISyMCP.

```bash
isymcp media add "./demo.mp4"
```

En **Inicio → Analizar un video**, elige el archivo y pulsa **Ver capturas**. Abre una imagen para verla en detalle y acompañarla de una pregunta.

**Vista previa del editor** · Estas opciones adicionales requieren la versión en desarrollo.

- **Recorte.** En **Video y planillas**, selecciona el archivo y pulsa **Abrir video**. Navega en tramos de hasta 36 segundos. Usa **Marcar inicio**, **Marcar fin** y **Probar corte**. **Crear MP4** produce una copia que puedes descargar.
- **Selección manual.** Pulsa **Ver capturas**, elige una planilla y define de 1 a 36 espacios. Con **Abrir segundo** puedes elegir un fotograma concreto para el espacio activo. **Generar hoja** distribuye las muestras automáticamente en el corte.
- **Entrega.** En **Ver planilla**, descarga el JPEG o solicita el envío al chat actual. **Copiar comando** permite pedir los mismos fotogramas en otra conversación con acceso al video registrado.

Descarga las planillas antes de cambiar de video o recargar la página. **Eliminar** retira el registro de la biblioteca y conserva el archivo original.

[Audio, espectrogramas y medios locales](docs/PRODUCT_DEEP_DIVE.md#local-media-mcp)

</details>

<details>
<summary><strong>Conectar el hub por npm o DeepSeek Harness</strong></summary>

El hub comparte varios servidores MCP mediante una conexión `stdio`. Instala primero el servicio con `isymcp hub install --enable`. El [conector npm](packages/isymcp-hub-mcp) puede ejecutarse sin Bun en el cliente y necesita acceso al servicio del hub.

```bash
npx -y isymcp-hub-mcp --doctor
npx -y isymcp-hub-mcp --status
```

| Campo del cliente MCP | Valor |
|---|---|
| Nombre | `isymcp-hub` |
| Comando | `npx` |
| Argumentos | `-y isymcp-hub-mcp` |

También puedes instalarlo con `npm install -g isymcp-hub-mcp` y usar `isymcp-hub-mcp` sin argumentos. En [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), abre **Plugins → Add plugin**, pega `https://github.com/DannyBaanks/ISyMCP` y acepta **ISyMCP hub**. Inicia una sesión nueva.

`hub_discover` enumera servidores, `hub_describe` muestra los parámetros y `hub_execute` ejecuta una herramienta. `agentspipeline` coordina agentes en copias de trabajo separadas. Integrar cambios requiere autorización explícita.

[Integración de DeepSeek](dsh/index.js) &middot; [Implementación del hub](hub)

</details>

<details>
<summary><strong>Usar Ask, perfiles de Codex y el panel de terminal</strong></summary>

`isymcp ask "Resume el plan" --new` y `chatgpt_ask` usan GPT-6.2 con potencia High por defecto en esta rama. El puente verifica la selección antes del envío. Si ves `web_session_expired`, [renueva la sesión](GUIA.md#ask-y-gpt-62). El adaptador local ofrece `chatgpt-web/gpt-6.2` con `CODEX_WEB_HTTP_CAPS=gpt62`.

`isymcp codex` usa un perfil separado del comando `codex`. En `isymcp dash`, pulsa `D` para el diagnóstico, `l` para el registro y `q` para salir. Recargar o reiniciar el hub afecta a todos los clientes conectados.

[Perfiles de Codex](GUIA.md#3-integración-con-codex-perfiles-aislados-y-desacoplados) &middot; [Adaptador HTTP experimental](docs/PRODUCT_DEEP_DIVE.md#experimental-http-compatibility-endpoint-not-the-official-openai-api)

</details>

<details>
<summary><strong>Emparejar equipos y ejecutar trabajo remoto con Link y Hive</strong></summary>

Hive coordina agentes mediante archivos. Link conecta equipos emparejados y permite consultar recursos, enviar trabajos asíncronos de CPU o GPU y recuperar resultados en Linux, Windows o WSL2.

```bash
# En el equipo que recibirá los trabajos
isymcp link serve --port 47831

# En el cliente, sustituye HOST por la dirección del equipo
isymcp link pair HOST:47831 --accept

# En el equipo receptor, verifica el código y autoriza al cliente elegido
isymcp link accept CODIGO
isymcp link compute allow OFFICE_ID

# Desde el cliente, con el identificador del receptor
isymcp compute telemetry PEER
isymcp compute run PEER --target wsl --gpu -- nvidia-smi
```

El emparejamiento concede acceso `office`. El permiso `compute` lo otorga el receptor. `isymcp link compute start` también concede permisos de cómputo a los pares seleccionados. Revisa los destinatarios antes de usarlo.

[Herramientas MCP de cómputo](src/mcp/compute.ts) &middot; [Instalador para Windows](scripts/windows/install-link-worker.ps1)

</details>

## Arquitectura

<img src="docs/assets/architecture.png" width="100%" alt="ChatGPT usa MCP y el panel local usa HTTP. El router de ISyMCP valida las solicitudes antes de acceder a agentes, herramientas y medios.">

| Componente | Dónde seguir el recorrido |
|---|---|
| Entrada de ChatGPT | [Registro MCP](src/mcp/gateway.ts) publica `isymcp_open_control_center` y el recurso `ui://isymcp/control-center`. |
| Vista embebida | [Puente de la interfaz](src/control-center/app-bridge.ts) y [transporte MCP](src/mcp/control-center-app.ts) llevan las consultas al equipo. |
| Panel local | [Servidor web](src/panel.ts) y [router del Control Center](src/control-center/router.ts) procesan las solicitudes HTTP. |
| Permisos y acciones | [Confirmaciones](src/control-center/operator-confirm.ts), [servicio](src/control-center/service.ts) y [protocolo](docs/PROTOCOL.md). |

<details>
<summary><strong>Reproducir las comprobaciones y entender su alcance</strong></summary>

Desde el repositorio con las dependencias instaladas, ejecuta las pruebas del panel. Las pruebas de navegador y video requieren Chrome, FFmpeg y ffprobe.

```bash
bun test ./tests/control-center.test.ts ./tests/control-center-app.test.ts ./tests/control-center-operator.test.ts ./tests/mcp-control-center.test.ts
bun test ./tests/video-card.test.ts
```

| Comprobación | Qué demuestra |
|---|---|
| **Inicio → Comprobar de nuevo** en ChatGPT | La vista de esa cuenta pudo consultar el equipo en ese momento. |
| [Pruebas de MCP](tests/mcp-control-center.test.ts) | El servidor publica la entrada lateral y responde a las consultas probadas. |
| [Recorrido aislado](scripts/verify-control-center-app.ts) con `--isolated-journey` | El panel muestra cambios de estado en una base de prueba. La entrega a un agente real queda fuera de esta simulación. |
| [Pruebas de video](tests/video-card.test.ts) | Consulta de capturas y selección de una imagen con un video de prueba. El envío a una conversación real depende del cliente. |

[Registro de evidencia](docs/EVIDENCE.md) &middot; [Arquitectura ampliada](docs/ARCHITECTURE.md)

</details>

## Diagnóstico

| Síntoma | Primer paso |
|---|---|
| ChatGPT muestra **Aplicación no disponible** | Abre `isymcp ui`. Si carga, comprueba `isymcp tunnel status` y `isymcp tunnel doctor`. Verifica que haya un solo proceso para el perfil y que apunte al repositorio actual. |
| El túnel configurado está desconectado | Si no hay otro proceso para el perfil, ejecuta `isymcp tunnel connect`. Vuelve a abrir ISyMCP y comprueba la hora en **Inicio**. |
| Falta la pestaña o conserva controles anteriores | Usa **Actualizar herramientas** en el complemento y recarga ChatGPT. |
| No aparece un destinatario | Abre una consola en **Agentes** y pulsa **Actualizar destinos** en **Actividad**. |
| La biblioteca está vacía | Registra el archivo con `isymcp media add` en el mismo equipo que atiende al conector. |
| Una acción solicita aprobación | Revisa el alcance y confirma por el canal del operador. El perfil de solo lectura rechaza solicitudes de escritura. |

## Seguridad

ISyMCP es un proyecto independiente y experimental, sin afiliación con OpenAI. Algunas funciones automatizan ChatGPT Web y pueden dejar de funcionar o estar sujetas a restricciones de la plataforma. Para uso programático desatendido, prefiere una API con soporte oficial.

Limita cada sesión a la carpeta y los permisos que necesite. Revisa qué resultados e imágenes van a salir del equipo antes de compartirlos. Mantén credenciales, cookies y archivos de sesión fuera de capturas, registros públicos e incidencias.

[Informar de un problema de seguridad](SECURITY.md) &middot; [Compatibilidad y riesgos](docs/compliance/FINAL_VERDICT.md)

---

<div align="center">

**[Guía del operador](GUIA.md)** &middot; **[Referencia técnica](docs/PRODUCT_DEEP_DIVE.md)** &middot; **[Cambios](CHANGELOG.md)** &middot; **[Descargas](https://github.com/DannyBaanks/ISyMCP/releases)**

<sub><a href="LICENSE">MIT</a> &middot; <a href="NOTICE">Avisos</a> &middot; <a href="THIRD_PARTY_NOTICES.md">Créditos de terceros</a></sub>

</div>
