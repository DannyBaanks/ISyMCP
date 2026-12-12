#!/usr/bin/env bash
# Levanta isymcp_duet (solo lectura, loopback) y lo publica con un túnel rápido de Cloudflare.
# La URL del túnel cambia en cada arranque; se imprime en el log, no se guarda en el repo.
# El token NUNCA se imprime: está en ~/.config/isymcp-duet/token (0600).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
port="${ISYMCP_DUET_PORT:-8733}"
state="${ISYMCP_DUET_STATE:-$HOME/.local/state/isymcp-duet}"
mkdir -p "$state"
python3 "$here/server.py" --port "$port" >"$state/server.log" 2>&1 &
echo $! >"$state/server.pid"
cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$port" >"$state/cloudflared.log" 2>&1 &
echo $! >"$state/cloudflared.pid"
for _ in $(seq 1 30); do
  url="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$state/cloudflared.log" | head -1 || true)"
  [ -n "$url" ] && break
  sleep 1
done
echo "URL del conector: ${url:-no disponible, revisa $state/cloudflared.log}/mcp"
echo "Token: cat $HOME/.config/isymcp-duet/token"
