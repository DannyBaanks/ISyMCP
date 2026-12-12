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

| Herramienta | Tipo | Qué hace |
|---|---|---|
| `isymcp_status` | lectura | `isymcp status` sin sesiones ni rutas de log |
| `repo_sync` | lectura | cada repo frente a su rama predeterminada remota |
| `exec_request` | cola | pide ejecutar `codex` o `agy` en un repo de la lista; queda pendiente |
| `exec_approve` | cola | aprueba con el código de 6 dígitos que ve el operador |
| `exec_status`, `exec_models` | lectura | estado de una petición; modelos disponibles |
| extra | lectura | las que declares en `read-tools.json` |

Duet nunca ejecuta directamente: el operador aprueba en su terminal.

```bash
integrations/claude-duet/approve.py list | show <id> | approve <id> | deny <id>
integrations/claude-duet/approve.py grant 2 [--uses N] [--open]   # permiso temporal (máx. 24 h)
integrations/claude-duet/approve.py grant off | status
integrations/claude-duet/approve.py kill | unkill                 # interruptor
```

## Configuración (fuera del repo)

| Archivo | Para qué |
|---|---|
| `~/.config/isymcp-duet/repos.txt` | rutas absolutas, una por línea: repos donde se puede ejecutar |
| `~/.config/isymcp-duet/sync-repos.json` | opcional: inventario de `repo_sync` (`{"/ruta": {"github": "dueño/repo", "remote": "origin"}}`) |
| `~/.config/isymcp-duet/read-tools.json` | opcional: herramientas de lectura propias |

`read-tools.json` admite solo argv fijos (sin shell y sin argumentos de Duet):

```json
{
  "board": {"description": "Tablero local. Solo lectura.", "argv": ["python3", "board.py"], "cwd": "~/proyecto"}
}
```

Variables: `ISYMCP_DUET_PORT` (8733), `ISYMCP_DUET_STATE`, `ISYMCP_DUET_TOKEN_FILE`, `ISYMCP_DUET_REPOS`, `ISYMCP_DUET_READ_TOOLS`, `ISYMCP_DUET_BACKUP_GLOB` (`refs/backup/*/ramas/*`: commits respaldados que `repo_sync` cuenta como archivados).

## Pruebas

```bash
python3 -m unittest discover -s integrations/claude-duet -p 'test_*.py'
```

## Atajo desde la CLI

```
isymcp duet on 2h    # permiso temporal abierto (máx 24h); levanta servidor y túnel si están caídos
isymcp duet status   # permiso, servidor y URL del conector
isymcp duet off      # revoca el permiso; servidor y túnel siguen (la URL no cambia)
isymcp duet stop     # revoca y para todo (la próxima URL será otra)
```

Si el túnel ya está vivo se reutiliza, así que la URL del conector de claude.ai no cambia.

## Red de los agentes: solo GitHub

Por defecto `codex exec -s workspace-write` no tiene red, así que un agente no puede hacer
`git push` ni abrir PRs. Con el perfil `codex-duet.config.toml` instalado en
`~/.codex/duet.config.toml`, el servidor lanza `codex exec -p duet` y el sandbox solo puede
salir a `github.com` y `api.github.com` a través del proxy de Codex. Cualquier otro dominio
responde "not on the allowlist" y las conexiones directas (sin proxy) fallan con
`Network is unreachable`. Las credenciales son las de `gh` del operador: lo que el agente publique
queda en esa cuenta de GitHub.
