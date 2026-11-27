#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ "$(uname -s)" == "Darwin" && -z "${DEVELOPER_DIR:-}" && -d "/Library/Developer/CommandLineTools" ]]; then
  export DEVELOPER_DIR="/Library/Developer/CommandLineTools"
fi

HOST="${HOST:-${T3CODE_HOST:-0.0.0.0}}"
PORT="${PORT:-${T3CODE_PORT:-3773}}"
BASE_DIR="${BASE_DIR:-${DATA_DIR:-${T3CODE_HOME:-${HOME}/.t3/headless}}}"
FORCE_BUILD=0
DEV_MODE=0
EXTRA_ARGS=()

usage() {
  cat <<'EOF'
Usage: scripts/start-headless.sh [options] [-- <extra t3 serve args>]

Starts the AiHub-T3 server headlessly without Electron or a local browser window
and prints local, LAN, and Tailscale direct pairing details.

Options:
  --host <addr>       Bind address (default: 0.0.0.0, or HOST / T3CODE_HOST)
  --port <port>       Listen port (default: 3773, or PORT / T3CODE_PORT)
  --base-dir <dir>    State/data directory (default: ~/.t3/headless, or T3CODE_HOME)
  --data-dir <dir>    Alias for --base-dir
  --build             Rebuild web client and server bundle before starting
  --dev               Run server in watch/dev mode via vp instead of built bundle
  -h, --help          Show this help message

Examples:
  scripts/start-headless.sh
  scripts/start-headless.sh --host 0.0.0.0 --port 3773 --data-dir /srv/aihub-t3
  HOST=100.64.0.10 PORT=4000 scripts/start-headless.sh --tailscale-serve
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)
      HOST="${2:?--host requires a value}"
      shift 2
      ;;
    --port)
      PORT="${2:?--port requires a value}"
      shift 2
      ;;
    --base-dir|--data-dir)
      BASE_DIR="${2:?$1 requires a value}"
      shift 2
      ;;
    --build)
      FORCE_BUILD=1
      shift
      ;;
    --dev)
      DEV_MODE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      if [[ $# -gt 0 ]]; then
        EXTRA_ARGS+=("$@")
      fi
      break
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

detect_lan_ip() {
  if command -v ip >/dev/null 2>&1; then
    ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i=1; i<=NF; i++) if ($i=="src") {print $(i+1); exit}}' || true
  elif command -v ipconfig >/dev/null 2>&1; then
    local iface
    for iface in en0 en1 en2; do
      local addr
      addr="$(ipconfig getifaddr "$iface" 2>/dev/null || true)"
      if [[ -n "$addr" ]]; then
        printf '%s\n' "$addr"
        return 0
      fi
    done
  elif command -v hostname >/dev/null 2>&1; then
    hostname -I 2>/dev/null | awk '{print $1}' || true
  fi
}

detect_tailscale_ip() {
  if command -v tailscale >/dev/null 2>&1; then
    tailscale ip -4 2>/dev/null | head -n 1 || true
  fi
}

detect_tailscale_dns() {
  if command -v tailscale >/dev/null 2>&1; then
    node -e '
      const { execFileSync } = require("node:child_process");
      try {
        const raw = execFileSync("tailscale", ["status", "--json"], { encoding: "utf8", timeout: 2000 });
        const data = JSON.parse(raw);
        const dns = (data?.Self?.DNSName || "").replace(/\.$/, "");
        if (dns) console.log(dns);
      } catch {}
    ' 2>/dev/null || true
  fi
}

cd "$REPO_ROOT"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is required but not installed." >&2
  exit 1
fi

SERVER_BIN="${REPO_ROOT}/apps/server/dist/bin.mjs"
CLIENT_DIR="${REPO_ROOT}/apps/server/dist/client"

if [[ "$DEV_MODE" -eq 0 ]]; then
  if [[ "$FORCE_BUILD" -eq 1 || ! -f "$SERVER_BIN" || ! -d "$CLIENT_DIR" ]]; then
    if ! command -v pnpm >/dev/null 2>&1; then
      echo "Error: pnpm is required to build AiHub-T3 headless artifacts." >&2
      exit 1
    fi
    echo "[start-headless] Building web client and server bundle..."
    pnpm --filter @t3tools/web build
    node apps/server/scripts/cli.ts build
  fi
fi

mkdir -p "$BASE_DIR"

LAN_IP="$(detect_lan_ip)"
TS_IP="$(detect_tailscale_ip)"
TS_DNS="$(detect_tailscale_dns)"

echo "========================================================================"
echo "AiHub-T3 Headless Server"
echo "========================================================================"
echo "  Bind host : ${HOST}"
echo "  Port      : ${PORT}"
echo "  Data dir  : ${BASE_DIR}"
echo ""
echo "Direct connection endpoints:"
echo "  Local     : http://127.0.0.1:${PORT}"
if [[ -n "$LAN_IP" ]]; then
  echo "  LAN       : http://${LAN_IP}:${PORT}"
fi
if [[ -n "$TS_IP" ]]; then
  echo "  Tailscale : http://${TS_IP}:${PORT}"
fi
if [[ -n "$TS_DNS" ]]; then
  echo "  MagicDNS  : https://${TS_DNS}  (or http://${TS_DNS}:${PORT})"
fi
echo ""
echo "Pairing instructions:"
echo "  1. The server will print a one-time pairing token, URL, and QR code below."
echo "  2. In AiHub-T3 Desktop or Web -> Settings -> Environments -> Add environment,"
echo "     enter the direct URL above + pairing code (or paste the pairing URL)."
echo "  3. To mint another pairing code anytime for additional devices:"
echo "     node ${SERVER_BIN} auth pairing create --base-dir ${BASE_DIR}"
echo "========================================================================"
echo ""

if [[ "$DEV_MODE" -eq 1 ]]; then
  exec pnpm --filter t3 dev -- serve --host "$HOST" --port "$PORT" --base-dir "$BASE_DIR" --no-browser ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
fi

exec node "$SERVER_BIN" serve \
  --host "$HOST" \
  --port "$PORT" \
  --base-dir "$BASE_DIR" \
  --no-browser \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
