#!/usr/bin/env sh
# Container entrypoint for @opensquadron/server.
# Sets a private umask (077) so SQLite state and sealed agent keys stay 0600/0700,
# unsets blank variables inherited from server.env so core defaults apply cleanly,
# and execs the server process directly so SIGTERM/SIGINT drain cleanly.
set -eu

umask 077

# Blank assignments (VAR=) in server.env must become unset so schema defaults apply
# instead of failing validation on empty strings.
for var in \
  HOST PORT DATABASE_PATH SIWS_ORIGIN SIWS_CHAIN_ID \
  SESSION_TTL_MS SIWS_MAX_AGE_MS RPC_URL RPC_TIMEOUT_MS \
  RATE_LIMIT_WINDOW_MS RATE_LIMIT_MAX SESSION_RATE_LIMIT_MAX TRUSTED_PROXY_PEER \
  TELEGRAM_BOT_TOKEN TELEGRAM_BOT_USERNAME TELEGRAM_WEBHOOK_SECRET \
  APNS_KEY_ID APNS_TEAM_ID APNS_BUNDLE_ID APNS_KEY_PEM APNS_KEY_FILE APNS_ENVIRONMENT \
  FCM_SERVICE_ACCOUNT_JSON FCM_SERVICE_ACCOUNT_FILE \
  HELIUS_RPC_URL ORBITFLARE_RPC_URL WATCHER_POLL_INTERVAL_MS \
  RPC_PROXY_TIMEOUT_MS RPC_PROXY_RATE_MAX RPC_PROXY_SEND_RATE_MAX \
  RPC_PROXY_GLOBAL_RATE_MAX RPC_PROXY_QUEUE_MAX_MS RPC_PROXY_DRAIN_RPS \
  RPC_PROXY_CACHE_MS RPC_PROXY_TX_RESEND_MAX \
  READ_RPC_SECONDARY READ_VAULT_INDEXES SWAP_GATE_FILE \
  CMC_API_KEY CMC_GATE_FILE COINGECKO_API_KEY COINGECKO_PLAN COINGECKO_GATE_FILE \
  MCP_ISSUER MCP_COOKIE_KEYS MCP_TRUST_PROXY \
  AGENT_KEY_SECRET AGENT_SQUADRONS AGENT_KEYS_DIR AGENT_BRIEFINGS_DIR AGENT_BRIEFING_INTERVAL_MS \
  AGENT_POLICY_WRITE_DAILY_MAX \
  OPENSQUADRON_LLM_PROVIDER OPENSQUADRON_LLM_MODEL \
  OPENSQUADRON_LLM_API_KEY OPENSQUADRON_LLM_BASE_URL \
  OPENSQUADRON_LLM_TIMEOUT_MS OPENSQUADRON_CODEX_COMMAND
do
  eval "val=\${${var}-}"
  if [ -z "$val" ]; then
    unset "$var"
  fi
done

: "${HOST:=0.0.0.0}"
: "${PORT:=27461}"
: "${DATABASE_PATH:=/var/lib/opensquadron/opensquadron.sqlite}"
: "${AGENT_KEYS_DIR:=/var/lib/opensquadron/agent-keys}"
export HOST PORT DATABASE_PATH AGENT_KEYS_DIR

if [ "$DATABASE_PATH" != ":memory:" ]; then
  db_dir=$(dirname "$DATABASE_PATH")
  mkdir -p "$db_dir" 2>/dev/null || true
  # SQLite creates journal files next to the database, so the directory itself must be writable.
  # Fail here with one plain line instead of a restart loop on "attempt to write a readonly database".
  if [ ! -d "$db_dir" ] || [ ! -w "$db_dir" ] || [ ! -x "$db_dir" ]; then
    printf 'opensquadron-server: database directory %s is not writable by the current user (uid %s); give it to that user with mode 0700\n' \
      "$db_dir" "$(id -u)" >&2
    exit 1
  fi
fi

if [ "$#" -eq 0 ]; then
  set -- node apps/server/src/core/index.ts
fi

exec "$@"
