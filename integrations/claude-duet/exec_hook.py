"""Freno externo para `run_command`, activo también en modo YOLO.

Habla el mismo protocolo que un hook PreToolUse(Bash) de Claude Code, así que
un solo script puede proteger a los dos. Se declara en
~/.config/isymcp-duet/exec-hook.json (o $ISYMCP_DUET_EXEC_HOOK):

    {"argv": ["/usr/bin/python3", "/ruta/absoluta/al/hook.py"], "timeout": 5}

Sin ese archivo no hay freno. Con él, cualquier fallo (config ilegible, hook
ausente, timeout, salida que no se entiende) deniega: nunca ejecuta a ciegas.
Un hook lee texto: reduce accidentes, no es un sandbox.
"""
from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

CONFIG = Path(os.environ.get("ISYMCP_DUET_EXEC_HOOK", Path.home() / ".config/isymcp-duet/exec-hook.json"))
DEFAULT_TIMEOUT_S = 5
MAX_TIMEOUT_S = 30
_seen = False  # si el freno existió en este proceso, borrar su config no lo apaga


class HookError(Exception):
    pass


def _load() -> tuple[list[str], float] | None:
    global _seen
    if not os.path.lexists(CONFIG):
        if _seen:
            raise HookError("la configuración del freno desapareció con el servidor en marcha")
        return None
    _seen = True
    try:
        data = json.loads(CONFIG.read_text())
        argv = data["argv"]
        timeout = min(max(float(data.get("timeout", DEFAULT_TIMEOUT_S)), 0.1), MAX_TIMEOUT_S)
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
        raise HookError(f"configuración ilegible ({type(exc).__name__})") from exc
    if not isinstance(argv, list) or not argv or not all(isinstance(a, str) and a for a in argv):
        raise HookError("argv debe ser una lista de cadenas no vacía")
    return argv, timeout


def status() -> str:
    try:
        return "activo" if _load() else "sin configurar"
    except HookError as exc:
        return f"con error, se deniega todo ({exc})"


def check_command(command: str, cwd: str) -> str | None:
    """Motivo para no ejecutar, o None si se puede."""
    try:
        spec = _load()
        if spec is None:
            return None
        return _ask(spec, command, cwd)
    except HookError as exc:
        return f"el freno de comandos falló y se deniega por seguridad: {exc}"


def _ask(spec: tuple[list[str], float], command: str, cwd: str) -> str | None:
    argv, timeout = spec
    payload = json.dumps({
        "hook_event_name": "PreToolUse", "tool_name": "Bash",
        "tool_input": {"command": command}, "cwd": cwd,
    })
    try:
        proc = subprocess.run(argv, input=payload.encode("utf-8"), capture_output=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise HookError("no respondió a tiempo") from exc
    except (OSError, ValueError) as exc:
        raise HookError(f"no se pudo consultar ({type(exc).__name__})") from exc
    if proc.returncode == 2:
        return proc.stderr.decode("utf-8", "replace").strip()[:1000] or "denegado por el freno"
    if proc.returncode != 0:
        raise HookError(f"terminó con código {proc.returncode}")
    out = proc.stdout.decode("utf-8", "replace").strip()
    if not out:
        return None
    try:
        data = json.loads(out)
        spec_out = data.get("hookSpecificOutput") or {}
        decision = spec_out.get("permissionDecision")
        reason = spec_out.get("permissionDecisionReason") or data.get("reason")
        legacy = data.get("decision")
    except (ValueError, AttributeError) as exc:
        raise HookError("respuesta ilegible") from exc
    if decision in ("deny", "ask") or legacy == "block":  # aquí no hay a quién preguntar
        return str(reason or "denegado por el freno")[:1000]
    if decision not in (None, "allow") or legacy not in (None, "approve"):
        raise HookError("decisión desconocida")
    return None


def protects_file(target: Path) -> bool:
    """La config y los archivos del freno no se editan con las herramientas de Duet."""
    guarded = [CONFIG]
    try:
        spec = _load()
        if spec:
            guarded += [Path(a) for a in spec[0] if os.path.isabs(a)]
    except HookError:
        pass
    return os.path.realpath(target) in {os.path.realpath(g) for g in guarded}
