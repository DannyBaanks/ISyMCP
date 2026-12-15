#!/usr/bin/env python3
"""isymcp_duet — servidor MCP (HTTP, JSON-RPC) para Claude Duet.

Capas:
- Lectura (siempre, dentro de repos.txt): isymcp_status, repo_sync, list_repos,
  read_file, list_files, search_code, command_status y las herramientas extra
  que el operador declare en ~/.config/isymcp-duet/read-tools.json.
- Agente local directo (requiere permiso temporal activo vía `isymcp duet on`
  o `approve.py grant`): edit_file, write_file, run_command (síncrono <=90s o
  background <=1800s) y command_stop. Todo confinado a los repos de repos.txt,
  con entorno limpio y auditoría completa.
- Delegación por cola (opcional): exec_request / exec_approve / exec_status /
  exec_models para lanzar codex o agy.
- Interruptor: si existe ~/.local/state/isymcp-duet/EXEC_DISABLED, se bloquean
  todas las herramientas de escritura y ejecución.
- Auditoría: cada evento en ~/.local/state/isymcp-duet/audit.jsonl. El IP que se
  registra es el que llega por Cloudflare (suele ser de la nube de Anthropic),
  no identifica a una persona.

Autenticación: Authorization: Bearer <token> en cada petición, token en
~/.config/isymcp-duet/token (0600). Escucha solo en 127.0.0.1.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import hmac
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)
import agent_tools  # noqa: E402

PROTOCOL_VERSION = "2025-06-18"
SERVER_INFO = {"name": "isymcp-duet", "version": "0.4.0"}
INSTRUCTIONS = (
    "Tienes acceso directo como agente de código local en la máquina del operador. "
    "Usa list_repos para ver repos y si el modo YOLO está activo. "
    "Lectura: list_repos, read_file, view_image (imágenes PNG/JPEG/WEBP/GIF nativas), list_files, "
    "search_code, command_status, repo_sync, isymcp_status. "
    "Edición y ejecución: edit_file, write_file, run_command, command_stop. "
    "En modo YOLO no necesitas permiso temporal ni que el repo esté en repos.txt: puedes pasar cualquier "
    "ruta absoluta (o nombre bajo ~/Development) en repo/path/cwd, o incluso omitir repo cuando path/cwd "
    "es absoluto. Fuera de modo YOLO, las rutas se confinan a repos.txt y escritura/ejecución requiere "
    "`isymcp duet on`. "
    "En run_command, los comandos síncronos tienen un tope de 90s (límite de Cloudflare); para builds "
    "o tests largos usa background=true y consulta command_status. "
    "Para ver capturas o previews usa view_image en vez de imprimir base64. "
    "Al hacer commits en repos compartidos usa `git commit -- <rutas>` y no hagas push ni borrados masivos "
    "sin confirmación explícita del operador."
)
HOME = Path.home()
TOKEN_PATH = Path(os.environ.get("ISYMCP_DUET_TOKEN_FILE", HOME / ".config/isymcp-duet/token"))
REPOS_FILE = Path(os.environ.get("ISYMCP_DUET_REPOS", HOME / ".config/isymcp-duet/repos.txt"))
READ_TOOLS_FILE = Path(os.environ.get("ISYMCP_DUET_READ_TOOLS", HOME / ".config/isymcp-duet/read-tools.json"))
# Refs de respaldo que repo_sync cuenta como "archivados" y no como trabajo pendiente.
BACKUP_GLOB = os.environ.get("ISYMCP_DUET_BACKUP_GLOB", "refs/backup/*/ramas/*")
STATE = Path(os.environ.get("ISYMCP_DUET_STATE", HOME / ".local/state/isymcp-duet"))
REQ_DIR = STATE / "requests"
AUDIT = STATE / "audit.jsonl"
KILL = STATE / "EXEC_DISABLED"
GRANT_FILE = STATE / "grant.json"
YOLO_FILE = STATE / "yolo.json"
# Índice de hashes de las apikeys de Duet (las gestiona `sudo isymcp duet key`).
# El servidor corre como el usuario: aquí solo hay sha256, nunca la key en claro.
KEY_HASHES_FILE = STATE / "keys.hashes.json"
GRANT_MAX_HOURS = 24
GRANT_DEFAULT_USES = 1000
GRANT_MAX_USES = 10000
MAX_OUTPUT = 64 * 1024
MAX_HTTP_BODY = 2 * 1024 * 1024
TIMEOUT_S = 20
PROMPT_MAX = 2000

# --- Lectura -----------------------------------------------------------------
READ_TOOLS = {
    "isymcp_status": {
        "description": "Estado de ISyMCP (servicios, túnel). Solo lectura.",
        "argv": ["isymcp", "status"],
        "cwd": str(HOME),
        "drop_prefixes": ("sessions", "conversacion", "log ", "server ", "connector"),
    },
}
_NAME_RE = re.compile(r"[a-z][a-z0-9_]{0,40}")


def load_extra_read_tools(path: Path) -> dict:
    """Herramientas de lectura locales del operador: {"nombre": {"description", "argv", "cwd"}}.

    Viven fuera del repo. argv es una lista fija (sin shell); no admiten argumentos de Duet.
    """
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text())
    except (OSError, ValueError):
        print(f"aviso: {path} ilegible; sin herramientas extra", file=sys.stderr)
        return {}
    out = {}
    for name, spec in raw.items() if isinstance(raw, dict) else ():
        argv = spec.get("argv") if isinstance(spec, dict) else None
        if not (_NAME_RE.fullmatch(name) and isinstance(argv, list) and argv
                and all(isinstance(a, str) for a in argv)):
            print(f"aviso: herramienta extra inválida ignorada: {name!r}", file=sys.stderr)
            continue
        out[name] = {"description": str(spec.get("description") or name)[:500], "argv": argv,
                     "cwd": os.path.expanduser(str(spec.get("cwd") or HOME))}
    return out


READ_TOOLS.update({k: v for k, v in load_extra_read_tools(READ_TOOLS_FILE).items() if k not in READ_TOOLS})

# --- Agentes permitidos (argv fijo; el prompt va como un solo elemento) -------
# Perfil de Codex para Duet: si existe $CODEX_HOME/<perfil>.config.toml se pasa con -p.
# El de ejemplo (codex-duet.config.toml) abre la red del sandbox SOLO hacia GitHub vía el proxy de Codex.
CODEX_PROFILE = os.environ.get("ISYMCP_DUET_CODEX_PROFILE", "duet")


def codex_profile_args() -> list[str]:
    codex_home = Path(os.environ.get("CODEX_HOME") or HOME / ".codex")
    if CODEX_PROFILE and (codex_home / f"{CODEX_PROFILE}.config.toml").is_file():
        return ["-p", CODEX_PROFILE]
    return []


AGENTS = {
    "codex": lambda repo, prompt, model=None: (
        ["codex", "exec", *codex_profile_args(), "-C", repo, "-s", "workspace-write"]
        + (["-m", model] if model else []) + [prompt]),
    "agy": lambda repo, prompt, model=None: (
        ["agy", "-p", prompt, "--add-dir", repo] + (["--model", model] if model else [])),
}
MODELS_AGENTS = {"codex", "agy"}  # agentes que admiten selección de modelo
EXEC_TIMEOUT_S = 1800
MODEL_FAMILIES = ("luna", "sol", "astra", "terra")
_models_cache: dict = {"at": 0.0, "slugs": []}


EFFORT_RE = re.compile(r"-(none|low|medium|high|xhigh|max)$")


def _fetch_models(agent: str) -> list[str]:
    """Slugs disponibles: codex -> `codex debug models` (visibility=list); agy -> `agy models`."""
    try:
        if agent == "codex":
            proc = subprocess.run(["codex", "debug", "models"], capture_output=True, timeout=TIMEOUT_S, check=False)
            data = json.loads(proc.stdout or b"{}")
            return [m["slug"] for m in data.get("models", []) if m.get("visibility") == "list"]
        proc = subprocess.run(["agy", "models"], capture_output=True, timeout=60, check=False)
        return [ln.split("\t")[0].strip() for ln in proc.stdout.decode("utf-8", "replace").splitlines()
                if "\t" in ln and not ln.startswith(("Fetching", " "))]
    except (subprocess.TimeoutExpired, json.JSONDecodeError, OSError):
        return []


def visible_models(agent: str = "codex") -> list[str]:
    """Modelos del agente, cacheados 5 min."""
    now = time.time()
    hit = _models_cache.get(agent)
    if hit and now - hit[0] < 300 and hit[1]:
        return hit[1]
    slugs = _fetch_models(agent)
    _models_cache[agent] = (now, slugs)
    return slugs


def _version_key(slug: str) -> tuple:
    nums = re.findall(r"\d+", slug)
    return tuple(int(x) for x in nums[:3])


def resolve_model(agent: str, name: str) -> str | None:
    """Slug exacto, o familia: codex (luna/sol/astra/terra -> la versión más nueva);
    agy (hydrogen/neon/carbon/opus-5-5/...) -> esfuerzo medium si existe, si no el primero."""
    slugs = visible_models(agent)
    if name in slugs:
        return name
    if agent == "codex" and name in MODEL_FAMILIES:
        fam = [x for x in slugs if x.endswith("-" + name)]
        return max(fam, key=_version_key) if fam else None
    if agent == "agy":
        fam = [x for x in slugs if EFFORT_RE.sub("", x) == name]
        if fam:
            return next((x for x in fam if x.endswith("-medium")), fam[0])
    return None


def load_or_create_token() -> str:
    if TOKEN_PATH.exists():
        return TOKEN_PATH.read_text().strip()
    TOKEN_PATH.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    fd = os.open(TOKEN_PATH, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        fh.write(token + "\n")
    os.chmod(TOKEN_PATH, 0o600)
    return token


def load_key_hashes() -> set[str]:
    """sha256 de las apikeys activas (índice escrito por `sudo isymcp duet key`)."""
    try:
        raw = json.loads(KEY_HASHES_FILE.read_text())
    except (OSError, ValueError):
        return set()
    keys = raw.get("keys") if isinstance(raw, dict) else None
    if not isinstance(keys, dict):
        return set()
    out = set()
    for v in keys.values():
        if isinstance(v, dict) and v.get("active", True) and isinstance(v.get("hash"), str):
            out.add(v["hash"])
    return out


def key_hash_allowed(given: bytes, key_hashes) -> bool:
    """¿`given` (header Authorization completo) es `Bearer <apikey>` de alguna key activa?"""
    if not given.startswith(b"Bearer ") or not key_hashes:
        return False
    digest = hashlib.sha256(given[len(b"Bearer "):]).hexdigest()
    return any(hmac.compare_digest(digest, h) for h in key_hashes)


def audit(event: str, **fields) -> None:
    STATE.mkdir(parents=True, exist_ok=True)
    rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": event, **fields}
    with open(AUDIT, "a") as fh:
        fh.write(json.dumps(rec, ensure_ascii=False) + "\n")


def read_repos() -> list[Path]:
    if not REPOS_FILE.exists():
        return []
    out = []
    for raw in REPOS_FILE.read_text().splitlines():
        p = raw.strip()
        if p and not p.startswith("#"):
            out.append(Path(p))
    return out


def run_read_tool(name: str) -> dict:
    spec = READ_TOOLS[name]
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(HOME), "LANG": "C.UTF-8"}
    try:
        proc = subprocess.run(spec["argv"], cwd=spec["cwd"], env=env, capture_output=True, timeout=TIMEOUT_S, check=False)
    except subprocess.TimeoutExpired:
        return {"content": [{"type": "text", "text": f"timeout tras {TIMEOUT_S}s"}], "isError": True}
    except FileNotFoundError as exc:
        return {"content": [{"type": "text", "text": f"comando no encontrado: {exc.filename}"}], "isError": True}
    stdout = proc.stdout
    drop = spec.get("drop_prefixes")
    if drop:
        kept = [ln for ln in stdout.decode("utf-8", "replace").splitlines() if not ln.strip().startswith(drop)]
        stdout = ("\n".join(kept) + "\n").encode()
    out = (stdout + (b"\n--- stderr ---\n" + proc.stderr if proc.stderr else b""))[:MAX_OUTPUT]
    return {"content": [{"type": "text", "text": out.decode("utf-8", "replace")}], "isError": proc.returncode != 0}


def _git(repo: Path, *args: str) -> str:
    proc = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, timeout=TIMEOUT_S, check=False)
    return proc.stdout.decode("utf-8", "replace").strip() if proc.returncode == 0 else ""


def _github_defaults() -> dict[str, tuple[str, str]]:
    """One paginated query for all owned repositories, including renamed branches."""
    query = """query($endCursor: String) {
      viewer { repositories(first: 100, after: $endCursor, ownerAffiliations: [OWNER]) {
        nodes { nameWithOwner defaultBranchRef { name target { oid } } }
        pageInfo { hasNextPage endCursor }
      } }
    }"""
    try:
        proc = subprocess.run(
            ["gh", "api", "graphql", "--paginate", "-f", "query=" + query,
             "--jq", ".data.viewer.repositories.nodes[]"],
            capture_output=True, timeout=TIMEOUT_S, check=True, text=True,
        )
        defaults = {}
        for line in proc.stdout.splitlines():
            node = json.loads(line)
            ref = node.get("defaultBranchRef")
            if ref:
                defaults[node["nameWithOwner"].lower()] = (ref["name"], ref["target"]["oid"])
        return defaults
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        return {}


def _sync_line(repo: Path, config: dict, defaults: dict) -> str:
    if not (repo / ".git").exists():
        return f"{repo.name}: no es un repo git"
    remote = config.get("remote", "origin")
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_./-]*", remote):
        return f"{repo.name}: remoto inválido"
    try:
        branch = _git(repo, "rev-parse", "--abbrev-ref", "HEAD") or "?"
        head = _git(repo, "rev-parse", "--short", "HEAD") or "?"
        status = subprocess.run(
            ["git", "--no-optional-locks", "-C", str(repo), "status", "--porcelain"],
            capture_output=True, timeout=TIMEOUT_S, check=False,
        )
        dirty = len(status.stdout.splitlines()) if status.returncode == 0 else "?"
        target = defaults.get(config.get("github", "").lower())
        if not target:
            refs = _git(repo, "ls-remote", "--symref", remote, "HEAD")
            match = re.search(r"^ref: refs/heads/(.+)\tHEAD$", refs, re.M)
            oid = re.search(r"^([a-f0-9]{40,64})\tHEAD$", refs, re.M)
            if match and oid:
                target = match[1], oid[1]
        ahead = behind = other = archived = "?"
        default = "?"
        if target:
            default, sha = target
            if not _git(repo, "rev-parse", "--verify", sha + "^{commit}"):
                _git(repo, "fetch", "--no-tags", "--no-write-fetch-head", "--quiet",
                     remote, "refs/heads/" + default)
            counts = _git(repo, "rev-list", "--left-right", "--count", "HEAD..." + sha)
            if counts and _git(repo, "merge-base", "HEAD", sha):
                ahead, behind = counts.split()
                # Exclude only the saved history. Later commits on the very
                # same branch must still be reported as new work.
                args = ("rev-list", "--count", "--branches", "--not", "HEAD", sha)
                total = _git(repo, *args)
                pending = _git(repo, *args, "--glob=" + BACKUP_GLOB)
                if total.isdecimal() and pending.isdecimal() and int(total) >= int(pending):
                    other = pending
                    archived = str(int(total) - int(pending))
        return (f"{repo.name}: rama={branch} head={head} base={remote}/{default} "
                f"sin_subir={ahead} sin_bajar={behind} sin_confirmar={dirty} "
                f"otras_ramas={other} archivados={archived}")
    except (OSError, subprocess.TimeoutExpired):
        return f"{repo.name}: consulta incompleta"


def repo_sync() -> dict:
    # Keep extra status entries out of the execution allowlist in read_repos().
    config_path = REPOS_FILE.with_name("sync-repos.json")
    try:
        config = json.loads(config_path.read_text()) if config_path.exists() else {}
    except (OSError, ValueError):
        return {"content": [{"type": "text", "text": "sync-repos.json ilegible"}], "isError": True}
    repos = {Path(path): entry for path, entry in config.items()}
    if not config_path.exists():
        repos = {repo: {} for repo in read_repos()}
    if not repos:
        return {"content": [{"type": "text", "text": "sin lista de repos (repos.txt)"}], "isError": True}
    defaults = _github_defaults() if config else {}
    with ThreadPoolExecutor(max_workers=6) as pool:
        lines = list(pool.map(lambda repo: _sync_line(repo, repos[repo], defaults), repos))
    return {"content": [{"type": "text", "text": "\n".join(lines)}], "isError": False}


# --- Cola de ejecución ---------------------------------------------------------
def _resolve_repo(name: str) -> Path | None:
    for repo in read_repos():
        if repo.name == name:
            return repo
    return None


def exec_request(args: dict, ctx: dict) -> dict:
    def fail(msg: str) -> dict:
        audit("rejected", reason=msg, client=ctx.get("client"))
        return {"content": [{"type": "text", "text": f"rechazado: {msg}"}], "isError": True}

    if KILL.exists():
        return fail("ejecución desactivada (interruptor EXEC_DISABLED)")
    yolo = yolo_enabled()
    grant = args.get("grant")
    grant_ok = yolo
    via_mode = "modo_yolo" if yolo else "permiso_temporal"
    if not yolo and (grant or (_read_grant() or {}).get("open")):
        ok, why = check_grant(str(grant or ""))
        if not ok:
            return fail(why)
        grant_ok = True
    agent = args.get("agent")
    if agent not in AGENTS:
        return fail(f"agente no permitido: {agent!r} (permitidos: {', '.join(AGENTS)})")
    repo = agent_tools.resolve_repo(str(args.get("repo", "")), read_repos(), yolo=yolo)
    if repo is None:
        return fail("repo fuera de repos.txt")
    prompt = args.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > PROMPT_MAX:
        return fail(f"prompt vacío o mayor de {PROMPT_MAX} caracteres")
    if "\x00" in prompt:
        return fail("prompt con bytes nulos")
    model = None
    if args.get("model"):
        if agent not in MODELS_AGENTS:
            return fail(f"el agente {agent} no admite seleccionar modelo")
        model = resolve_model(agent, str(args["model"]))
        if model is None:
            return fail(f"modelo no disponible: {args['model']!r} (usa exec_models)")
    req_id = uuid.uuid4().hex[:12]
    REQ_DIR.mkdir(parents=True, exist_ok=True)
    req = {
        "id": req_id, "status": "approved" if grant_ok else "pending", "agent": agent, "repo": str(repo), "model": model,
        "prompt": prompt, "client": ctx.get("client"), "created": time.time(),
        "approved_via": via_mode if grant_ok else None,
    }
    (REQ_DIR / f"{req_id}.json").write_text(json.dumps(req, ensure_ascii=False, indent=2))
    audit("requested", id=req_id, agent=agent, model=model, repo=repo.name, prompt_chars=len(prompt), client=ctx.get("client"))
    if grant_ok:
        if not yolo:
            consume_grant()
        threading.Thread(target=execute, args=(req_id, via_mode), daemon=True).start()
        text = f"Petición {req_id} aprobada ({via_mode}) y ejecutándose. Consulta exec_status con este id."
        return {"content": [{"type": "text", "text": text}], "isError": False}
    text = (f"Petición {req_id} en cola (pendiente de aprobación local). "
            f"Consulta exec_status con este id cuando el operador la apruebe.")
    return {"content": [{"type": "text", "text": text}], "isError": False}


def exec_status(args: dict) -> dict:
    req_id = str(args.get("id", ""))
    if not re.fullmatch(r"[0-9a-f]{12}", req_id):
        return {"content": [{"type": "text", "text": "id inválido"}], "isError": True}
    path = REQ_DIR / f"{req_id}.json"
    if not path.exists():
        return {"content": [{"type": "text", "text": "no existe"}], "isError": True}
    req = json.loads(path.read_text())
    lines = [f"id={req_id} status={req['status']} agente={req['agent']} modelo={req.get('model') or 'predeterminado'} repo={Path(req['repo']).name}"]
    if req.get("exit_code") is not None:
        lines.append(f"exit_code={req['exit_code']}")
    if req.get("output"):
        lines.append("--- salida ---")
        lines.append(req["output"][-MAX_OUTPUT:])
    return {"content": [{"type": "text", "text": "\n".join(lines)}], "isError": False}


# --- Ejecución y aprobación por código -----------------------------------------
CODE_TTL_S = 600
CODE_MAX_TRIES = 3
_lock = threading.Lock()


def _hash_code(code: str) -> str:
    return hashlib.sha256(f"{code}".encode()).hexdigest()


def new_code(req_id: str) -> str:
    """Genera un código de 6 dígitos para una petición pendiente (reemplaza el anterior)."""
    code = f"{secrets.randbelow(1_000_000):06d}"
    path = REQ_DIR / f"{req_id}.json"
    with _lock:
        req = json.loads(path.read_text())
        req.update(code_hash=_hash_code(code), code_expires=time.time() + CODE_TTL_S, code_tries=0)
        path.write_text(json.dumps(req, ensure_ascii=False, indent=2))
    return code


def _load(req_id: str) -> tuple[Path, dict]:
    path = REQ_DIR / f"{req_id}.json"
    return path, json.loads(path.read_text())


def _save(path: Path, req: dict) -> None:
    path.write_text(json.dumps(req, ensure_ascii=False, indent=2))


def _read_grant() -> dict | None:
    if not GRANT_FILE.exists():
        return None
    try:
        data = json.loads(GRANT_FILE.read_text())
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _write_grant_atomic(g: dict) -> None:
    GRANT_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = GRANT_FILE.with_suffix(".json.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        fh.write(json.dumps(g, indent=2))
    os.replace(tmp, GRANT_FILE)


def yolo_enabled() -> bool:
    """True solo si existe yolo.json con enabled=true y el interruptor EXEC_DISABLED no está activo."""
    if KILL.exists() or not YOLO_FILE.exists():
        return False
    try:
        data = json.loads(YOLO_FILE.read_text())
        return isinstance(data, dict) and data.get("enabled") is True
    except (OSError, ValueError):
        return False


def set_yolo(enabled: bool) -> None:
    if enabled:
        YOLO_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = YOLO_FILE.with_suffix(".json.tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(json.dumps({"enabled": True, "created": time.time()}, indent=2))
        os.replace(tmp, YOLO_FILE)
        audit("yolo_enabled")
    else:
        YOLO_FILE.unlink(missing_ok=True)
        audit("yolo_disabled")


def grant_summary() -> str:
    if KILL.exists():
        return "BLOQUEADO (interruptor EXEC_DISABLED activo)"
    if yolo_enabled():
        return "MODO YOLO ACTIVO (sin caducidad ni límite de usos; acceso libre a cualquier ruta local)"
    g = _read_grant()
    if not g:
        return "inactivo (solo lectura; ejecuta 'isymcp duet on 4h' o 'isymcp duet yolo on')"
    left = float(g.get("expires", 0)) - time.time()
    uses = int(g.get("uses", 0))
    max_uses = int(g.get("max_uses", 0))
    if left <= 0:
        return "vencido (solo lectura; ejecuta 'isymcp duet on 4h' o 'isymcp duet yolo on')"
    if uses >= max_uses:
        return f"agotado ({uses}/{max_uses} usos; ejecuta 'isymcp duet on 4h' o 'isymcp duet yolo on')"
    mode = "abierto" if g.get("open") else "con token"
    return f"ACTIVO ({mode}, quedan {left / 3600:.1f} h, usos {uses}/{max_uses})"


def check_grant(token: str) -> tuple[bool, str]:
    """Valida el permiso temporal. Devuelve (ok, motivo). Consume un uso si ok (el llamador lo guarda)."""
    g = _read_grant()
    if not g:
        return False, "no hay permiso temporal activo"
    if time.time() > float(g.get("expires", 0)):
        return False, "el permiso temporal caducó"
    if int(g.get("uses", 0)) >= int(g.get("max_uses", 0)):
        return False, "el permiso temporal agotó sus usos"
    if g.get("open"):
        # Permiso abierto: vive solo en el servidor; no se acepta ni se exige token en la petición.
        return True, ""
    if not token:
        return False, "este permiso requiere token"
    if not hmac.compare_digest(str(g.get("hash") or ""), _hash_code(token)):
        return False, "permiso temporal incorrecto"
    return True, ""


def consume_grant() -> None:
    with _lock:
        g = _read_grant()
        if not g:
            return
        g["uses"] = int(g.get("uses", 0)) + 1
        _write_grant_atomic(g)


def check_and_consume_grant(token: str) -> tuple[bool, str]:
    """Valida y consume un uso de forma atómica bajo lock."""
    with _lock:
        ok, why = check_grant(token)
        if not ok:
            return False, why
        g = _read_grant()
        if not g:
            return False, "no hay permiso temporal activo"
        g["uses"] = int(g.get("uses", 0)) + 1
        _write_grant_atomic(g)
        return True, ""


def authorize_local_write(args: dict, ctx: dict, tool_name: str) -> str | None:
    """Puerta fail-closed para herramientas locales de escritura/ejecución. Devuelve error o None si OK."""
    if KILL.exists():
        msg = "ejecución desactivada (interruptor EXEC_DISABLED)"
        audit("rejected", tool=tool_name, reason=msg, client=ctx.get("client"))
        return f"rechazado: {msg}"
    if yolo_enabled():
        return None
    token = str(args.get("grant") or "")
    ok, why = check_and_consume_grant(token)
    if not ok:
        audit("rejected", tool=tool_name, reason=why, client=ctx.get("client"))
        return f"rechazado: {why} — ejecuta 'isymcp duet on 4h' o 'isymcp duet yolo on' en tu terminal"
    return None


def execute(req_id: str, via: str) -> dict:
    """Ejecuta una petición ya aprobada (argv fijo, sin shell). Bloqueante."""
    path, req = _load(req_id)
    argv = AGENTS[req["agent"]](req["repo"], req["prompt"], req.get("model"))
    with _lock:
        req.update(status="running", started=time.time(), approved_via=via)
        _save(path, req)
    audit("approved", id=req_id, via=via, agent=req["agent"], model=req.get("model"),
          repo=Path(req["repo"]).name, client=req["client"])
    try:
        proc = subprocess.run(argv, cwd=req["repo"], capture_output=True, timeout=EXEC_TIMEOUT_S, check=False)
        out = proc.stdout.decode("utf-8", "replace") + (("\n--- stderr ---\n" + proc.stderr.decode("utf-8", "replace")) if proc.stderr else "")
        req.update(status="done", exit_code=proc.returncode, output=out[-MAX_OUTPUT:])
    except subprocess.TimeoutExpired as exc:
        req.update(status="timeout", exit_code=None, output=(exc.stdout or b"").decode("utf-8", "replace")[-MAX_OUTPUT:])
    req["finished"] = time.time()
    with _lock:
        _save(path, req)
    audit("finished", id=req_id, status=req["status"], exit_code=req.get("exit_code"))
    return req


def exec_approve(args: dict, ctx: dict) -> dict:
    req_id = str(args.get("id", ""))
    code = str(args.get("code", ""))
    if not re.fullmatch(r"[0-9a-f]{12}", req_id) or not re.fullmatch(r"\d{6}", code):
        return {"content": [{"type": "text", "text": "id o código con formato inválido"}], "isError": True}
    if KILL.exists():
        return {"content": [{"type": "text", "text": "ejecución desactivada (interruptor)"}], "isError": True}
    path = REQ_DIR / f"{req_id}.json"
    if not path.exists():
        return {"content": [{"type": "text", "text": "no existe"}], "isError": True}
    with _lock:
        path, req = _load(req_id)
        if req["status"] != "pending" or not req.get("code_hash"):
            return {"content": [{"type": "text", "text": f"no se puede aprobar: estado {req['status']}"}], "isError": True}
        if time.time() > req.get("code_expires", 0):
            audit("code_expired", id=req_id, client=ctx.get("client"))
            return {"content": [{"type": "text", "text": "el código caducó: pide al operador uno nuevo (approve.py list)"}], "isError": True}
        if not hmac.compare_digest(req["code_hash"], _hash_code(code)):
            req["code_tries"] = req.get("code_tries", 0) + 1
            audit("code_wrong", id=req_id, tries=req["code_tries"], client=ctx.get("client"))
            if req["code_tries"] >= CODE_MAX_TRIES:
                req["status"] = "denied"
                audit("denied", id=req_id, reason="demasiados códigos incorrectos")
            _save(path, req)
            return {"content": [{"type": "text", "text": "código incorrecto"}], "isError": True}
        req.update(status="approved", code_hash=None)
        _save(path, req)
    threading.Thread(target=execute, args=(req_id, "codigo_duet"), daemon=True).start()
    return {"content": [{"type": "text", "text": f"aprobada {req_id}: ejecutando. Consulta exec_status en unos minutos."}],
            "isError": False}


# --- Registro de herramientas ------------------------------------------------
def _schema(props: dict | None = None, required: list[str] | None = None) -> dict:
    s = {"type": "object", "properties": props or {}, "additionalProperties": False}
    if required:
        s["required"] = required
    return s


TOOLS = {
    name: {"description": spec["description"], "schema": _schema(), "readOnly": True}
    for name, spec in READ_TOOLS.items()
}
TOOLS["repo_sync"] = {
    "description": "Estado de los repos configurados frente a su rama predeterminada remota. sin_subir y sin_bajar comparan HEAD. otras_ramas cuenta commits locales pendientes fuera de ambos. archivados cuenta por separado los respaldados en refs de respaldo (refs/backup/*/ramas por defecto). ? indica datos sin verificar. Solo lectura.",
    "schema": _schema(), "readOnly": True,
}
TOOLS["list_repos"] = {
    "description": "Lista los repositorios locales autorizados en repos.txt (nombre y ruta) y el estado actual del permiso temporal de escritura/ejecución. Rápido y solo lectura.",
    "schema": _schema({
        "filter": {"type": "string", "description": "Subcadena opcional para filtrar por nombre o ruta."},
    }),
    "readOnly": True,
}
TOOLS["read_file"] = {
    "description": "Lee un archivo de texto con números de línea y paginación (por defecto 400 líneas, máx 1000). En modo YOLO puedes pasar cualquier ruta absoluta en path (omitiendo repo) o cualquier carpeta en repo. Solo lectura.",
    "schema": _schema({
        "repo": {"type": "string", "description": "Nombre (basename) o ruta del repo; opcional en modo YOLO si path es absoluto."},
        "path": {"type": "string", "description": "Ruta relativa al repo o ruta absoluta (en modo YOLO acepta cualquier ruta local)."},
        "start_line": {"type": "integer", "minimum": 1, "description": "Primera línea a leer (1-indexed, por defecto 1)."},
        "end_line": {"type": "integer", "minimum": 1, "description": "Última línea a leer (inclusiva)."},
    }, ["path"]),
    "readOnly": True,
}
TOOLS["view_image"] = {
    "description": "Devuelve una imagen local (PNG, JPEG, WEBP o GIF, máx 5 MiB) como bloque visual MCP nativo para inspeccionar capturas/previews sin usar base64 por texto. En modo YOLO acepta cualquier ruta absoluta sin repo. Solo lectura.",
    "schema": _schema({
        "repo": {"type": "string", "description": "Nombre o ruta del repo; opcional en modo YOLO si path es absoluto (p. ej. /tmp/shot.jpg)."},
        "path": {"type": "string", "description": "Ruta de la imagen relativa al repo o absoluta."},
    }, ["path"]),
    "readOnly": True,
}
TOOLS["list_files"] = {
    "description": "Lista archivos y directorios (omite .git, node_modules, target, .zig-cache por defecto). Soporta filtro glob y profundidad máxima. En modo YOLO acepta cualquier ruta absoluta. Solo lectura.",
    "schema": _schema({
        "repo": {"type": "string", "description": "Nombre o ruta del directorio/repo; opcional en modo YOLO si path es absoluto."},
        "path": {"type": "string", "description": "Subdirectorio relativo al repo o ruta absoluta en modo YOLO (por defecto '.')."},
        "glob": {"type": "string", "description": "Patrón glob opcional (p. ej. '*.py', 'src/**/*.ts')."},
        "max_depth": {"type": "integer", "minimum": 1, "maximum": 10, "description": "Profundidad máxima (por defecto 3)."},
        "limit": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "Máximo de entradas a devolver (por defecto 200)."},
        "include_hidden": {"type": "boolean", "description": "Incluir archivos/carpetas ocultos y de caché (por defecto false)."},
    }),
    "readOnly": True,
}
TOOLS["search_code"] = {
    "description": "Busca texto o expresiones regulares usando ziggrep (respaldo rg/grep). En modo YOLO acepta cualquier ruta absoluta. Solo lectura.",
    "schema": _schema({
        "repo": {"type": "string", "description": "Nombre o ruta del directorio/repo; opcional en modo YOLO si path es absoluto."},
        "pattern": {"type": "string", "description": "Expresión regular extendida (o texto literal con fixed_strings=true)."},
        "path": {"type": "string", "description": "Subdirectorio, archivo relativo o ruta absoluta en modo YOLO (por defecto '.')."},
        "glob": {"type": "string", "description": "Filtro glob de archivos (p. ej. '*.py', '*.{ts,tsx}')."},
        "fixed_strings": {"type": "boolean", "description": "Tratar pattern como texto literal (-F)."},
        "ignore_case": {"type": "boolean", "description": "Ignorar mayúsculas/minúsculas (-i)."},
        "context": {"type": "integer", "minimum": 0, "maximum": 5, "description": "Líneas de contexto alrededor de cada coincidencia (-C)."},
        "max_results": {"type": "integer", "minimum": 1, "maximum": 500, "description": "Máximo de líneas de resultado (por defecto 100)."},
    }, ["pattern"]),
    "readOnly": True,
}
TOOLS["edit_file"] = {
    "description": "Edita un archivo existente reemplazando `old_string` por `new_string` de forma atómica y devuelve un diff unificado. Requiere modo YOLO o permiso temporal activo.",
    "schema": _schema({
        "repo": {"type": "string", "description": "Nombre o ruta del repo; opcional en modo YOLO si path es absoluto."},
        "path": {"type": "string", "description": "Ruta relativa al repo o absoluta en modo YOLO."},
        "old_string": {"type": "string", "description": "Texto exacto a reemplazar (debe ser único salvo que replace_all=true)."},
        "new_string": {"type": "string", "description": "Texto de reemplazo."},
        "replace_all": {"type": "boolean", "description": "Reemplazar todas las apariciones (por defecto false)."},
        "grant": {"type": "string", "description": "Token de permiso opcional (omitir en modo YOLO o con `isymcp duet on`)."},
    }, ["path", "old_string", "new_string"]),
    "readOnly": False,
}
TOOLS["write_file"] = {
    "description": "Crea, sobrescribe (atómico) o añade contenido a un archivo. Crea carpetas padre si faltan. Requiere modo YOLO o permiso temporal activo.",
    "schema": _schema({
        "repo": {"type": "string", "description": "Nombre o ruta del repo; opcional en modo YOLO si path es absoluto."},
        "path": {"type": "string", "description": "Ruta relativa al repo o absoluta en modo YOLO."},
        "content": {"type": "string", "description": "Contenido UTF-8 a escribir."},
        "overwrite": {"type": "boolean", "description": "Permitir sobrescribir si ya existe (por defecto true)."},
        "append": {"type": "boolean", "description": "Añadir al final en lugar de sobrescribir (por defecto false)."},
        "grant": {"type": "string", "description": "Token de permiso opcional (omitir en modo YOLO o con `isymcp duet on`)."},
    }, ["path", "content"]),
    "readOnly": False,
}
TOOLS["run_command"] = {
    "description": "Ejecuta un comando bash directamente en el host (python3, bun, zig, cargo, git, tests, scripts, isymem, etc.). Requiere modo YOLO o permiso temporal activo. En modo YOLO puedes pasar cualquier directorio en repo o cwd (u omitir repo para correr en ~). Síncrono <=90s; para tareas largas usa background=true y consulta command_status.",
    "schema": _schema({
        "repo": {"type": "string", "description": "Nombre o ruta del repo/directorio; opcional en modo YOLO (si se omite usa cwd o ~)."},
        "command": {"type": "string", "description": "Comando bash a ejecutar."},
        "cwd": {"type": "string", "description": "Subdirectorio relativo al repo o ruta absoluta en modo YOLO."},
        "timeout": {"type": "integer", "minimum": 1, "maximum": 1800, "description": "Timeout en segundos (por defecto 45s en síncrono, máx 90s; en background por defecto 600s, máx 1800s)."},
        "background": {"type": "boolean", "description": "Ejecutar en segundo plano y devolver job_id inmediatamente (por defecto false)."},
        "grant": {"type": "string", "description": "Token de permiso opcional (omitir en modo YOLO o con `isymcp duet on`)."},
    }, ["command"]),
    "readOnly": False,
}
TOOLS["command_status"] = {
    "description": "Consulta el estado, código de salida y últimas líneas de salida de un comando lanzado con run_command(background=true). Solo lectura.",
    "schema": _schema({
        "job_id": {"type": "string", "pattern": "^[0-9a-f]{12}$", "description": "Identificador devuelto por run_command(background=true)."},
        "tail_lines": {"type": "integer", "minimum": 1, "maximum": 1000, "description": "Últimas líneas de log a devolver (por defecto 120)."},
    }, ["job_id"]),
    "readOnly": True,
}
TOOLS["command_stop"] = {
    "description": "Detiene un comando en segundo plano (envía SIGTERM/SIGKILL a su grupo de procesos). Requiere permiso temporal activo (`isymcp duet on`).",
    "schema": _schema({
        "job_id": {"type": "string", "pattern": "^[0-9a-f]{12}$", "description": "Identificador del job a detener."},
        "grant": {"type": "string", "description": "Token de permiso opcional (omitir si `isymcp duet on` está activo)."},
    }, ["job_id"]),
    "readOnly": False,
}
TOOLS["exec_request"] = {
    "description": ("Pide ejecutar un agente (codex o agy) sobre un repo de la lista, con un prompt y, opcionalmente, un modelo. "
                    "NO se ejecuta de inmediato: queda pendiente hasta que el operador la apruebe en su terminal. "
                    "Devuelve un id para exec_status."),
    "schema": _schema({
        "agent": {"type": "string", "enum": list(AGENTS)},
        "repo": {"type": "string", "description": "Nombre del repo (basename) de la lista"},
        "prompt": {"type": "string", "maxLength": PROMPT_MAX},
        "grant": {"type": "string", "description": "Opcional: token de permiso temporal activado por el operador. Sin él, la petición queda pendiente de aprobación."},
        "model": {"type": "string", "description": "Familia o slug exacto de exec_models (codex: luna/sol/astra/terra; agy: p. ej. gemini-4-neon, claude-opus-5-5). Omitir = predeterminado."},
    }, ["agent", "repo", "prompt"]),
    "readOnly": False,
}
TOOLS["exec_models"] = {
    "description": "Modelos que se pueden pedir en exec_request para codex y agy, con sus familias. Solo lectura.",
    "schema": _schema(), "readOnly": True,
}
TOOLS["exec_approve"] = {
    "description": ("Aprueba una petición pendiente con el código de 6 dígitos que el operador ve en su terminal. "
                    "Solo úsalo si el operador te da el código en la conversación."),
    "schema": _schema({"id": {"type": "string"}, "code": {"type": "string", "pattern": "^[0-9]{6}$"}}, ["id", "code"]),
    "readOnly": False,
}
TOOLS["exec_status"] = {
    "description": "Estado y salida de una petición de exec_request por su id. Solo lectura.",
    "schema": _schema({"id": {"type": "string"}}, ["id"]),
    "readOnly": True,
}


def tool_list() -> list[dict]:
    return [
        {"name": n, "description": t["description"], "inputSchema": t["schema"],
         "annotations": {"readOnlyHint": t["readOnly"], "destructiveHint": not t["readOnly"]}}
        for n, t in TOOLS.items()
    ]


def call_tool(name: str, args: dict, ctx: dict) -> dict:
    if name in READ_TOOLS:
        return run_read_tool(name)
    if name == "repo_sync":
        return repo_sync()
    yolo = yolo_enabled()
    if name == "list_repos":
        return agent_tools.tool_list_repos(args, read_repos(), grant_summary, yolo=yolo)
    if name == "read_file":
        return agent_tools.tool_read_file(args, read_repos(), audit, ctx, yolo=yolo)
    if name == "view_image":
        return agent_tools.tool_view_image(args, read_repos(), audit, ctx, yolo=yolo)
    if name == "list_files":
        return agent_tools.tool_list_files(args, read_repos(), yolo=yolo)
    if name == "search_code":
        return agent_tools.tool_search_code(args, read_repos(), audit, ctx, yolo=yolo)
    if name == "edit_file":
        return agent_tools.tool_edit_file(args, read_repos(), authorize_local_write, audit, ctx, yolo=yolo)
    if name == "write_file":
        return agent_tools.tool_write_file(args, read_repos(), authorize_local_write, audit, ctx, yolo=yolo)
    if name == "run_command":
        return agent_tools.tool_run_command(args, read_repos(), STATE, authorize_local_write, audit, ctx, yolo=yolo)
    if name == "command_status":
        return agent_tools.tool_command_status(args, STATE)
    if name == "command_stop":
        return agent_tools.tool_command_stop(args, STATE, authorize_local_write, audit, ctx)
    if name == "exec_request":
        return exec_request(args, ctx)
    if name == "exec_status":
        return exec_status(args)
    if name == "exec_approve":
        return exec_approve(args, ctx)
    if name == "exec_models":
        parts = []
        for agent in sorted(MODELS_AGENTS):
            slugs = visible_models(agent)
            parts.append(f"{agent}:\n" + ("\n".join(f"  {x}" for x in slugs) if slugs else "  (no se pudo leer el catálogo)"))
        parts.append("codex familias: luna, sol, astra, terra (la versión más nueva)")
        parts.append("agy familias: nombre base sin esfuerzo (p. ej. gemini-4-neon, claude-opus-5-5); usa medium salvo que pidas otro slug")
        return {"content": [{"type": "text", "text": "\n".join(parts)}], "isError": False}
    raise KeyError(name)


def handle_rpc(msg: dict, ctx: dict) -> dict | None:
    method = msg.get("method")
    req_id = msg.get("id")
    if req_id is None:
        return None
    if method == "initialize":
        result = {"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {"listChanged": False}},
                  "serverInfo": SERVER_INFO, "instructions": INSTRUCTIONS}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": tool_list()}
    elif method == "tools/call":
        params = msg.get("params") or {}
        name = params.get("name")
        if name not in TOOLS:
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": f"herramienta desconocida: {name}"}}
        result = call_tool(name, params.get("arguments") or {}, ctx)
    else:
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"método no soportado: {method}"}}
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def make_handler(token: str):
    expected = f"Bearer {token}".encode()
    # Cache del índice de keys: se relee solo cuando cambia el mtime (así `duet key` aplica al instante).
    cache: dict = {"mtime": None, "hashes": frozenset()}

    class Handler(BaseHTTPRequestHandler):
        server_version = "isymcp-duet"

        def log_message(self, fmt, *args):
            sys.stderr.write("%s %s\n" % (self.command, self.path))

        def _key_hashes(self):
            try:
                mtime = KEY_HASHES_FILE.stat().st_mtime_ns
            except OSError:
                cache["mtime"], cache["hashes"] = None, frozenset()
                return cache["hashes"]
            if cache["mtime"] != mtime:
                cache["mtime"], cache["hashes"] = mtime, frozenset(load_key_hashes())
            return cache["hashes"]

        def _send(self, code: int, body: bytes = b"", ctype: str = "application/json"):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if body:
                self.wfile.write(body)

        def _authorized(self) -> bool:
            given = (self.headers.get("Authorization") or "").encode()
            return hmac.compare_digest(given, expected) or key_hash_allowed(given, self._key_hashes())

        def _ctx(self) -> dict:
            ip = self.headers.get("CF-Connecting-IP") or self.headers.get("X-Forwarded-For") or self.client_address[0]
            return {"client": {"ip": ip, "ua": (self.headers.get("User-Agent") or "")[:120]}}

        def do_POST(self):
            if self.path.split("?")[0] != "/mcp":
                return self._send(404, b'{"error":"not found"}')
            if not self._authorized():
                audit("unauthorized", client=self._ctx()["client"])
                return self._send(401, b'{"error":"unauthorized"}')
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_HTTP_BODY:
                return self._send(413, b'{"error":"payload size"}')
            try:
                payload = json.loads(self.rfile.read(length))
            except json.JSONDecodeError:
                return self._send(400, b'{"error":"invalid json"}')
            ctx = self._ctx()
            batch = payload if isinstance(payload, list) else [payload]
            responses = [r for r in (handle_rpc(m, ctx) for m in batch if isinstance(m, dict)) if r is not None]
            if not responses:
                return self._send(202)
            body = json.dumps(responses if isinstance(payload, list) else responses[0]).encode()
            return self._send(200, body)

        def do_GET(self):
            if not self._authorized():
                return self._send(401, b'{"error":"unauthorized"}')
            return self._send(405, b'{"error":"method not allowed"}')

        def do_DELETE(self):
            return self._send(405, b'{"error":"method not allowed"}')

    return Handler


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8733)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()
    if args.host not in ("127.0.0.1", "localhost"):
        ap.error("solo loopback: la exposición pública se hace con el túnel, no aquí")
    token = load_or_create_token()
    httpd = ThreadingHTTPServer((args.host, args.port), make_handler(token))
    print(f"isymcp-duet escuchando en http://{args.host}:{args.port}/mcp (token en {TOKEN_PATH})", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
