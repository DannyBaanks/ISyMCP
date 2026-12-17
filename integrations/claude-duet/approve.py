#!/usr/bin/env python3
"""Aprobación local de peticiones de Duet (solo se ejecuta desde tu terminal).

  approve.py list                 peticiones pendientes, con el prompt completo
  approve.py show <id>            una petición
  approve.py approve <id>         ejecuta el agente (argv fijo, sin shell)
  approve.py deny <id>            descarta la petición
  approve.py kill                 interruptor: no aceptar peticiones nuevas
  approve.py unkill               reactiva las peticiones
  approve.py grant <horas> [--uses N] [--open]
      permiso temporal. Sin --open: imprime un token UNA vez para pasar a Duet.
      Con --open: vive solo en el servidor, sin token; Duet ejecuta sin código mientras dure.
  approve.py grant off            revoca el permiso temporal
  approve.py grant status         muestra si hay permiso y cuánto le queda
  approve.py yolo on|off|status   modo YOLO persistente (sin caducidad, sin límite de usos, cualquier ruta local)
"""
from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server  # noqa: E402  (reutiliza AGENTS, REQ_DIR, KILL y audit)


def load(req_id: str) -> tuple[Path, dict]:
    path = server.REQ_DIR / f"{req_id}.json"
    if not path.exists():
        sys.exit(f"no existe la petición {req_id}")
    return path, json.loads(path.read_text())


def save(path: Path, req: dict) -> None:
    path.write_text(json.dumps(req, ensure_ascii=False, indent=2))


def cmd_list() -> None:
    pending = [json.loads(p.read_text()) for p in sorted(server.REQ_DIR.glob("*.json"))]
    pending = [r for r in pending if r["status"] == "pending"]
    if not pending:
        print("sin peticiones pendientes")
    for r in pending:
        code = server.new_code(r["id"])
        print(f"== {r['id']}  {r['agent']}  modelo={r.get('model') or 'predeterminado'}  repo={Path(r['repo']).name}  ip={r['client']['ip']}")
        print(r["prompt"])
        print(f"   CÓDIGO PARA DUET: {code}  (vence en {server.CODE_TTL_S // 60} min, un solo uso; un nuevo list lo reemplaza)")
        print()
    print("interruptor:", "ACTIVO (no acepta nuevas)" if server.KILL.exists() else "apagado")


def cmd_approve(req_id: str) -> None:
    path, req = load(req_id)
    if req["status"] != "pending":
        sys.exit(f"la petición está en estado {req['status']}")
    if server.KILL.exists():
        sys.exit("interruptor activo: no se ejecuta nada (approve.py unkill)")
    print(f"Ejecutando {req['agent']} en {Path(req['repo']).name} (máx. {server.EXEC_TIMEOUT_S}s)")
    req = server.execute(req_id, via="terminal")
    print(f"terminado: status={req['status']} exit_code={req.get('exit_code')}")


def cmd_deny(req_id: str) -> None:
    path, req = load(req_id)
    if req["status"] != "pending":
        sys.exit(f"la petición está en estado {req['status']}")
    req["status"] = "denied"
    save(path, req)
    server.audit("denied", id=req_id)
    print(f"denegada {req_id}")


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__)
        return 0
    cmd, rest = argv[0], argv[1:]
    if cmd == "list":
        cmd_list()
    elif cmd == "show" and rest:
        _, req = load(rest[0])
        print(json.dumps(req, ensure_ascii=False, indent=2))
    elif cmd == "approve" and rest:
        cmd_approve(rest[0])
    elif cmd == "deny" and rest:
        cmd_deny(rest[0])
    elif cmd == "kill":
        server.STATE.mkdir(parents=True, exist_ok=True)
        server.KILL.touch()
        server.audit("kill_switch", on=True)
        print("interruptor ACTIVO")
    elif cmd == "unkill":
        server.KILL.unlink(missing_ok=True)
        server.audit("kill_switch", on=False)
        print("interruptor apagado")
    elif cmd == "grant":
        return cmd_grant(rest)
    elif cmd == "yolo":
        return cmd_yolo(rest)
    else:
        print(__doc__)
        return 2
    return 0


def cmd_grant(rest: list[str]) -> int:
    import secrets as _secrets
    if not rest or rest[0] == "status":
        if not server.GRANT_FILE.exists():
            print("sin permiso temporal")
            return 0
        g = json.loads(server.GRANT_FILE.read_text())
        left = g["expires"] - time.time()
        if left <= 0 or g["uses"] >= g["max_uses"]:
            print("permiso temporal vencido o agotado")
        else:
            print(f"permiso ACTIVO: quedan {left/3600:.1f} h, usos {g['uses']}/{g['max_uses']}")
        return 0
    if rest[0] == "off":
        server.GRANT_FILE.unlink(missing_ok=True)
        server.audit("grant_revoked")
        print("permiso temporal revocado")
        return 0
    try:
        hours = float(rest[0])
    except ValueError:
        print("uso: approve.py grant <horas> [--uses N] | off | status")
        return 2
    if not 0 < hours <= server.GRANT_MAX_HOURS:
        sys.exit(f"horas fuera de rango (0 < h <= {server.GRANT_MAX_HOURS})")
    uses = server.GRANT_DEFAULT_USES
    if "--uses" in rest:
        uses = int(rest[rest.index("--uses") + 1])
        if not 0 < uses <= server.GRANT_MAX_USES:
            sys.exit(f"usos fuera de rango (1..{server.GRANT_MAX_USES})")
    is_open = "--open" in rest
    token = "" if is_open else _secrets.token_urlsafe(24)
    server.STATE.mkdir(parents=True, exist_ok=True)
    g = {"hash": server._hash_code(token) if token else None, "open": is_open,
         "expires": time.time() + hours * 3600, "max_uses": uses, "uses": 0, "created": time.time()}
    server._write_grant_atomic(g)
    server.audit("grant_created", hours=hours, max_uses=uses, open=is_open)
    print(f"Permiso temporal ACTIVO por {hours:g} h, máx. {uses} ejecuciones (agente local: edit_file/write_file/run_command + codex/agy; repos de repos.txt).")
    if is_open:
        print("Modo abierto: Duet edita y ejecuta código sin token ni código mientras dure. Revócalo con grant off o `isymcp duet off`.")
        return 0
    print("TOKEN (se muestra una sola vez; pásalo a Duet en el campo grant):")
    print(token)
    return 0


def cmd_yolo(rest: list[str]) -> int:
    sub = rest[0] if rest else "status"
    if sub == "status":
        if server.KILL.exists():
            print("modo yolo: BLOQUEADO (interruptor EXEC_DISABLED activo)")
        elif server.yolo_enabled():
            print("modo yolo: ACTIVO (sin caducidad, sin límite de usos, cualquier ruta local)")
        else:
            print("modo yolo: apagado")
        return 0
    if sub == "on":
        server.set_yolo(True)
        print("modo yolo ACTIVO: Duet puede leer/editar/ejecutar en cualquier ruta local sin permiso temporal ni repos.txt.")
        print("Revócalo con `isymcp duet yolo off` o `isymcp duet off` (interruptor `approve.py kill` siempre prevalece).")
        return 0
    if sub == "off":
        server.set_yolo(False)
        print("modo yolo apagado")
        return 0
    print("uso: approve.py yolo on | off | status")
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
