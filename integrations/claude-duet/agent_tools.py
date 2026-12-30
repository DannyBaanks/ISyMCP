"""Herramientas de agente local para claude-duet (solo stdlib).

Expone a Claude Duet las operaciones de un agente de código local dentro de los
repositorios autorizados en ~/.config/isymcp-duet/repos.txt:
- Lectura (con Bearer token, sin consumir grant):
    list_repos, read_file, list_files, search_code, command_status
- Mutación y ejecución (requieren permiso temporal activo vía `isymcp duet on`
  o `approve.py grant`, y respetan el interruptor EXEC_DISABLED):
    edit_file, write_file, run_command, command_stop

Toda ruta se resuelve con `Path.resolve()` y debe permanecer dentro del repo
autorizado (sin escapes por `..` ni symlinks). Toda ejecución usa entorno limpio
(sin tokens/API keys) y queda auditada en audit.jsonl.
"""
from __future__ import annotations

import base64
import difflib
import fnmatch
import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Callable

import exec_hook

MAX_OUTPUT = 64 * 1024
MAX_READ_LINES = 1000
DEFAULT_READ_LINES = 400
MAX_WRITE_BYTES = 1536 * 1024  # 1.5 MiB
MAX_IMAGE_BYTES = 5 * 1024 * 1024  # 5 MiB
MAX_COMMAND_CHARS = 16_000
SYNC_TIMEOUT_DEFAULT = 45
SYNC_TIMEOUT_MAX = 90          # por debajo del timeout ~100s de Cloudflare (524)
BG_TIMEOUT_DEFAULT = 600
BG_TIMEOUT_MAX = 1800
SEARCH_TIMEOUT_S = 25

DEFAULT_SKIP_DIRS = frozenset({
    ".git",
    "node_modules",
    ".zig-cache",
    "zig-out",
    "target",
    "__pycache__",
    ".venv",
    "venv",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".next",
    ".nuxt",
})

# Misma filosofía que src/permissions.ts (SAFE_PASS_ENV / SECRET_ENV), más toolchains locales.
SAFE_PASS_ENV = (
    "HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE",
    "TERM", "COLORTERM", "TZ", "TMPDIR",
    "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
    "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP",
    "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY", "SSH_AUTH_SOCK",
    "EDITOR", "VISUAL", "TMUX", "TMUX_PANE",
    "CODEX_WEB_HTTP_HOME", "CODEX_WEB_HTTP_MONITOR_DB", "ISYMCP_MONITOR_URL",
    "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOMODCACHE", "BUN_INSTALL", "NVM_DIR",
    "VIRTUAL_ENV", "PYENV_ROOT", "ZIG_GLOBAL_CACHE_DIR", "UV_CACHE_DIR", "NPM_CONFIG_CACHE",
    "CC", "CXX", "CFLAGS", "LDFLAGS", "PKG_CONFIG_PATH", "DOCKER_HOST",
)
SECRET_ENV_RE = re.compile(
    r"^CODEX_WEB_HTTP_(?!HOME$|MONITOR_DB$)|TOKEN|SECRET|PASSWORD|API_KEY|^OPENAI_|^ANTHROPIC_|COOKIE",
    re.I,
)
JOB_ID_RE = re.compile(r"^[0-9a-f]{12}$")

_jobs_lock = threading.Lock()
_live_jobs: dict[str, subprocess.Popen] = {}


def _ok(text: str) -> dict:
    return {"content": [{"type": "text", "text": text}], "isError": False}


def _err(text: str) -> dict:
    return {"content": [{"type": "text", "text": text}], "isError": True}


