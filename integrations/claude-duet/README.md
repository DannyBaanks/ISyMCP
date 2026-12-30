# claude-duet

Servidor MCP pequeño (HTTP + JSON-RPC, solo Python estándar) para usar ISyMCP desde un conector personalizado de Claude (Duet, claude.ai). Escucha solo en `127.0.0.1` y se publica con un túnel rápido de Cloudflare.

## Arranque

```bash
integrations/claude-duet/run.sh
```

Imprime la URL del conector (`https://<algo>.trycloudflare.com/mcp`). La URL cambia en cada arranque: pégala en el conector cada vez. El token vive en `~/.config/isymcp-duet/token` (0600) y nunca se imprime.

Si Cloudflare responde `429` al crear el túnel, espera un minuto y vuelve a lanzar solo el túnel:

```bash
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:8733
```

## Herramientas

### Agente de código local (directo sobre `repos.txt`)

| Herramienta | Tipo | Qué hace |
|---|---|---|
| `list_repos` | lectura | lista los repositorios autorizados en `repos.txt` y el estado del permiso / modo YOLO |
| `read_file` | lectura | lee archivos de texto con números de línea y paginación (`start_line`/`end_line`) |
| `view_image` | lectura | devuelve una imagen local (PNG/JPEG/WEBP/GIF, máx 5 MiB) como bloque visual MCP nativo |
| `list_files` | lectura | explora archivos y carpetas del repo (filtro `glob`, `max_depth`, omite `.git`/`node_modules`) |
| `search_code` | lectura | busca código con `ziggrep` (respaldo `rg`/`grep`) |
| `edit_file` | escritura (grant) | reemplazo exacto atómico (`old_string` → `new_string`) con diff unificado |
| `write_file` | escritura (grant) | crea, sobrescribe (atómico) o añade a un archivo del repo |
| `run_command` | ejecución (grant) | ejecuta bash directo en el repo (síncrono ≤90 s o `background=true` ≤1800 s) |
| `command_status` | lectura | consulta estado, `exit_code` y log de un comando en segundo plano |
| `command_stop` | ejecución (grant) | detiene el grupo de procesos de un comando en segundo plano |

### Inventario y delegación

| Herramienta | Tipo | Qué hace |
|---|---|---|
| `isymcp_status` | lectura | `isymcp status` sin sesiones ni rutas de log |
| `repo_sync` | lectura | cada repo frente a su rama predeterminada remota |
| `exec_request` | cola | pide ejecutar `codex` o `agy` en un repo de la lista; queda pendiente sin grant |
| `exec_approve` | cola | aprueba con el código de 6 dígitos que ve el operador |
| `exec_status`, `exec_models` | lectura | estado de una petición; modelos disponibles |
| extra | lectura | las que declares en `read-tools.json` |

Las herramientas de lectura funcionan con el token Bearer dentro de `repos.txt` (con validación realpath anti-traversal). Toda herramienta de escritura o ejecución (`edit_file`, `write_file`, `run_command`, `command_stop`) exige un permiso temporal activo (`isymcp duet on`) o **modo YOLO** (`isymcp duet yolo on`, apagado por defecto), y siempre respeta el interruptor `EXEC_DISABLED`.

