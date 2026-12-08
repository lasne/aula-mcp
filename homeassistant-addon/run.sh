#!/bin/sh
# Home Assistant add-on entry. Translates HA-style options (read from
# /data/options.json, populated by Supervisor) into the env vars aula-mcp's
# server entry expects, then exec's into the long-running MCP server.
set -eu

# lasne-fork: migration lives in fork-persist.sh (exits on --migrate-only).
# shellcheck disable=SC1091
. "$(dirname "$0")/fork-persist.sh"

OPTIONS_FILE=/data/options.json

if [ -f "$OPTIONS_FILE" ]; then
  AULA_MCP_KEY="$(jq -r '.aula_mcp_key // empty' "$OPTIONS_FILE")"
  AULA_MCP_TOKEN="$(jq -r '.mcp_token // empty' "$OPTIONS_FILE")"
  LOG="$(jq -r '.log // false' "$OPTIONS_FILE")"
  ALLOW_REMOTE="$(jq -r '.allow_remote // true' "$OPTIONS_FILE")"
  INCLUDE_SENSITIVE="$(jq -r '.include_sensitive // false' "$OPTIONS_FILE")"
else
  # Running outside Supervisor (e.g. local docker test). Fall back to env.
  AULA_MCP_KEY="${AULA_MCP_KEY:-}"
  AULA_MCP_TOKEN="${AULA_MCP_TOKEN:-}"
  LOG="${LOG:-false}"
  ALLOW_REMOTE="${ALLOW_REMOTE:-true}"
  INCLUDE_SENSITIVE="${INCLUDE_SENSITIVE:-false}"
fi

# lasne-fork-token-dir:begin
# Live MitID session on the add-on volume. /config and /homeassistant are
# import sources only. See fork-persist.sh.
TOKEN_DIR=/data/aula-mcp
migrate_aula_tokens "$TOKEN_DIR" /config/aula-mcp /homeassistant/aula-mcp
export AULA_MCP_DIR="$TOKEN_DIR"
echo "aula-mcp: token store at ${AULA_MCP_DIR}"
# lasne-fork-token-dir:end

# The MCP server refuses non-loopback binds by default; HA's whole point is
# serving the LAN, so the default `allow_remote: true` opens it up. Setting
# `allow_remote: false` keeps the MCP traffic loopback-only inside the
# container — useful if you front it with HA Ingress / a reverse proxy, but
# in that case the LAN can't reach :7878 directly so HA's MCP client
# integration won't either. Don't flip unless you know what you're doing.
if [ "$ALLOW_REMOTE" = "true" ]; then
  export AULA_MCP_HOST="0.0.0.0"
  export AULA_MCP_ALLOW_REMOTE=1
else
  export AULA_MCP_HOST="127.0.0.1"
fi

# Boot the in-addon setup/login UI on the port HA Ingress proxies to.
# config.yaml's `ingress_port` MUST stay in sync with this value.
export AULA_MCP_INGRESS_PORT=8099
# Only Supervisor's Ingress proxy may reach the setup UI. Without this, other
# add-on containers on the hassio network could hit :8099 directly — skipping
# HA's own login — and log the add-on out or read the stored MitID username.
export AULA_MCP_INGRESS_ALLOW_IPS="172.30.32.2"

# Messages Aula marks sensitive are withheld from the AI unless opted in.
if [ "$INCLUDE_SENSITIVE" = "true" ]; then
  export AULA_MCP_SENSITIVE=1
fi

if [ "$LOG" = "true" ]; then
  export AULA_MCP_LOG=1
fi

if [ -n "$AULA_MCP_KEY" ]; then
  export AULA_MCP_KEY
fi

# Shared secret for :7878. HA's MCP integration passes it as ?token= in the URL.
if [ -n "$AULA_MCP_TOKEN" ]; then
  export AULA_MCP_TOKEN
fi

# Read-only Aula access. This add-on does not export AULA_MCP_WRITE or AULA_MCP_RAW.

cd /app
exec bun packages/mcp-server/src/server.ts