def clip_output(text: str, limit: int = MAX_OUTPUT) -> str:
    """Si excede `limit`, conserva 25 % inicial + 75 % final para no perder cabecera ni resumen."""
    if len(text) <= limit:
        return text
    head_len = max(limit // 4, 1024)
    tail_len = max(limit - head_len - 128, 1024)
    omitted = len(text) - head_len - tail_len
    return f"{text[:head_len]}\n... [truncado: {omitted} caracteres omitidos] ...\n{text[-tail_len:]}"


def scrubbed_env(base: dict[str, str] | None = None) -> dict[str, str]:
    src = os.environ if base is None else base
    env: dict[str, str] = {}
    for k in SAFE_PASS_ENV:
        v = src.get(k)
        if v is not None and not SECRET_ENV_RE.search(k):
            env[k] = v
    home = Path(env.get("HOME") or Path.home())
    env.setdefault("HOME", str(home))
    env.setdefault("LANG", "C.UTF-8")
    existing = [p for p in env.get("PATH", "").split(os.pathsep) if p]
    for extra in (
        str(home / ".local" / "bin"),
        str(home / ".bun" / "bin"),
        str(home / ".cargo" / "bin"),
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
    ):
        if extra not in existing and Path(extra).is_dir():
            existing.append(extra)
    env["PATH"] = os.pathsep.join(existing)
    return env


def _search_yolo_dir_by_name(name: str) -> Path | None:
    """En modo YOLO, busca una carpeta por nombre bajo ~/Development (hasta profundidad 2)."""
    home = Path.home()
    roots = [home / "Development" / "ISyCo Git", home / "Development"]
    low = name.lower()
    ci_hit: Path | None = None
    for base in roots:
        if not base.is_dir():
            continue
        direct = base / name
        if direct.is_dir():
            return direct
        try:
            children = sorted(base.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            continue
        for child in children:
            if not child.is_dir() or child.name.startswith("."):
                continue
            if child.name == name:
                return child
            if ci_hit is None and child.name.lower() == low:
                ci_hit = child
            nested = child / name
            if nested.is_dir():
                return nested
            try:
                for grand in child.iterdir():
                    if grand.is_dir() and grand.name.lower() == low and ci_hit is None:
                        ci_hit = grand
            except OSError:
                pass
    return ci_hit


def resolve_repo(name_or_path: str, repos: list[Path], *, yolo: bool = False) -> Path | None:
    raw = str(name_or_path or "").strip()
    if "\x00" in raw:
        return None
    if not raw:
        return Path.home() if yolo else None
    # 1. Coincidencia exacta por ruta completa en repos.txt
    for r in repos:
        if str(r) == raw:
            return r if r.is_dir() else None
    # 2. Coincidencia por nombre base (basename) en repos.txt
    for r in repos:
        if r.name == raw:
            return r if r.is_dir() else None
    if not yolo:
        return None
    # 3. Modo YOLO: acepta cualquier directorio existente (absoluto o ~/...)
    expanded = Path(os.path.expanduser(raw))
    if expanded.is_absolute() and expanded.is_dir():
        return expanded
    # 4. Modo YOLO: búsqueda por nombre corto bajo ~/Development
    if "/" not in raw and "\\" not in raw:
        return _search_yolo_dir_by_name(raw)
    return None


def _is_within_git_dir(path: Path) -> bool:
    return ".git" in path.parts


def resolve_in_repo(
    repo: Path | None,
    rel_path: str,
    *,
    block_git_dir: bool = False,
    yolo: bool = False,
) -> tuple[Path | None, str | None]:
    """Resuelve una ruta. Fuera de YOLO exige confinamiento estricto dentro de `repo`."""
    raw = str(rel_path or "").strip()
    if "\x00" in raw:
        return None, "ruta con bytes nulos"

    if yolo:
        if raw and (raw.startswith("/") or raw == "~" or raw.startswith("~/")):
            try:
                target = Path(os.path.expanduser(raw)).resolve(strict=False)
            except OSError as exc:
                return None, f"ruta inválida: {exc}"
        else:
            base = repo if repo is not None else Path.home()
            try:
                base_real = base.resolve(strict=True)
            except OSError:
                return None, f"directorio base inaccesible: {base}"
            if not raw or raw == ".":
                target = base_real
            else:
                try:
                    target = (base_real / raw).resolve(strict=False)
                except OSError as exc:
                    return None, f"ruta inválida: {exc}"
        if block_git_dir and _is_within_git_dir(target):
            return None, "escritura directa dentro de .git no permitida (usa git vía run_command)"
        return target, None

    if repo is None:
        return None, "repo fuera de repos.txt (usa list_repos para ver los disponibles)"
    try:
        repo_real = repo.resolve(strict=True)
    except OSError:
        return None, f"repo inaccesible: {repo.name}"
    if not raw or raw == ".":
        target = repo_real
    else:
        p = Path(raw)
        candidate = p if p.is_absolute() else (repo_real / p)
        try:
            target = candidate.resolve(strict=False)
        except OSError as exc:
            return None, f"ruta inválida: {exc}"
    if not target.is_relative_to(repo_real):
        return None, f"ruta fuera del repo autorizado ({repo.name})"
    if block_git_dir:
        rel_parts = target.relative_to(repo_real).parts
        if rel_parts and rel_parts[0] == ".git":
            return None, "escritura directa dentro de .git no permitida (usa git vía run_command)"
    return target, None


def _display_path(target: Path, repo: Path | None) -> tuple[str, str]:
    if repo is not None:
        try:
            repo_real = repo.resolve(strict=True)
            if target.is_relative_to(repo_real):
                rel = target.relative_to(repo_real).as_posix() or "."
                return repo.name, rel
        except OSError:
            pass
    return "local", str(target)


def _detect_image_mime(data: bytes, path: Path) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    ext = path.suffix.lower()
    return {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".gif": "image/gif", ".webp": "image/webp"}.get(ext)


def _is_binary_bytes(sample: bytes) -> bool:
    return b"\x00" in sample


def _kill_process_group(proc: subprocess.Popen, grace_s: float = 1.5) -> None:
    try:
        pgid = os.getpgid(proc.pid)
    except ProcessLookupError:
        return
    except OSError:
        pgid = proc.pid
    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except OSError:
        try:
            proc.terminate()
        except OSError:
            return
    deadline = time.time() + grace_s
    while time.time() < deadline:
        if proc.poll() is not None:
            return
        time.sleep(0.05)
    try:
        os.killpg(pgid, signal.SIGKILL)
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass


# --- Herramientas de lectura -------------------------------------------------
def tool_list_repos(args: dict, repos: list[Path], grant_summary: Callable[[], str], *, yolo: bool = False) -> dict:
    flt = str(args.get("filter") or "").strip().lower()
    matched = [r for r in repos if not flt or flt in r.name.lower() or flt in str(r).lower()]
    lines = [f"estado_permiso: {grant_summary()}", f"freno_comandos: {exec_hook.status()}"]
    if yolo:
        lines.append("nota_yolo: puedes pasar CUALQUIER ruta absoluta en repo/path/cwd (o cualquier nombre bajo ~/Development) sin agregarlo a repos.txt.")
    lines.append(f"repos ({len(matched)}/{len(repos)}):")
    for r in matched:
        mark = "" if r.is_dir() else " [no encontrado en disco]"
        lines.append(f"  {r.name} -> {r}{mark}")
    return _ok(clip_output("\n".join(lines)))


def tool_read_file(args: dict, repos: list[Path], audit_fn: Callable, ctx: dict, *, yolo: bool = False) -> dict:
    raw_repo = str(args.get("repo") or "").strip()
    rel = str(args.get("path") or "").strip()
    if not rel:
        return _err("falta el parámetro path")
    repo = resolve_repo(raw_repo, repos, yolo=yolo) if (raw_repo or not yolo) else None
    if raw_repo and repo is None:
        return _err("repo fuera de repos.txt (usa list_repos para ver los disponibles)")
    if not yolo and repo is None:
        return _err("repo fuera de repos.txt (usa list_repos para ver los disponibles)")
    target, err = resolve_in_repo(repo, rel, yolo=yolo)
    if err or target is None:
        return _err(err or "ruta inválida")
    if not target.exists():
        return _err(f"no existe: {rel}")
    if target.is_dir():
        return _err(f"es un directorio (usa list_files): {rel}")
    try:
        size = target.stat().st_size
        with open(target, "rb") as fh:
            head = fh.read(8192)
        if _is_binary_bytes(head):
            return _err(f"archivo binario ({size} bytes): {rel} (si es imagen usa view_image)")
        text = target.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        return _err(f"no se pudo leer {rel}: {exc}")

    all_lines = text.splitlines()
    total = len(all_lines)
    start = int(args.get("start_line") or 1)
    if start < 1:
        start = 1
    raw_end = args.get("end_line")
    if raw_end is None:
        end = min(total, start + DEFAULT_READ_LINES - 1)
    else:
        end = min(total, max(start, int(raw_end)))
        if end - start + 1 > MAX_READ_LINES:
            end = start + MAX_READ_LINES - 1

    repo_label, rel_display = _display_path(target, repo)
    audit_fn("read_file", repo=repo_label, path=rel_display, lines=f"{start}-{end}", client=ctx.get("client"))

    if total == 0:
        return _ok(f"# {repo_label}/{rel_display} (archivo vacío, 0 líneas)")
    if start > total:
        return _ok(f"# {repo_label}/{rel_display} (total {total} líneas; start_line={start} está más allá del final)")

    chunk = [f"{idx}: {all_lines[idx - 1]}" for idx in range(start, end + 1)]
    header = f"# {repo_label}/{rel_display} (líneas {start}-{end} de {total}, {size} bytes)"
    footer = f"\n# ... quedan {total - end} líneas (continúa con start_line={end + 1})" if end < total else ""
    return _ok(clip_output(header + "\n" + "\n".join(chunk) + footer))


def tool_view_image(args: dict, repos: list[Path], audit_fn: Callable, ctx: dict, *, yolo: bool = False) -> dict:
    raw_repo = str(args.get("repo") or "").strip()
    rel = str(args.get("path") or "").strip()
    if not rel:
        return _err("falta el parámetro path")
    repo = resolve_repo(raw_repo, repos, yolo=yolo) if (raw_repo or not yolo) else None
    if raw_repo and repo is None:
        return _err("repo fuera de repos.txt (usa list_repos para ver los disponibles)")
    if not yolo and repo is None:
        return _err("repo fuera de repos.txt (usa list_repos para ver los disponibles)")
    target, err = resolve_in_repo(repo, rel, yolo=yolo)
    if err or target is None:
        return _err(err or "ruta inválida")
    if not target.exists() or target.is_dir():
        return _err(f"imagen no encontrada: {rel}")
    try:
        size = target.stat().st_size
        if size <= 0:
            return _err(f"archivo vacío: {rel}")
        if size > MAX_IMAGE_BYTES:
            return _err(f"imagen demasiado grande ({size} bytes; máx {MAX_IMAGE_BYTES}); redimensiónala primero")
        data = target.read_bytes()
    except OSError as exc:
        return _err(f"no se pudo leer {rel}: {exc}")

    mime = _detect_image_mime(data, target)
    if not mime:
        return _err(f"formato de imagen no soportado (usa PNG, JPEG, WEBP o GIF): {rel}")
    repo_label, rel_display = _display_path(target, repo)
    audit_fn("view_image", repo=repo_label, path=rel_display, bytes=len(data), mime=mime, client=ctx.get("client"))
    return {
        "content": [
            {"type": "text", "text": f"# imagen {repo_label}/{rel_display} ({mime}, {len(data)} bytes)"},
            {"type": "image", "data": base64.b64encode(data).decode("ascii"), "mimeType": mime},
        ],
        "isError": False,
    }


def _glob_matches(rel_posix: str, name: str, pattern: str) -> bool:
    if fnmatch.fnmatch(name, pattern) or fnmatch.fnmatch(rel_posix, pattern):
        return True
    if pattern.startswith("**/") and fnmatch.fnmatch(rel_posix, pattern[3:]):
        return True
    return False


def tool_list_files(args: dict, repos: list[Path], *, yolo: bool = False) -> dict:
    raw_repo = str(args.get("repo") or "").strip()
    rel = str(args.get("path") or ".").strip() or "."
    repo = resolve_repo(raw_repo, repos, yolo=yolo) if (raw_repo or not yolo) else None
    if raw_repo and repo is None:
        return _err("repo fuera de repos.txt (usa list_repos para ver los disponibles)")
    if not yolo and repo is None:
        return _err("repo fuera de repos.txt (usa list_repos para ver los disponibles)")
    target, err = resolve_in_repo(repo, rel, yolo=yolo)
    if err or target is None:
        return _err(err or "ruta inválida")
    if not target.exists():
        return _err(f"no existe: {rel}")
    if not target.is_dir():
        return _err(f"no es un directorio: {rel}")

    glob_pat = str(args.get("glob") or "").strip()
    max_depth = min(max(int(args.get("max_depth") or 3), 1), 10)
    limit = min(max(int(args.get("limit") or 200), 1), 1000)
    include_hidden = bool(args.get("include_hidden", False))

    base_real = repo.resolve(strict=True) if (repo is not None and target.is_relative_to(repo.resolve(strict=True))) else target
    results: list[str] = []
    truncated = False

    def walk(cur: Path, depth: int) -> None:
        nonlocal truncated
        if truncated or depth > max_depth:
            return
        try:
            entries = sorted(cur.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
        except OSError:
            return
        for entry in entries:
            name = entry.name
            if not include_hidden and name.startswith("."):
                continue
            if entry.is_dir() and not entry.is_symlink():
                if not include_hidden and name in DEFAULT_SKIP_DIRS:
                    continue
                rel_posix = entry.relative_to(base_real).as_posix()
                if not glob_pat:
                    results.append(rel_posix + "/")
                    if len(results) >= limit:
                        truncated = True
                        return
                walk(entry, depth + 1)
                if truncated:
                    return
            else:
                rel_posix = entry.relative_to(base_real).as_posix()
                if glob_pat and not _glob_matches(rel_posix, name, glob_pat):
                    continue
                results.append(rel_posix)
                if len(results) >= limit:
                    truncated = True
                    return

    walk(target, 1)
    repo_label, rel_display = _display_path(target, repo)
    header = f"# {repo_label}/{rel_display} ({len(results)} entradas"
    if truncated:
        header += f", truncado a limit={limit}"
    header += ")"
    return _ok(clip_output(header + ("\n" + "\n".join(results) if results else "\n(vacío)")))


def _build_search_argv(
    pattern: str,
    target_rel: str,
    *,
    glob_pat: str,
    fixed: bool,
    ignore_case: bool,
    context: int,
) -> tuple[list[str] | None, str]:
    ziggrep = shutil.which("ziggrep")
    if ziggrep:
        argv = [ziggrep, "-n", "-H"]
        if fixed:
            argv.append("-F")
        if ignore_case:
            argv.append("-i")
        if context > 0:
            argv.extend(["-C", str(context)])
        if glob_pat:
            argv.append(f"--include={glob_pat}")
        argv.extend(["--", pattern, target_rel])
        return argv, "ziggrep"

    rg = shutil.which("rg")
    if rg:
        argv = [rg, "-n", "-H", "--no-heading", "--color=never"]
        if fixed:
            argv.append("-F")
        if ignore_case:
            argv.append("-i")
        if context > 0:
            argv.extend(["-C", str(context)])
        if glob_pat:
            argv.extend(["-g", glob_pat])
        argv.extend(["--", pattern, target_rel])
        return argv, "rg"

    grep = shutil.which("grep")
    if grep:
        argv = [grep, "-rn", "-H", "-I", "--color=never", "-F" if fixed else "-E"]
        for d in (".git", "node_modules", ".zig-cache", "target", "__pycache__", ".venv"):
            argv.append(f"--exclude-dir={d}")
        if ignore_case:
            argv.append("-i")
        if context > 0:
            argv.extend(["-C", str(context)])
        if glob_pat:
            argv.append(f"--include={glob_pat}")
        argv.extend(["--", pattern, target_rel])
        return argv, "grep"

    return None, "none"


def tool_search_code(args: dict, repos: list[Path], audit_fn: Callable, ctx: dict, *, yolo: bool = False) -> dict:
    raw_repo = str(args.get("repo") or "").strip()
    pattern = str(args.get("pattern") or "")
    if not pattern or "\x00" in pattern or len(pattern) > 2000:
        return _err("pattern vacío, demasiado largo o inválido")
    rel = str(args.get("path") or ".").strip() or "."
    repo = resolve_repo(raw_repo, repos, yolo=yolo) if (raw_repo or not yolo) else None
    if raw_repo and repo is None:
        return _err("repo fuera de repos.txt (usa list_repos para ver los disponibles)")
    if not yolo and repo is None:
        return _err("repo fuera de repos.txt (usa list_repos para ver los disponibles)")
    target, err = resolve_in_repo(repo, rel, yolo=yolo)
    if err or target is None:
        return _err(err or "ruta inválida")
    if not target.exists():
        return _err(f"no existe: {rel}")

    glob_pat = str(args.get("glob") or "").strip()
    fixed = bool(args.get("fixed_strings", False))
    ignore_case = bool(args.get("ignore_case", False))
    context = min(max(int(args.get("context") or 0), 0), 5)
    max_results = min(max(int(args.get("max_results") or 100), 1), 500)

    if repo is not None:
        repo_real = repo.resolve(strict=True)
        if target.is_relative_to(repo_real):
            run_cwd = repo_real
            target_arg = target.relative_to(repo_real).as_posix() or "."
        else:
            run_cwd = target if target.is_dir() else target.parent
            target_arg = "." if target.is_dir() else target.name
    else:
        run_cwd = target if target.is_dir() else target.parent
        target_arg = "." if target.is_dir() else target.name

    argv, backend = _build_search_argv(
        pattern, target_arg, glob_pat=glob_pat, fixed=fixed, ignore_case=ignore_case, context=context
    )
    if argv is None:
        return _err("no se encontró ziggrep, rg ni grep en PATH")

    repo_label, rel_display = _display_path(target, repo)
    audit_fn("search_code", repo=repo_label, path=rel_display, backend=backend, client=ctx.get("client"))
    try:
        proc = subprocess.run(
            argv, cwd=str(run_cwd), env=scrubbed_env(),
            capture_output=True, timeout=SEARCH_TIMEOUT_S, check=False,
        )
    except subprocess.TimeoutExpired:
        return _err(f"búsqueda expiró tras {SEARCH_TIMEOUT_S}s; acota con path o glob")

    if proc.returncode == 1 and not proc.stdout:
        return _ok(f"sin coincidencias para {pattern!r} en {repo_label}/{rel_display}")
    if proc.returncode not in (0, 1):
        err_msg = proc.stderr.decode("utf-8", "replace").strip() or f"exit_code={proc.returncode}"
        return _err(f"error de {backend}: {err_msg}")

    lines = proc.stdout.decode("utf-8", "replace").splitlines()
    total = len(lines)
    shown = lines[:max_results]
    header = f"# {backend} en {repo_label}/{rel_display} ({min(total, max_results)}/{total} líneas)"
    body = "\n".join(shown)
    if total > max_results:
        body += f"\n... ({total - max_results} líneas adicionales omitidas; sube max_results o acota con path/glob)"
    return _ok(clip_output(header + "\n" + body))


# --- Herramientas de escritura y ejecución (requieren grant) -----------------
def _atomic_write(target: Path, data: bytes) -> None:
    mode = None
    if target.exists():
        mode = target.stat().st_mode & 0o777
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        if mode is not None:
            os.chmod(tmp_name, mode)
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def tool_edit_file(
    args: dict,
    repos: list[Path],
    authorize_fn: Callable[[dict, dict, str], str | None],
    audit_fn: Callable,
    ctx: dict,
    *,
    yolo: bool = False,
) -> dict:
    denied = authorize_fn(args, ctx, "edit_file")
    if denied:
        return _err(denied)
    raw_repo = str(args.get("repo") or "").strip()
    repo = resolve_repo(raw_repo, repos, yolo=yolo) if (raw_repo or not yolo) else None
    if raw_repo and repo is None:
        return _err("repo fuera de repos.txt")
    if not yolo and repo is None:
        return _err("repo fuera de repos.txt")
    rel = str(args.get("path") or "").strip()
    if not rel:
        return _err("falta el parámetro path")
    old_str = args.get("old_string")
    new_str = args.get("new_string")
    if not isinstance(old_str, str) or not old_str:
        return _err("old_string debe ser una cadena no vacía")
    if not isinstance(new_str, str):
        return _err("new_string debe ser una cadena")
    if old_str == new_str:
        return _err("old_string y new_string son idénticos (sin cambios)")

    target, err = resolve_in_repo(repo, rel, block_git_dir=True, yolo=yolo)
    if err or target is None:
        return _err(err or "ruta inválida")
    if exec_hook.protects_file(target):
        audit_fn("rejected", tool="file_write", reason="archivo del freno", client=ctx.get("client"))
        return _err("rechazado: ese archivo es parte del freno de comandos; edítalo tú desde tu terminal")
    if not target.exists() or target.is_dir():
        return _err(f"archivo no encontrado: {rel}")

    try:
        raw = target.read_bytes()
    except OSError as exc:
        return _err(f"no se pudo leer {rel}: {exc}")
    if _is_binary_bytes(raw[:8192]):
        return _err(f"no se edita archivo binario: {rel}")

    original = raw.decode("utf-8", errors="strict")
    count = original.count(old_str)
    if count == 0:
        return _err(f"old_string no encontrado en {rel}")
    replace_all = bool(args.get("replace_all", False))
    if count > 1 and not replace_all:
        return _err(f"old_string aparece {count} veces en {rel}; añade más contexto o usa replace_all=true")

    updated = original.replace(old_str, new_str) if replace_all else original.replace(old_str, new_str, 1)
    updated_bytes = updated.encode("utf-8")
    if len(updated_bytes) > MAX_WRITE_BYTES:
        return _err(f"resultado supera el límite de {MAX_WRITE_BYTES} bytes")

    try:
        _atomic_write(target, updated_bytes)
    except OSError as exc:
        return _err(f"error escribiendo {rel}: {exc}")

    repo_label, rel_display = _display_path(target, repo)
    replaced = count if replace_all else 1
    audit_fn("edit_file", repo=repo_label, path=rel_display, replacements=replaced, client=ctx.get("client"))

    diff_lines = list(difflib.unified_diff(
        original.splitlines(keepends=True),
        updated.splitlines(keepends=True),
        fromfile=f"a/{rel_display}",
        tofile=f"b/{rel_display}",
        n=2,
    ))
    diff_text = "".join(diff_lines)
    return _ok(clip_output(f"editado {repo_label}/{rel_display} ({replaced} reemplazo(s))\n{diff_text}"))


def tool_write_file(
    args: dict,
    repos: list[Path],
    authorize_fn: Callable[[dict, dict, str], str | None],
    audit_fn: Callable,
    ctx: dict,
    *,
    yolo: bool = False,
) -> dict:
    denied = authorize_fn(args, ctx, "write_file")
    if denied:
        return _err(denied)
    raw_repo = str(args.get("repo") or "").strip()
    repo = resolve_repo(raw_repo, repos, yolo=yolo) if (raw_repo or not yolo) else None
    if raw_repo and repo is None:
        return _err("repo fuera de repos.txt")
    if not yolo and repo is None:
        return _err("repo fuera de repos.txt")
    rel = str(args.get("path") or "").strip()
    if not rel:
        return _err("falta el parámetro path")
    content = args.get("content")
    if not isinstance(content, str):
        return _err("content debe ser una cadena")
    data = content.encode("utf-8")
    if len(data) > MAX_WRITE_BYTES:
        return _err(f"content supera el límite de {MAX_WRITE_BYTES} bytes")

    overwrite = bool(args.get("overwrite", True))
    append = bool(args.get("append", False))
    if append and not overwrite:
        overwrite = True

    target, err = resolve_in_repo(repo, rel, block_git_dir=True, yolo=yolo)
    if err or target is None:
        return _err(err or "ruta inválida")
    if exec_hook.protects_file(target):
        audit_fn("rejected", tool="file_write", reason="archivo del freno", client=ctx.get("client"))
        return _err("rechazado: ese archivo es parte del freno de comandos; edítalo tú desde tu terminal")
    if target.exists() and target.is_dir():
        return _err(f"es un directorio: {rel}")
    if target.exists() and not overwrite and not append:
        return _err(f"el archivo ya existe y overwrite=false: {rel}")

    existed = target.exists()
    try:
        if append:
            target.parent.mkdir(parents=True, exist_ok=True)
            with open(target, "ab") as fh:
                fh.write(data)
        else:
            _atomic_write(target, data)
    except OSError as exc:
        return _err(f"error escribiendo {rel}: {exc}")

    repo_label, rel_display = _display_path(target, repo)
    action = "append" if append else ("overwrite" if existed else "create")
    audit_fn("write_file", repo=repo_label, path=rel_display, action=action, bytes=len(data), client=ctx.get("client"))
    line_count = len(content.splitlines())
    return _ok(f"{action} {repo_label}/{rel_display} ({len(data)} bytes, {line_count} líneas)")


# --- Ejecución local (síncrona y en segundo plano) ---------------------------
def _jobs_dir(state_dir: Path) -> Path:
    d = state_dir / "jobs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _save_job(path: Path, data: dict) -> None:
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    os.replace(tmp, path)


def _watch_bg_job(
    job_id: str,
    proc: subprocess.Popen,
    log_fh,
    meta_path: Path,
    timeout_s: int,
    audit_fn: Callable,
) -> None:
    timed_out = False
    try:
        try:
            proc.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill_process_group(proc)
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
    finally:
        try:
            log_fh.close()
        except OSError:
            pass
        with _jobs_lock:
            _live_jobs.pop(job_id, None)
            try:
                meta = json.loads(meta_path.read_text())
            except (OSError, ValueError):
                meta = {"id": job_id}
            if meta.get("status") == "killed":
                status = "killed"
            elif timed_out:
                status = "timeout"
            else:
                status = "done"
            meta.update(status=status, exit_code=proc.returncode, finished=time.time())
            _save_job(meta_path, meta)
        audit_fn("command_finished", job_id=job_id, status=status, exit_code=proc.returncode)


def tool_run_command(
    args: dict,
    repos: list[Path],
    state_dir: Path,
    authorize_fn: Callable[[dict, dict, str], str | None],
    audit_fn: Callable,
    ctx: dict,
    *,
    yolo: bool = False,
) -> dict:
    denied = authorize_fn(args, ctx, "run_command")
    if denied:
        return _err(denied)
    raw_repo = str(args.get("repo") or "").strip()
    repo = resolve_repo(raw_repo, repos, yolo=yolo)
    if repo is None:
        return _err("repo fuera de repos.txt (usa list_repos para ver los disponibles)")
    command = args.get("command")
    if not isinstance(command, str) or not command.strip() or len(command) > MAX_COMMAND_CHARS:
        return _err(f"command vacío o mayor de {MAX_COMMAND_CHARS} caracteres")
    if "\x00" in command:
        return _err("command con bytes nulos")

    sub_cwd = str(args.get("cwd") or ".").strip() or "."
    work_dir, err = resolve_in_repo(repo, sub_cwd, yolo=yolo)
    if err or work_dir is None:
        return _err(err or "cwd inválido")
    if not work_dir.is_dir():
        return _err(f"cwd no es un directorio existente: {sub_cwd}")

    blocked = exec_hook.check_command(command, str(work_dir))
    if blocked:
        audit_fn("rejected", tool="run_command", reason=blocked[:300], command=command[:300], client=ctx.get("client"))
        return _err(f"rechazado por el freno de comandos: {blocked}")

    background = bool(args.get("background", False))
    env = scrubbed_env()
    repo_label, rel_cwd = _display_path(work_dir, repo)

    if background:
        timeout_s = min(max(int(args.get("timeout") or BG_TIMEOUT_DEFAULT), 1), BG_TIMEOUT_MAX)
        job_id = uuid.uuid4().hex[:12]
        jdir = _jobs_dir(state_dir)
        meta_path = jdir / f"{job_id}.json"
        log_path = jdir / f"{job_id}.log"
        log_fh = open(log_path, "wb")
        try:
            proc = subprocess.Popen(
                ["bash", "-c", command],
                cwd=str(work_dir),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        except OSError as exc:
            log_fh.close()
            return _err(f"no se pudo lanzar bash: {exc}")

        meta = {
            "id": job_id,
            "pid": proc.pid,
            "status": "running",
            "repo": repo_label,
            "cwd": str(work_dir),
            "command": command[:2000],
            "timeout_s": timeout_s,
            "started": time.time(),
            "finished": None,
            "exit_code": None,
            "client": ctx.get("client"),
        }
        with _jobs_lock:
            _save_job(meta_path, meta)
            _live_jobs[job_id] = proc
        audit_fn(
            "run_command",
            job_id=job_id,
            background=True,
            repo=repo_label,
            cwd=rel_cwd,
            command=command[:300],
            client=ctx.get("client"),
        )
        threading.Thread(
            target=_watch_bg_job,
            args=(job_id, proc, log_fh, meta_path, timeout_s, audit_fn),
            daemon=True,
        ).start()
        return _ok(
            f"job_id={job_id} status=running pid={proc.pid} repo={repo_label} cwd={rel_cwd} timeout={timeout_s}s\n"
            f"Usa command_status(job_id={job_id!r}) para ver la salida o command_stop para detenerlo."
        )

    # Modo síncrono (acotado a <=90s para no disparar 524 de Cloudflare)
    timeout_s = min(max(int(args.get("timeout") or SYNC_TIMEOUT_DEFAULT), 1), SYNC_TIMEOUT_MAX)
    started = time.time()
    try:
        proc = subprocess.Popen(
            ["bash", "-c", command],
            cwd=str(work_dir),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
    except OSError as exc:
        return _err(f"no se pudo lanzar bash: {exc}")

    timed_out = False
    try:
        out_b, err_b = proc.communicate(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_process_group(proc)
        try:
            out_b, err_b = proc.communicate(timeout=2)
        except subprocess.TimeoutExpired:
            out_b, err_b = b"", b""

    duration_ms = int((time.time() - started) * 1000)
    exit_code = proc.returncode
    audit_fn(
        "run_command",
        background=False,
        repo=repo_label,
        cwd=rel_cwd,
        command=command[:300],
        exit_code=exit_code,
        timed_out=timed_out,
        duration_ms=duration_ms,
        client=ctx.get("client"),
    )

    stdout = out_b.decode("utf-8", "replace")
    stderr = err_b.decode("utf-8", "replace")
    parts = [f"exit_code={exit_code} duration_ms={duration_ms} repo={repo_label} cwd={rel_cwd}" + (" timed_out=true" if timed_out else "")]
    if timed_out:
        parts.append(f"(timeout tras {timeout_s}s — para builds/tests largos usa background=true y consulta command_status)")
    if stdout:
        parts.append("--- stdout ---\n" + stdout.rstrip("\n"))
    if stderr:
        parts.append("--- stderr ---\n" + stderr.rstrip("\n"))
    if not stdout and not stderr:
        parts.append("(sin salida)")
    return {"content": [{"type": "text", "text": clip_output("\n".join(parts))}], "isError": timed_out or (exit_code != 0)}


def tool_command_status(args: dict, state_dir: Path) -> dict:
    job_id = str(args.get("job_id") or "")
    if not JOB_ID_RE.fullmatch(job_id):
        return _err("job_id inválido")
    jdir = state_dir / "jobs"
    meta_path = jdir / f"{job_id}.json"
    log_path = jdir / f"{job_id}.log"
    if not meta_path.exists():
        return _err(f"no existe el job {job_id}")
    try:
        meta = json.loads(meta_path.read_text())
    except (OSError, ValueError):
        return _err("metadatos del job ilegibles")

    tail_lines = min(max(int(args.get("tail_lines") or 120), 1), 1000)
    end_ts = meta.get("finished") or time.time()
    elapsed_s = max(0.0, end_ts - float(meta.get("started") or end_ts))
    header = (
        f"job_id={job_id} status={meta.get('status')} exit_code={meta.get('exit_code')} "
        f"elapsed={elapsed_s:.1f}s repo={meta.get('repo')} pid={meta.get('pid')}"
    )
    output = ""
    if log_path.exists():
        try:
            raw = log_path.read_bytes()
            text = raw[-256 * 1024:].decode("utf-8", "replace")
            lines = text.splitlines()
            output = "\n".join(lines[-tail_lines:])
        except OSError:
            output = "(no se pudo leer el log)"
    body = header + ("\n--- salida ---\n" + output if output else "\n(sin salida aún)")
    return _ok(clip_output(body))


def tool_command_stop(
    args: dict,
    state_dir: Path,
    authorize_fn: Callable[[dict, dict, str], str | None],
    audit_fn: Callable,
    ctx: dict,
) -> dict:
    denied = authorize_fn(args, ctx, "command_stop")
    if denied:
        return _err(denied)
    job_id = str(args.get("job_id") or "")
    if not JOB_ID_RE.fullmatch(job_id):
        return _err("job_id inválido")
    meta_path = state_dir / "jobs" / f"{job_id}.json"
    if not meta_path.exists():
        return _err(f"no existe el job {job_id}")

    with _jobs_lock:
        proc = _live_jobs.get(job_id)
        try:
            meta = json.loads(meta_path.read_text())
        except (OSError, ValueError):
            meta = {"id": job_id}
        if proc is None:
            return _ok(f"job {job_id} ya no está corriendo (status={meta.get('status')}, exit_code={meta.get('exit_code')})")
        meta["status"] = "killed"
        _save_job(meta_path, meta)

    _kill_process_group(proc)
    audit_fn("command_stopped", job_id=job_id, pid=proc.pid, client=ctx.get("client"))
    return _ok(f"job {job_id} (pid {proc.pid}) detenido")