En **modo YOLO** (`isymcp duet yolo on`):
- No hay caducidad ni límite de usos mientras no lo apagues (`isymcp duet yolo off` o `isymcp duet off`).
- No necesitas añadir carpetas a `repos.txt`: Duet puede pasar cualquier ruta absoluta (o nombre bajo `~/Development`) e incluso omitir `repo` cuando `path`/`cwd` es absoluto.
- Si declaras un [freno de comandos](#freno-de-comandos), también se aplica aquí.
- El Bearer token, el interruptor `EXEC_DISABLED`, el saneo de secretos en el entorno y la auditoría en `audit.jsonl` siguen activos.

```bash
integrations/claude-duet/approve.py list | show <id> | approve <id> | deny <id>
integrations/claude-duet/approve.py grant 4 [--uses N] [--open]   # permiso temporal (máx. 24 h, defecto 1000 usos)
integrations/claude-duet/approve.py grant off | status
integrations/claude-duet/approve.py yolo on | off | status        # modo YOLO persistente
integrations/claude-duet/approve.py kill | unkill                 # interruptor
```

## Configuración (fuera del repo)

| Archivo | Para qué |
|---|---|
| `~/.config/isymcp-duet/repos.txt` | rutas absolutas, una por línea: repos donde se puede ejecutar |
| `~/.config/isymcp-duet/sync-repos.json` | opcional: inventario de `repo_sync` (`{"/ruta": {"github": "dueño/repo", "remote": "origin"}}`) |
| `~/.config/isymcp-duet/read-tools.json` | opcional: herramientas de lectura propias |
| `/etc/isymcp-duet/keys.json` | apikeys de Duet en claro (0600 root; `sudo isymcp duet key`) |
| `~/.local/state/isymcp-duet/keys.hashes.json` | índice sha256 de apikeys activas; lo lee el servidor (0600 del usuario) |

`read-tools.json` admite solo argv fijos (sin shell y sin argumentos de Duet):

```json
{
  "board": {"description": "Tablero local. Solo lectura.", "argv": ["python3", "board.py"], "cwd": "~/proyecto"}
}
```

Variables: `ISYMCP_DUET_PORT` (8733), `ISYMCP_DUET_STATE`, `ISYMCP_DUET_TOKEN_FILE`, `ISYMCP_DUET_KEYSTORE` (`/etc/isymcp-duet/keys.json`), `ISYMCP_DUET_REPOS`, `ISYMCP_DUET_READ_TOOLS`, `ISYMCP_DUET_BACKUP_GLOB` (`refs/backup/*/ramas/*`: commits respaldados que `repo_sync` cuenta como archivados).

## Pruebas

```bash
python3 -m unittest discover -s integrations/claude-duet -p 'test_*.py'
```

## Atajo desde la CLI

```
isymcp duet on [2h]       # permiso temporal abierto (máx 24h, 1000 usos); levanta servidor y túnel si están caídos
isymcp duet yolo on|off   # modo YOLO persistente (sin caducidad ni repos.txt); apaga con off
isymcp duet reload        # reinicia solo el servidor MCP para cargar cambios sin cambiar la URL del túnel
isymcp duet status        # permiso, modo YOLO, servidor y URL del conector
isymcp duet off           # revoca permiso temporal y modo YOLO; servidor y túnel siguen (la URL no cambia)
isymcp duet tunnel [ngrok|cloudflare]  # muestra o cambia el proveedor del túnel
isymcp duet stop          # revoca todo y para servidor y túnel (con cloudflare la próxima URL será otra)
```

Si el túnel ya está vivo se reutiliza, así que la URL del conector de claude.ai no cambia.

### Túnel con ngrok (URL fija)

El túnel rápido de Cloudflare estrena URL en cada arranque y a veces tarda minutos en publicarla. Con una cuenta de ngrok la dirección se conserva:

```
ngrok config add-authtoken <token>   # una sola vez
isymcp duet tunnel ngrok             # queda guardado en tunnel.json del STATE
isymcp duet on 2h                    # o yolo on
```

- Si había un túnel abierto, el cambio abre el nuevo y luego cierra el anterior. Si no lo había, solo guarda la elección.
- Solo da la URL por buena cuando Duet responde en ella desde Internet.
- Si tu cuenta tiene un Cloud Endpoint en su dominio (`ERR_NGROK_334`), se conecta por `https://default.internal`.
- El inspector local de ngrok va apagado para no guardar el Bearer en claro.
- La dirección es pública y estable: la única barrera es la clave. Cierra con `isymcp duet stop` cuando no lo uses.
- Para volver: `isymcp duet tunnel cloudflare`.

### Apikeys (`isymcp duet key`)

Varias apikeys para el header `Authorization: Bearer <key>` (el token legado de `~/.config/isymcp-duet/token` sigue funcionando).

```bash
sudo isymcp duet key                    # muestra la key activa; crea 'default' si no hay ninguna
sudo isymcp duet key new [--name N]     # crea otra y la imprime
sudo isymcp duet key list               # id, nombre, prefijo, creada, estado (sin secretos)
sudo isymcp duet key show [id|nombre]   # imprime la key en claro
sudo isymcp duet key revoke <id|nombre> # revocación inmediata, sin reiniciar el servidor
isymcp duet key status                  # cuántas activas hay (no exige sudo)
```

- Las keys en claro viven en `/etc/isymcp-duet/keys.json` (0600, root): leerlas o crearlas exige `sudo`.
- El servidor corre como el usuario y nunca ve la key: solo lee el índice `~/.local/state/isymcp-duet/keys.hashes.json` (sha256, 0600 del usuario), que la CLI reescribe en cada alta o revocación. El servidor lo relee cuando cambia el mtime.
- `ISYMCP_DUET_KEYSTORE` mueve el keystore root (por defecto `/etc/isymcp-duet/keys.json`).

## Red de los agentes: solo GitHub

Por defecto `codex exec -s workspace-write` no tiene red, así que un agente no puede hacer
`git push` ni abrir PRs. Con el perfil `codex-duet.config.toml` instalado en
`~/.codex/duet.config.toml`, el servidor lanza `codex exec -p duet` y el sandbox solo puede
salir a `github.com` y `api.github.com` a través del proxy de Codex. Cualquier otro dominio
responde "not on the allowlist" y las conexiones directas (sin proxy) fallan con
`Network is unreachable`. Las credenciales son las de `gh` del operador: lo que el agente publique
queda en esa cuenta de GitHub.

## Freno de comandos

El modo YOLO quita el permiso temporal, no la revisión. Si creas `~/.config/isymcp-duet/exec-hook.json`, Duet consulta ese programa antes de cada `run_command`, con o sin YOLO:

```json
{"argv": ["/usr/bin/python3", "/ruta/absoluta/al/hook.py"], "timeout": 5}
```

- Usa el protocolo de los hooks `PreToolUse` de Claude Code, así que puedes reutilizar el mismo script.
- Si el programa falla, tarda demasiado o responde algo que Duet no entiende, el comando **no se ejecuta**.
- `edit_file` y `write_file` no pueden modificar la configuración ni los archivos citados en `argv`.
- `list_repos` muestra `freno_comandos`: `activo`, `sin configurar` o el error.
- Para quitarlo, borra el archivo y reinicia Duet.

La misma configuración protege también las otras puertas de ISyMCP que ejecutan comandos: `shell_exec`, `codex_exec`, `codex_write_stdin` (cuando el proceso es una shell), sus variantes por `codex_tool_call` y los trabajos de compute (`src/shell/exec-guard.ts`).

**Límites.** Lee el texto del comando, no aísla el proceso: lo que tu hook no reconozca, pasa. No ve los comandos que ejecutan por su cuenta los agentes que lanza `exec_request`: Codex va con su sandbox `workspace-write`, que protege lo de fuera del repo pero no el repo mismo, y `agy` depende de su propia configuración. Un comando partido en varios `codex_write_stdin` tampoco se reconoce. Sin configuración no hay freno.
