#!/usr/bin/env bash
# OpenSquadron server deployment script.
#
# Usage:
#   apps/server/ops/deploy.sh --check [--env-file PATH] [--access-env PATH] [--doh URL] [--host HOST ...]
#   apps/server/ops/deploy.sh --apply [--env-file PATH] [--access-env PATH] [--doh URL] [--no-pull] [--wait SEC] [--host HOST ...]
#
# Add --release CHANGE_JSON SHA256 INVENTORY_JSON preflight|rollback to either mode
# to select a verified local image in place of the default checkout build.
#
# --check performs read-only validation and prints every step --apply and the
# Director would run. It starts no service, opens no port, and modifies no file,
# container or volume. When the host cannot read a state volume's mountpoint it
# reads the volume through a throwaway helper container (volume mounted
# read-only, no network, no pull, removed on exit), and it asks the image for
# its node user's uid and gid the same way (no volume mounted).
#
# --apply builds and starts the server container bound strictly to 127.0.0.1:27461
# via Docker Compose (project name opensquadron-server) and verifies /v1/health.
# It never modifies Caddy, cloudflared, DNS, systemd or firewall configuration;
# those host steps stay explicit.

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../../.." && pwd)
COMPOSE_FILE="$SCRIPT_DIR/compose.yml"
DOCKERFILE="$SCRIPT_DIR/Dockerfile"
ENTRYPOINT_FILE="$SCRIPT_DIR/entrypoint.sh"
ENV_EXAMPLE="$SCRIPT_DIR/server.env.example"
CADDY_SNIPPET="$SCRIPT_DIR/Caddyfile.snippet"
TUNNEL_EXAMPLE="$SCRIPT_DIR/cloudflared-ingress.example.yml"
HEALTH_SCRIPT="$SCRIPT_DIR/health.sh"
GATE_T0="$REPO_ROOT/proof/gates/t0.json"
OWNER_DECISIONS="$REPO_ROOT/docs/decisions/owner.json"
PROJECT_NAME="opensquadron-server"
CONTAINER_NAME="opensquadron-server"
LEGACY_VOLUME="ops_opensquadron-state"
NEW_VOLUME="opensquadron-server_opensquadron-state"
MIGRATION_IMAGE="opensquadron-server:local"

MODE=""
RELEASE_ARGS=()
ENV_FILE="${OPENSQUADRON_ENV_FILE:-/home/claude/.config/opensquadron/server.env}"
ACCESS_ENV_FILE="${OPENSQUADRON_ACCESS_ENV_FILE:-}"
DOH_URL="${OPENSQUADRON_DOH_URL:-}"
PULL_BASE=1
WAIT_SECONDS=30
HOSTS=()

usage() {
  cat >&2 <<'EOF'
Usage:
  apps/server/ops/deploy.sh --check [--env-file PATH] [--access-env PATH] [--doh URL] [--host HOST ...]
  apps/server/ops/deploy.sh --apply [--env-file PATH] [--access-env PATH] [--doh URL] [--no-pull] [--wait SEC] [--host HOST ...]
  Optional for either mode: --release CHANGE_JSON SHA256 INVENTORY_JSON preflight|rollback
EOF
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --release)
      [ "$#" -ge 5 ] && [ "${#RELEASE_ARGS[@]}" -eq 0 ] || usage
      RELEASE_ARGS=("$2" "$3" "$4" "$5")
      shift 5
      ;;
    --check)
      [ -z "$MODE" ] || usage
      MODE="check"
      shift
      ;;
    --apply)
      [ -z "$MODE" ] || usage
      MODE="apply"
      shift
      ;;
    --env-file)
      [ "$#" -ge 2 ] && [[ -n "$2" && "$2" != --* ]] || usage
      ENV_FILE="$2"
      shift 2
      ;;
    --access-env)
      [ "$#" -ge 2 ] && [[ -n "$2" && "$2" != --* ]] || usage
      ACCESS_ENV_FILE="$2"
      shift 2
      ;;
    --doh)
      [ "$#" -ge 2 ] && [[ -n "$2" && "$2" != --* ]] || usage
      DOH_URL="$2"
      shift 2
      ;;
    --no-pull)
      PULL_BASE=0
      shift
      ;;
    --wait)
      [ "$#" -ge 2 ] && [[ -n "$2" && "$2" != --* ]] || usage
      WAIT_SECONDS="$2"
      shift 2
      ;;
    --host)
      [ "$#" -ge 2 ] && [[ -n "$2" && "$2" != --* ]] || usage
      HOSTS+=("$2")
      shift 2
      ;;
    -h|--help)
      usage
      ;;
    *)
      usage
      ;;
  esac
done

if [ -z "$MODE" ]; then
  usage
fi

case "$ENV_FILE" in
  /*) ;;
  *) ENV_FILE="$(pwd)/$ENV_FILE" ;;
esac

if [ -n "$ACCESS_ENV_FILE" ]; then
  case "$ACCESS_ENV_FILE" in
    /*) ;;
    *) ACCESS_ENV_FILE="$(pwd)/$ACCESS_ENV_FILE" ;;
  esac
fi

if [ -n "$DOH_URL" ]; then
  case "$DOH_URL" in
    https://?*) ;;
    *)
      printf 'FAIL invalid --doh URL (expected https://...)\n' >&2
      exit 2
      ;;
  esac
fi

case "$WAIT_SECONDS" in
  ''|*[!0-9]*)
    printf 'FAIL invalid --wait value\n' >&2
    exit 2
    ;;
esac

for required in \
  "$COMPOSE_FILE" \
  "$DOCKERFILE" \
  "$ENTRYPOINT_FILE" \
  "$ENV_EXAMPLE" \
  "$CADDY_SNIPPET" \
  "$TUNNEL_EXAMPLE" \
  "$HEALTH_SCRIPT" \
  "$GATE_T0" \
  "$OWNER_DECISIONS"
do
  if [ ! -f "$required" ]; then
    printf 'FAIL missing required file: %s\n' "$required" >&2
    exit 1
  fi
done

read_gate_facts() {
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const t0 = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const owner = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
      const domain = owner.decisions.find((d) => d.key === "domain");
      const apiHost = domain?.answer?.api || "api.opensquadron.com";
      const appHost = domain?.answer?.host || "app.opensquadron.com";
      const mcpHost = domain?.answer?.mcp || "mcp.opensquadron.com";
      const legacyHost = t0.hostname || "sq-api.claude.do";
      const tunnelId = t0.tunnel?.id || "";
      const tunnelConfig = t0.tunnel?.config_file || "/etc/cloudflared/config.yml";
      console.log([apiHost, legacyHost, appHost, mcpHost, tunnelId, tunnelConfig].join("\t"));
    ' "$GATE_T0" "$OWNER_DECISIONS"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
t0 = json.load(open(sys.argv[1], encoding="utf-8"))
owner = json.load(open(sys.argv[2], encoding="utf-8"))
domain = next((d for d in owner["decisions"] if d.get("key") == "domain"), {})
ans = domain.get("answer") or {}
vals = [
    ans.get("api", "api.opensquadron.com"),
    t0.get("hostname", "sq-api.claude.do"),
    ans.get("host", "app.opensquadron.com"),
    ans.get("mcp", "mcp.opensquadron.com"),
    (t0.get("tunnel") or {}).get("id", ""),
    (t0.get("tunnel") or {}).get("config_file", "/etc/cloudflared/config.yml"),
]
print("\t".join(vals))
' "$GATE_T0" "$OWNER_DECISIONS"
  else
    printf 'api.opensquadron.com\tsq-api.claude.do\tapp.opensquadron.com\tmcp.opensquadron.com\t00000000-0000-0000-0000-000000000000\t/etc/cloudflared/config.yml\n'
  fi
}

IFS=$'\t' read -r API_HOST LEGACY_HOST APP_HOST MCP_HOST TUNNEL_ID TUNNEL_CONFIG <<<"$(read_gate_facts)"

if [ "${#HOSTS[@]}" -eq 0 ]; then
  HOSTS=("$API_HOST" "$LEGACY_HOST")
fi

inspect_env_file() {
  local path="$1"
  if [ ! -e "$path" ]; then
    printf 'missing'
    return 0
  fi
  if [ -L "$path" ] || [ ! -f "$path" ]; then
    printf 'not_regular_file'
    return 0
  fi
  local mode=""
  mode=$(stat -c '%a' "$path" 2>/dev/null || stat -f '%Lp' "$path" 2>/dev/null || printf 'unknown')
  if [ "$mode" != "600" ]; then
    printf 'mode_%s_expected_600' "$mode"
    return 0
  fi
  if ! grep -qE '^SIWS_ORIGIN=https://[^[:space:]]+$' "$path"; then
    printf 'missing_https_SIWS_ORIGIN'
    return 0
  fi
  printf 'ok'
}

ACCESS_ID=""
ACCESS_SECRET=""
ACCESS_SOURCE="none"
ACCESS_ENV_STATUS="not_set"

parse_access_env_file() {
  local path="$1"
  local line="" key="" val="" id="" secret=""
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      ''|'#'*) continue ;;
    esac
    case "$line" in
      export\ *) line="${line#export }" ;;
    esac
    case "$line" in
      CF_ACCESS_CLIENT_ID=*|CF_ACCESS_CLIENT_SECRET=*)
        key="${line%%=*}"
        val="${line#*=}"
        case "$val" in
          \"*\") val="${val#\"}" ; val="${val%\"}" ;;
          \'*\') val="${val#\'}" ; val="${val%\'}" ;;
        esac
        if [ "$key" = "CF_ACCESS_CLIENT_ID" ]; then
          id="$val"
        else
          secret="$val"
        fi
        ;;
    esac
  done <"$path"
  if [ -z "$id" ] || [ -z "$secret" ]; then
    return 1
  fi
  case "$id$secret" in
    *$'\n'*|*$'\r'*|*'"'*|*\\*)
      return 2
      ;;
  esac
  ACCESS_ID="$id"
  ACCESS_SECRET="$secret"
  return 0
}

inspect_access_env() {
  if [ -n "$ACCESS_ENV_FILE" ]; then
    ACCESS_SOURCE="file"
    if [ ! -e "$ACCESS_ENV_FILE" ]; then
      ACCESS_ENV_STATUS="missing"
      return 0
    fi
    if [ -L "$ACCESS_ENV_FILE" ] || [ ! -f "$ACCESS_ENV_FILE" ]; then
      ACCESS_ENV_STATUS="not_regular_file"
      return 0
    fi
    local mode=""
    mode=$(stat -c '%a' "$ACCESS_ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ACCESS_ENV_FILE" 2>/dev/null || printf 'unknown')
    if [ "$mode" != "600" ] && [ "$mode" != "400" ]; then
      ACCESS_ENV_STATUS="mode_${mode}_expected_600"
      return 0
    fi
    local rc=0
    parse_access_env_file "$ACCESS_ENV_FILE" || rc=$?
    if [ "$rc" -eq 1 ]; then
      ACCESS_ENV_STATUS="missing_CF_ACCESS_CLIENT_ID_or_SECRET"
      return 0
    elif [ "$rc" -eq 2 ]; then
      ACCESS_ENV_STATUS="invalid_characters"
      return 0
    fi
    ACCESS_ENV_STATUS="ok"
    return 0
  fi

  if [ -n "${CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
    ACCESS_SOURCE="env"
    ACCESS_ID="$CF_ACCESS_CLIENT_ID"
    ACCESS_SECRET="$CF_ACCESS_CLIENT_SECRET"
    ACCESS_ENV_STATUS="env_ok"
  elif [ -n "${CF_ACCESS_CLIENT_ID:-}" ] || [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
    ACCESS_SOURCE="env"
    ACCESS_ENV_STATUS="env_incomplete"
  fi
}

ENV_STATUS=$(inspect_env_file "$ENV_FILE")
inspect_access_env

DOCKER_STATUS="missing"
COMPOSE_STATUS="missing"
if command -v docker >/dev/null 2>&1; then
  DOCKER_STATUS="cli_present"
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_STATUS="available"
  fi
fi

volume_status() {
  local vol="$1"
  local out="" rc=0
  out=$(docker volume inspect -f '{{.Name}}' "$vol" 2>&1) || rc=$?
  if [ "$rc" -eq 0 ]; then
    if [ "$out" = "$vol" ]; then
      printf 'exists'
    else
      printf 'absent'
    fi
    return 0
  fi
  case "$(printf '%s' "$out" | tr '[:upper:]' '[:lower:]')" in
    *"no such volume"*|*"not found"*)
      printf 'absent'
      ;;
    *)
      printf 'error'
      ;;
  esac
}

migration_container_exists() {
  if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then
    [ "$MIGRATION_CONTAINER" != - ]
  else
    docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1
  fi
}

existing_container_project() {
  local project
  if migration_container_exists; then
    if ! project=$(docker container inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$MIGRATION_CONTAINER" 2>/dev/null); then
      if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then
        printf 'FAIL cannot check the current Compose project\n' >&2
        return 1
      fi
      return 0
    fi
    printf '%s' "$project"
  fi
}

remove_previous_container() {
  if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then
    # The fixed removal target must still refer to the assessed container.
    release_unchanged || return 1
    if [[ ! "$OBS_STATE" =~ ^(created|exited|dead)$ ]]; then
      printf 'FAIL previous server did not stop\n' >&2
      return 1
    fi
  fi
  docker rm opensquadron-server >/dev/null || return 1
  RELEASE_BEFORE=-
}

# State directory ownership rule, shared (as a JavaScript prefix) by the host measurement and every helper container.
# The server runs as the image's `node` user and SQLite must create journal files next to the database, so the
# volume root is owned by that user's uid:gid with mode 0700, the database file is 0600, and every other entry is
# owned by that uid:gid with owner read/write (directories also search) and no group or other bits.
# The migration markers (.opensquadron-migrating, .opensquadron-migrated and its .tmp) stay root:root 0600: only
# these root helpers read them, the server never does.
#   ownApply(root, uid, gid)  sets that ownership and mode on root and everything below except the markers.
#   ownCheck(root, uid, gid)  returns "" when the rule holds, otherwise the first failing part.
#   ownFingerprint(root)      "<uid>:<gid>:<1|0>" of the root directory and whether the rule holds for that owner,
#                             so --check can compare it with the image user's ids without writing anything.
#   ownProbe(root, uid, gid)  creates and deletes a file in root as uid:gid (needs root to switch user).
# shellcheck disable=SC2016 # JavaScript source: the backquotes are a JS template literal, not shell.
OWN_JS='const ownFs=require("node:fs"),ownPath=require("node:path"),ownChild=require("node:child_process");'\
'const OWN_MARKERS=new Set([".opensquadron-migrating",".opensquadron-migrated",".opensquadron-migrated.tmp",".opensquadron-write-probe"]);'\
'const OWN_SKIP=new Set([...OWN_MARKERS,".opensquadron-staging"]);'\
'const OWN_DB="opensquadron.sqlite";'\
'function ownApply(root,uid,gid){function fix(x,top){const s=ownFs.lstatSync(x);ownFs.lchownSync(x,uid,gid);if(s.isSymbolicLink())return;if(s.isDirectory()){ownFs.chmodSync(x,top?0o700:((s.mode&0o700)|0o700));for(const n of ownFs.readdirSync(x)){if(top&&OWN_MARKERS.has(n))continue;fix(ownPath.join(x,n),false);}}else{ownFs.chmodSync(x,ownPath.basename(x)===OWN_DB?0o600:((s.mode&0o700)|0o600));}}fix(root,true);}'\
'function ownCheck(root,uid,gid){const r=ownFs.lstatSync(root);if(!r.isDirectory()||r.uid!==uid||r.gid!==gid||(r.mode&0o777)!==0o700)return "root_directory";const dbp=ownPath.join(root,OWN_DB);if(ownFs.existsSync(dbp)){const d=ownFs.lstatSync(dbp);if(!d.isFile()||d.uid!==uid||d.gid!==gid||(d.mode&0o777)!==0o600)return "database_file";}let bad="";function walk(x,top){for(const n of ownFs.readdirSync(x)){if(bad)return;if(top&&OWN_SKIP.has(n))continue;const y=ownPath.join(x,n),s=ownFs.lstatSync(y);if(s.uid!==uid||s.gid!==gid){bad="entry_owner";return;}if(s.isSymbolicLink())continue;const need=s.isDirectory()?0o700:0o600;if((s.mode&need)!==need||(s.mode&0o077)!==0){bad="entry_mode";return;}if(s.isDirectory())walk(y,false);}}walk(root,true);return bad;}'\
'function ownFingerprint(root){try{const r=ownFs.lstatSync(root);return r.uid+":"+r.gid+":"+(ownCheck(root,r.uid,r.gid)===""?"1":"0");}catch{return "unknown";}}'\
'function ownProbe(root,uid,gid){const code=`const fs=require("node:fs"),p=require("node:path");const f=p.join(process.argv[1],".opensquadron-write-probe");fs.writeFileSync(f,"probe",{mode:0o600});fs.unlinkSync(f);`;const r=ownChild.spawnSync(process.execPath,["-e",code,root],{uid,gid,stdio:"ignore",timeout:20000});return r.status===0;}'

# Prints "<uid> <gid>" of the image's `node` user, resolved by Docker exactly as for the server container.
# Runs no state volume, no network and never pulls.
image_node_ids() {
  local out="" uid="" gid="" rest=""
  out=$(docker run --rm=true --network=none --pull=never --user node --entrypoint node \
    "$MIGRATION_IMAGE" \
    -e 'process.stdout.write(String(process.getuid())+" "+String(process.getgid())+"\n");' 2>/dev/null) || return 1
  read -r uid gid rest <<<"$out"
  case "$uid" in ''|*[!0-9]*) return 1 ;; esac
  case "$gid" in ''|*[!0-9]*) return 1 ;; esac
  printf '%s %s\n' "$uid" "$gid"
}

# ownership_state FINGERPRINT "UID GID" -> ok | wrong | unknown
ownership_state() {
  local fp="$1" ids="$2" fu="" fg="" fc="" nu="" ng=""
  IFS=: read -r fu fg fc <<<"$fp"
  case "$fc" in
    0) printf 'wrong'; return 0 ;;
    1) ;;
    *) printf 'unknown'; return 0 ;;
  esac
  read -r nu ng <<<"$ids"
  case "$nu" in ''|*[!0-9]*) printf 'unknown'; return 0 ;; esac
  case "$ng" in ''|*[!0-9]*) printf 'unknown'; return 0 ;; esac
  if [ "$fu" = "$nu" ] && [ "$fg" = "$ng" ]; then
    printf 'ok'
  else
    printf 'wrong'
  fi
}

measure_dir_state() {
  local dir="$1"
  if command -v node >/dev/null 2>&1; then
    node -e "$OWN_JS"'
      const crypto = require("node:crypto");
      const fs = require("node:fs");
      const path = require("node:path");
      const root = process.argv[1];
      const LEGACY = "ops_opensquadron-state";
      const MIGRATING = ".opensquadron-migrating";
      const MIGRATED = ".opensquadron-migrated";
      const MIGRATED_TMP = ".opensquadron-migrated.tmp";
      const STAGING = ".opensquadron-staging";
      const RESERVED = new Set([MIGRATING, MIGRATED, MIGRATED_TMP, STAGING]);
      const top = fs.readdirSync(root, { withFileTypes: true });
      const names = new Set(top.map((e) => e.name));
      let files = 0, bytes = 0;
      function walk(d, skipReserved) {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          if (skipReserved && RESERVED.has(entry.name)) continue;
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full, false);
          else { files++; bytes += fs.lstatSync(full).size; }
        }
      }
      walk(root, true);
      let dbSha = "none";
      const dbPath = path.join(root, "opensquadron.sqlite");
      if (fs.existsSync(dbPath) && fs.lstatSync(dbPath).isFile()) {
        dbSha = crypto.createHash("sha256").update(fs.readFileSync(dbPath)).digest("hex");
      }
      let markerState = "unmarked";
      if (top.length === 0) {
        markerState = "empty";
      } else if (names.has(MIGRATED) && !names.has(MIGRATING) && !names.has(STAGING)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(root, MIGRATED), "utf8"));
          if (parsed && parsed.version === 1 && parsed.legacyVolume === LEGACY) {
            markerState = "migrated";
          } else {
            markerState = "foreign";
          }
        } catch {
          markerState = "foreign";
        }
      } else if (!names.has(MIGRATED) && names.has(MIGRATING)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(root, MIGRATING), "utf8"));
          const entries = Array.isArray(parsed?.entries) ? parsed.entries : null;
          const validEntries = entries !== null && entries.every((e) => typeof e === "string" && e.length > 0 && !/[\/\\]/.test(e) && e !== "." && e !== "..");
          if (parsed && parsed.version === 1 && parsed.legacyVolume === LEGACY && validEntries) {
            const allowed = new Set([MIGRATING, STAGING, MIGRATED_TMP, ...entries]);
            const hasForeign = [...names].some((n) => !allowed.has(n));
            markerState = hasForeign ? "foreign" : "resumable";
          } else {
            markerState = "foreign";
          }
        } catch {
          markerState = "foreign";
        }
      }
      console.log(files + " " + bytes + " " + dbSha + " " + markerState + " " + ownFingerprint(root));
    ' "$dir"
    return 0
  fi
  return 1
}

measure_volume_readonly() {
  local vol="$1"
  local mp=""
  mp=$(docker volume inspect -f '{{.Mountpoint}}' "$vol" 2>/dev/null || true)
  if [ -n "$mp" ] && [ -d "$mp" ] && [ -r "$mp" ]; then
    local stats=""
    if stats=$(measure_dir_state "$mp" 2>/dev/null); then
      printf '%s\n' "$stats"
      return 0
    fi
  fi
  # The host cannot read the mountpoint (Docker keeps it root-only): read it from a throwaway container that
  # mounts the volume read-only, has no network and never pulls. Nothing is written.
  local inspected=""
  if inspected=$(inspect_volume_container "$vol" 2>/dev/null); then
    printf '%s\n' "$inspected"
    return 0
  fi
  local df_out=""
  if df_out=$(docker system df -v 2>/dev/null) && command -v node >/dev/null 2>&1; then
    local parsed=""
    if parsed=$(node -e '
      const vol = process.argv[1];
      const text = process.argv[2];
      const units = { b: 1, kb: 1000, kib: 1024, mb: 1e6, mib: 1048576, gb: 1e9, gib: 1073741824, tb: 1e12, tib: 1099511627776 };
      for (const line of text.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 3 && parts[0] === vol) {
          const raw = parts[parts.length - 1];
          const m = /^([0-9]+(?:\.[0-9]+)?)([A-Za-z]+)$/.exec(raw);
          if (!m) process.exit(1);
          const mult = units[m[2].toLowerCase()];
          if (!mult) process.exit(1);
          const bytes = Math.round(Number(m[1]) * mult);
          console.log((bytes > 0 ? 1 : 0) + " " + bytes + " unknown " + (bytes > 0 ? "unknown" : "empty"));
          process.exit(0);
        }
      }
      process.exit(1);
    ' "$vol" "$df_out" 2>/dev/null); then
      printf '%s\n' "$parsed"
      return 0
    fi
  fi
  printf 'unknown unknown unknown unknown\n'
}

inspect_volume_container() {
  local vol="$1"
  local out=""
  out=$(docker run --rm=true --network=none --pull=never --user 0:0 --entrypoint node \
    -v "${vol}:/data:ro" \
    "$MIGRATION_IMAGE" \
    -e "$OWN_JS"'const crypto=require("node:crypto"),fs=require("node:fs"),p=require("node:path");const LEGACY="ops_opensquadron-state",MIGRATING=".opensquadron-migrating",MIGRATED=".opensquadron-migrated",MIGRATED_TMP=".opensquadron-migrated.tmp",STAGING=".opensquadron-staging";const RESERVED=new Set([MIGRATING,MIGRATED,MIGRATED_TMP,STAGING]);const top=fs.readdirSync("/data",{withFileTypes:true});const names=new Set(top.map((e)=>e.name));let f=0,b=0;function w(d,skip){for(const e of fs.readdirSync(d,{withFileTypes:true})){if(skip&&RESERVED.has(e.name))continue;const x=p.join(d,e.name);if(e.isDirectory())w(x,false);else{f++;b+=fs.lstatSync(x).size;}}}w("/data",true);let db="none";const dbp=p.join("/data","opensquadron.sqlite");if(fs.existsSync(dbp)&&fs.lstatSync(dbp).isFile()){db=crypto.createHash("sha256").update(fs.readFileSync(dbp)).digest("hex");}let st="unmarked";if(top.length===0){st="empty";}else if(names.has(MIGRATED)&&!names.has(MIGRATING)&&!names.has(STAGING)){try{const j=JSON.parse(fs.readFileSync(p.join("/data",MIGRATED),"utf8"));st=(j&&j.version===1&&j.legacyVolume===LEGACY)?"migrated":"foreign";}catch{st="foreign";}}else if(!names.has(MIGRATED)&&names.has(MIGRATING)){try{const j=JSON.parse(fs.readFileSync(p.join("/data",MIGRATING),"utf8"));const entries=Array.isArray(j&&j.entries)?j.entries:null;const ok=entries!==null&&entries.every((e)=>typeof e==="string"&&e.length>0&&!/[\/\\]/.test(e)&&e!=="."&&e!=="..");if(j&&j.version===1&&j.legacyVolume===LEGACY&&ok){const allow=new Set([MIGRATING,STAGING,MIGRATED_TMP,...entries]);st=[...names].some((n)=>!allow.has(n))?"foreign":"resumable";}else{st="foreign";}}catch{st="foreign";}}console.log(f+" "+b+" "+db+" "+st+" "+ownFingerprint("/data"));') || return 1
  local files="" bytes="" dbsha="" marker="" fp=""
  read -r files bytes dbsha marker fp <<<"$out"
  case "$files" in ''|*[!0-9]*) return 1 ;; esac
  case "$bytes" in ''|*[!0-9]*) return 1 ;; esac
  if [ -z "$dbsha" ]; then dbsha="unknown"; fi
  if [ -z "$marker" ]; then
    if [ "$files" -eq 0 ]; then marker="empty"; else marker="unmarked"; fi
  fi
  if [ -z "$fp" ]; then fp="unknown"; fi
  printf '%s %s %s %s %s\n' "$files" "$bytes" "$dbsha" "$marker" "$fp"
}

# Ownership step: gives the new volume's root directory and everything in it, except the root-owned migration
# markers, to the image's node user (see OWN_JS). Root helper container, no network, no pull.
apply_state_ownership() {
  docker run --rm=true --network=none --pull=never --user 0:0 --entrypoint node \
    -v "${NEW_VOLUME}:/to:rw" \
    "$MIGRATION_IMAGE" \
    -e "$OWN_JS"'const uid=Number(process.argv[1]),gid=Number(process.argv[2]);if(!Number.isInteger(uid)||!Number.isInteger(gid)){console.error("ownership step needs a numeric uid and gid");process.exit(1);}ownApply("/to",uid,gid);' \
    "$1" "$2"
}

# Verification after an ownership repair of a complete volume: the completion marker is still valid, the root
# directory, the database and every entry have the server user's owner and mode, and that user can create and
# delete a file in the directory. Prints "<files> <bytes> <db sha256>".
verify_repaired_state() {
  docker run --rm=true --network=none --pull=never --user 0:0 --entrypoint node \
    -v "${NEW_VOLUME}:/to:rw" \
    "$MIGRATION_IMAGE" \
    -e "$OWN_JS"'const crypto=require("node:crypto"),fs=require("node:fs"),p=require("node:path");const uid=Number(process.argv[1]),gid=Number(process.argv[2]);const LEGACY="ops_opensquadron-state",MIGRATING=".opensquadron-migrating",MIGRATED=".opensquadron-migrated",MIGRATED_TMP=".opensquadron-migrated.tmp",STAGING=".opensquadron-staging";const RESERVED=new Set([MIGRATING,MIGRATED,MIGRATED_TMP,STAGING]);let j=null;try{j=JSON.parse(fs.readFileSync(p.join("/to",MIGRATED),"utf8"));}catch{j=null;}if(!j||j.version!==1||j.legacyVolume!==LEGACY){console.error("repair verification: completion marker missing or malformed");process.exit(1);}const bad=ownCheck("/to",uid,gid);if(bad){console.error("repair verification: ownership mismatch "+bad);process.exit(1);}if(!ownProbe("/to",uid,gid)){console.error("repair verification: server user cannot create and delete a file in the state directory");process.exit(1);}let f=0,b=0;function w(d,skip){for(const e of fs.readdirSync(d,{withFileTypes:true})){if(skip&&RESERVED.has(e.name))continue;const x=p.join(d,e.name);if(e.isDirectory())w(x,false);else{f++;b+=fs.lstatSync(x).size;}}}w("/to",true);let db="none";const dbp=p.join("/to","opensquadron.sqlite");if(fs.existsSync(dbp)&&fs.lstatSync(dbp).isFile()){db=crypto.createHash("sha256").update(fs.readFileSync(dbp)).digest("hex");}console.log(f+" "+b+" "+db);' \
    "$1" "$2"
}

MIGRATION_DECISION="skipped"
MIGRATION_REASON="no_legacy_volume"
MIGRATION_FILES="0"
MIGRATION_BYTES="0"

decide_state_migration() {
  local mode="$1"
  local legacy_st="$2"
  local new_st="$3"
  local new_files="$4"
  local new_bytes="$5"
  local new_marker="$6"
  local existing_proj="$7"
  local legacy_files="$8"
  local legacy_bytes="$9"
  local own_state="${10:-unknown}"

  # A release has evidence for an existing database. Never turn a missing
  # or unreadable volume pair into a fresh installation during rollback.
  if [ "${#RELEASE_ARGS[@]}" -gt 0 ] && { [ "$legacy_st" = error ] || [ "$new_st" = error ] ||
      { [ "$legacy_st" = absent ] && [ "$new_st" = absent ]; }; }; then
    MIGRATION_DECISION="refused"
    MIGRATION_REASON="existing_state_unavailable"
    MIGRATION_FILES=0
    MIGRATION_BYTES=0
    return 0
  fi

  if [ "$legacy_st" = "error" ] || [ "$new_st" = "error" ]; then
    if [ "$mode" = "check" ]; then
      MIGRATION_DECISION="skipped"
      MIGRATION_REASON="docker_unavailable"
    else
      MIGRATION_DECISION="refused"
      MIGRATION_REASON="docker_inspect_failed"
    fi
    MIGRATION_FILES="0"
    MIGRATION_BYTES="0"
    return 0
  fi

  if [ "$legacy_st" = "absent" ]; then
    MIGRATION_DECISION="skipped"
    MIGRATION_REASON="no_legacy_volume"
    MIGRATION_FILES="0"
    MIGRATION_BYTES="0"
    return 0
  fi

  if [ "$new_st" = "absent" ]; then
    MIGRATION_DECISION="copied"
    MIGRATION_REASON="legacy_to_new_volume"
    MIGRATION_FILES="$legacy_files"
    MIGRATION_BYTES="$legacy_bytes"
    return 0
  fi

  if [ "$new_files" = "unknown" ] || [ "$new_marker" = "unknown" ]; then
    MIGRATION_DECISION="refused"
    MIGRATION_REASON="new_volume_unreadable"
    MIGRATION_FILES="0"
    MIGRATION_BYTES="0"
    return 0
  fi

  if [ "$new_marker" = "empty" ]; then
    MIGRATION_DECISION="copied"
    MIGRATION_REASON="legacy_to_empty_new_volume"
    MIGRATION_FILES="$legacy_files"
    MIGRATION_BYTES="$legacy_bytes"
    return 0
  fi

  if [ "$new_marker" = "migrated" ]; then
    if [ "$existing_proj" = "ops" ]; then
      MIGRATION_DECISION="refused"
      MIGRATION_REASON="active_ops_with_nonempty_new_volume"
      MIGRATION_FILES="$new_files"
      MIGRATION_BYTES="$new_bytes"
      return 0
    fi
    MIGRATION_FILES="$new_files"
    MIGRATION_BYTES="$new_bytes"
    # A complete volume is only usable when the server's user owns its root directory and contents.
    if [ "$own_state" = "ok" ]; then
      MIGRATION_DECISION="skipped"
      MIGRATION_REASON="already_migrated"
    elif [ "$own_state" = "wrong" ]; then
      if [ "$mode" = "check" ]; then
        MIGRATION_DECISION="needs_ownership_repair"
      else
        MIGRATION_DECISION="repair_ownership"
      fi
      MIGRATION_REASON="migrated_volume_wrong_ownership"
    elif [ "$mode" = "check" ] && [ "${#RELEASE_ARGS[@]}" -eq 0 ]; then
      MIGRATION_DECISION="skipped"
      MIGRATION_REASON="already_migrated_ownership_unchecked"
    else
      MIGRATION_DECISION="refused"
      MIGRATION_REASON="migrated_volume_ownership_unverified"
    fi
    return 0
  fi

  if [ "$new_marker" = "resumable" ]; then
    MIGRATION_DECISION="copied"
    MIGRATION_REASON="resume_incomplete_migration"
    MIGRATION_FILES="$legacy_files"
    MIGRATION_BYTES="$legacy_bytes"
    return 0
  fi

  if [ "$new_marker" = "foreign" ]; then
    MIGRATION_DECISION="refused"
    MIGRATION_REASON="incomplete_migration_foreign_files"
    MIGRATION_FILES="$new_files"
    MIGRATION_BYTES="$new_bytes"
    return 0
  fi

  # Non-empty new volume without a completion marker and without a valid temporary migration marker.
  if [ "$existing_proj" = "ops" ]; then
    MIGRATION_DECISION="refused"
    MIGRATION_REASON="active_ops_with_nonempty_new_volume"
  else
    MIGRATION_DECISION="refused"
    MIGRATION_REASON="incomplete_migration_no_marker"
  fi
  MIGRATION_FILES="$new_files"
  MIGRATION_BYTES="$new_bytes"
}

# After a failed health wait: one line with the container state and restart count, then the container's last
# 5 log lines prefixed "LOG ", with control characters removed, every run of 24 or more token characters
# replaced by [redacted] and each line cut to 300 characters, so the operator sees the cause without
# printing credentials.
redact_log_lines() {
  LC_ALL=C sed -E \
    -e 's/[[:cntrl:]]+/ /g' \
    -e 's#[A-Za-z0-9_+/=-]{24,}#[redacted]#g' \
    -e 's/^(.{300}).*$/\1/' \
    -e 's/^/LOG /'
}

print_container_diagnostics() {
  local state="" status="" restarts="" exit_code=""
  state=$(docker container inspect -f '{{.State.Status}} {{.RestartCount}} {{.State.ExitCode}}' "$CONTAINER_NAME" 2>/dev/null) || state=""
  read -r status restarts exit_code <<<"$state"
  case "$status" in ''|*[!a-z]*) status="unknown" ;; esac
  case "$restarts" in ''|*[!0-9]*) restarts="unknown" ;; esac
  case "$exit_code" in ''|*[!0-9-]*) exit_code="unknown" ;; esac
  printf 'CONTAINER %s state=%s restarts=%s exit_code=%s\n' "$CONTAINER_NAME" "$status" "$restarts" "$exit_code"
  if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then return 0; fi
  { docker logs --tail 5 "$CONTAINER_NAME" 2>&1 || true; } | tail -n 5 | redact_log_lines || true
}

BUILD_CMD=(docker compose -f "$COMPOSE_FILE" build)
if [ "$PULL_BASE" -eq 1 ]; then
  BUILD_CMD+=(--pull)
fi
UP_CMD=(docker compose -f "$COMPOSE_FILE" up -d --remove-orphans)

IMAGE_PLAN="Build image from repo root
       OPENSQUADRON_ENV_FILE=$ENV_FILE ${BUILD_CMD[*]}"
START_PLAN="OPENSQUADRON_ENV_FILE=$ENV_FILE ${UP_CMD[*]}"
MIGRATION_CONTAINER=$CONTAINER_NAME
REMOVE_PLAN="docker stop opensquadron-server && docker rm opensquadron-server"
if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then
  if [[ "$ENV_STATUS" != ok || ( "$ACCESS_SOURCE" == file && "$ACCESS_ENV_STATUS" != ok ) ||
        ( "$ACCESS_SOURCE" == env && "$ACCESS_ENV_STATUS" != env_ok ) ]]; then
    printf 'FAIL check private server and Access settings before using the release\n' >&2
    exit 1
  fi
  source "$SCRIPT_DIR/release.sh"
  export OPENSQUADRON_ENV_FILE="$ENV_FILE" OPENSQUADRON_PORT=27461
  release_prepare server "${RELEASE_ARGS[@]}" || exit 1
  MIGRATION_IMAGE=$RELEASE_IMAGE
  MIGRATION_CONTAINER=$RELEASE_BEFORE
  REMOVE_PLAN="Stop by checked ID and verify the fixed server name again before removal."
fi

HEALTH_PUBLIC_ARGS=()
if [ -n "$DOH_URL" ]; then
  HEALTH_PUBLIC_ARGS+=(--doh "$DOH_URL")
fi

if [ "$MODE" = "check" ]; then
  CHECK_LEGACY_STATUS="error"
  CHECK_NEW_STATUS="error"
  CHECK_EXISTING_PROJECT=""
  CHECK_LEGACY_FILES="0"
  CHECK_LEGACY_BYTES="0"
  CHECK_NEW_FILES="0"
  CHECK_NEW_BYTES="0"
  CHECK_NEW_MARKER="empty"
  CHECK_NEW_OWNER_FP="unknown"
  CHECK_OWN_STATE="unknown"
  if [ "$DOCKER_STATUS" = "cli_present" ]; then
    CHECK_LEGACY_STATUS=$(volume_status "$LEGACY_VOLUME")
    CHECK_NEW_STATUS=$(volume_status "$NEW_VOLUME")
    CHECK_EXISTING_PROJECT=$(existing_container_project)
    if [ "$CHECK_LEGACY_STATUS" = "exists" ]; then
      read -r l_f l_b _l_db _l_mk _l_fp <<<"$(measure_volume_readonly "$LEGACY_VOLUME")"
      if [ "$l_f" != "unknown" ] && [ "$l_b" != "unknown" ]; then
        CHECK_LEGACY_FILES="$l_f"
        CHECK_LEGACY_BYTES="$l_b"
      fi
      if [ "$CHECK_NEW_STATUS" = "exists" ]; then
        read -r CHECK_NEW_FILES CHECK_NEW_BYTES _new_db CHECK_NEW_MARKER CHECK_NEW_OWNER_FP <<<"$(measure_volume_readonly "$NEW_VOLUME")"
        if [ "$CHECK_NEW_MARKER" = "migrated" ]; then
          CHECK_NODE_IDS=""
          if [ "${CHECK_NEW_OWNER_FP##*:}" = "1" ]; then
            CHECK_NODE_IDS=$(image_node_ids) || CHECK_NODE_IDS=""
          fi
          CHECK_OWN_STATE=$(ownership_state "${CHECK_NEW_OWNER_FP:-unknown}" "$CHECK_NODE_IDS")
        fi
      fi
    fi
  fi
  decide_state_migration "check" \
    "$CHECK_LEGACY_STATUS" "$CHECK_NEW_STATUS" \
    "$CHECK_NEW_FILES" "$CHECK_NEW_BYTES" "$CHECK_NEW_MARKER" \
    "$CHECK_EXISTING_PROJECT" \
    "$CHECK_LEGACY_FILES" "$CHECK_LEGACY_BYTES" \
    "$CHECK_OWN_STATE"

  if [ "$ACCESS_SOURCE" = "file" ]; then
    ACCESS_DISPLAY="$ACCESS_ENV_FILE (status: $ACCESS_ENV_STATUS)"
    PUBLIC_CHECK_CMD="CF_ACCESS_CLIENT_ID=<from --access-env> CF_ACCESS_CLIENT_SECRET=<from --access-env> $HEALTH_SCRIPT"
  elif [ "$ACCESS_SOURCE" = "env" ]; then
    ACCESS_DISPLAY="environment (status: $ACCESS_ENV_STATUS)"
    PUBLIC_CHECK_CMD="CF_ACCESS_CLIENT_ID=<from env> CF_ACCESS_CLIENT_SECRET=<from env> $HEALTH_SCRIPT"
  else
    ACCESS_DISPLAY="not set (Access login redirects treated as protected, not checked)"
    PUBLIC_CHECK_CMD="$HEALTH_SCRIPT --allow-access-redirect"
  fi
  if [ "${#HEALTH_PUBLIC_ARGS[@]}" -gt 0 ]; then
    PUBLIC_CHECK_CMD="$PUBLIC_CHECK_CMD ${HEALTH_PUBLIC_ARGS[*]}"
  fi
  PUBLIC_CHECK_CMD="$PUBLIC_CHECK_CMD ${HOSTS[*]}"

  cat <<EOF
OpenSquadron server deploy check (read-only; no host changes performed)
  repo_root:      $REPO_ROOT
  compose_file:   $COMPOSE_FILE
  project_name:   $PROJECT_NAME
  container_name: $CONTAINER_NAME
  dockerfile:     $DOCKERFILE
  listen_local:   127.0.0.1:27461
  env_file:       $ENV_FILE (status: $ENV_STATUS)
  access_env:     $ACCESS_DISPLAY
  doh_url:        ${DOH_URL:-none}
  docker_cli:     $DOCKER_STATUS (compose: $COMPOSE_STATUS)
  state_volumes:  legacy=$LEGACY_VOLUME ($CHECK_LEGACY_STATUS) new=$NEW_VOLUME ($CHECK_NEW_STATUS)
  state_migration: $MIGRATION_DECISION ($MIGRATION_REASON)
  api_host:       $API_HOST (behind Cloudflare Access until launch)
  legacy_host:    $LEGACY_HOST (from proof/gates/t0.json)
  web_origin:     https://$APP_HOST (expected SIWS_ORIGIN)
  mcp_endpoint:   https://$APP_HOST/mcp (via the web proxy, $MCP_HOST reserved)
  oauth_issuer:   https://$APP_HOST (expected MCP_ISSUER or SIWS_ORIGIN)
  tunnel_id:      $TUNNEL_ID
  tunnel_config:  $TUNNEL_CONFIG

STATE-MIGRATION $MIGRATION_DECISION files=$MIGRATION_FILES bytes=$MIGRATION_BYTES

Planned container steps (executed only with --apply):
  1. Require $ENV_FILE to be a private regular file (mode 0600) with HTTPS SIWS_ORIGIN.
  2. $IMAGE_PLAN
  3. If container opensquadron-server exists under another Compose project (for example "ops"), stop and remove it by fixed name before Compose up:
       $REMOVE_PLAN
  4. Migrate persistent state volume ($LEGACY_VOLUME -> $NEW_VOLUME) atomically and resumably if legacy exists and new is absent, empty, or an incomplete migration (under .opensquadron-migrating / .opensquadron-staging), then give the volume root and its contents to the image's node user (root 0700, database 0600), verifying exact file count, total bytes, opensquadron.sqlite SHA-256, owner and mode, and that the node user can create and delete a file there, before writing .opensquadron-migrated (root:root 0600); refuse any unmarked or foreign-file destination and never delete $LEGACY_VOLUME. A complete volume with wrong ownership (needs_ownership_repair) is repaired and re-verified the same way.
  5. Start container under Compose project $PROJECT_NAME published only on host loopback 127.0.0.1:27461:
       $START_PLAN
  6. Verify local health (timeout ${WAIT_SECONDS}s). On failure report container state and restart count. Only a checkout build includes redacted logs.
       $HEALTH_SCRIPT
  7. Verify public hosts:
       $PUBLIC_CHECK_CMD

Manual Director host steps (never modified automatically by deploy.sh):
  A. Ensure $ENV_FILE exists (chmod 700 parent dir, chmod 600 file) based on:
       $ENV_EXAMPLE
  B. Ensure Cloudflare DNS has proxied CNAME records pointing to
       ${TUNNEL_ID}.cfargotunnel.com
     for $LEGACY_HOST (already created by G-T0) and $API_HOST.
     Use the web tunnel for $APP_HOST, including /mcp and OAuth discovery.
  C. Merge the OpenSquadron ingress rules from:
       $TUNNEL_EXAMPLE
     into $TUNNEL_CONFIG directly before the final http_status:404 catch-all, then run:
       cloudflared tunnel --config $TUNNEL_CONFIG ingress validate
     and reload cloudflared.service with the zero-downtime handover connector from proof/gates/t0.json.
  D. If routing through Caddy on the host, include:
       $CADDY_SNIPPET
  E. Verify public HTTPS health through Cloudflare Access with --access-env PATH (or CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET in the environment):
       $HEALTH_SCRIPT${DOH_URL:+ --doh $DOH_URL} ${HOSTS[*]}
EOF
  if [ "${#RELEASE_ARGS[@]}" -gt 0 ] && [ "$MIGRATION_DECISION" = refused ]; then exit 1; fi
  exit 0
fi

# --apply mode (Director host execution)
if [ "$ENV_STATUS" != "ok" ]; then
  printf 'FAIL env_file %s (%s); copy %s and chmod 600 with HTTPS SIWS_ORIGIN\n' \
    "$ENV_FILE" "$ENV_STATUS" "$ENV_EXAMPLE" >&2
  exit 1
fi

if [ "$ACCESS_SOURCE" = "file" ] && [ "$ACCESS_ENV_STATUS" != "ok" ]; then
  printf 'FAIL access_env %s (%s); require mode 0600 file with CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET\n' \
    "$ACCESS_ENV_FILE" "$ACCESS_ENV_STATUS" >&2
  exit 1
fi

if [ "$ACCESS_SOURCE" = "env" ] && [ "$ACCESS_ENV_STATUS" != "env_ok" ]; then
  printf 'FAIL access_env environment (%s); set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET\n' \
    "$ACCESS_ENV_STATUS" >&2
  exit 1
fi

if [ "$COMPOSE_STATUS" != "available" ]; then
  printf 'FAIL docker compose is not available on this host\n' >&2
  exit 1
fi

export OPENSQUADRON_ENV_FILE="$ENV_FILE"

if [ "${#RELEASE_ARGS[@]}" -eq 0 ]; then "${BUILD_CMD[@]}"; fi

# Decide and run atomic, resumable state volume migration (ops_opensquadron-state -> opensquadron-server_opensquadron-state)
# before starting containers so SQLite and sealed keys are copied cleanly and verified (file count, bytes, DB SHA-256).
APPLY_LEGACY_STATUS=$(volume_status "$LEGACY_VOLUME")
APPLY_NEW_STATUS=$(volume_status "$NEW_VOLUME")
EXISTING_PROJECT=$(existing_container_project)
APPLY_NEW_FILES="0"
APPLY_NEW_BYTES="0"
APPLY_NEW_DB_SHA="none"
APPLY_NEW_MARKER="empty"
APPLY_NEW_OWNER_FP="unknown"
APPLY_OWN_STATE="unknown"
NODE_UID=""
NODE_GID=""
if [ "$APPLY_LEGACY_STATUS" = "exists" ]; then
  # uid and gid of the image's node user (the user the server runs as); needed to copy or repair state.
  NODE_IDS=$(image_node_ids) || NODE_IDS=""
  read -r NODE_UID NODE_GID <<<"$NODE_IDS"
fi
if [ "$APPLY_LEGACY_STATUS" = "exists" ] && [ "$APPLY_NEW_STATUS" = "exists" ]; then
  if ! read -r APPLY_NEW_FILES APPLY_NEW_BYTES APPLY_NEW_DB_SHA APPLY_NEW_MARKER APPLY_NEW_OWNER_FP <<<"$(inspect_volume_container "$NEW_VOLUME")"; then
    APPLY_NEW_FILES="unknown"
    APPLY_NEW_BYTES="unknown"
    APPLY_NEW_DB_SHA="unknown"
    APPLY_NEW_MARKER="unknown"
  fi
  if [ "$APPLY_NEW_MARKER" = "migrated" ]; then
    APPLY_OWN_STATE=$(ownership_state "${APPLY_NEW_OWNER_FP:-unknown}" "$NODE_UID $NODE_GID")
  fi
fi

decide_state_migration "apply" \
  "$APPLY_LEGACY_STATUS" "$APPLY_NEW_STATUS" \
  "$APPLY_NEW_FILES" "$APPLY_NEW_BYTES" "$APPLY_NEW_MARKER" \
  "$EXISTING_PROJECT" \
  "0" "0" \
  "$APPLY_OWN_STATE"

if [ "$MIGRATION_DECISION" = "copied" ] && { [ -z "$NODE_UID" ] || [ -z "$NODE_GID" ]; }; then
  MIGRATION_DECISION="refused"
  MIGRATION_REASON="image_node_user_unknown"
  MIGRATION_FILES="0"
  MIGRATION_BYTES="0"
fi

CONTAINER_REMOVED=0
if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then release_unchanged || exit 1; fi
if [ "$MIGRATION_DECISION" = "refused" ]; then
  printf 'STATE-MIGRATION refused files=%s bytes=%s\n' "$MIGRATION_FILES" "$MIGRATION_BYTES"
  printf 'FAIL state migration refused (%s)\n' "$MIGRATION_REASON" >&2
  exit 1
elif [ "$MIGRATION_DECISION" = "copied" ]; then
  # Stop the existing container before copying so SQLite closes cleanly and files stay consistent.
  if migration_container_exists; then
    if ! docker stop "$MIGRATION_CONTAINER" >/dev/null 2>&1; then
      printf 'STATE-MIGRATION refused files=0 bytes=0\n'
      printf 'FAIL could not stop existing container opensquadron-server before state migration\n' >&2
      exit 1
    fi
    if [ "$EXISTING_PROJECT" != "opensquadron-server" ]; then
      printf 'Removing container opensquadron-server from previous Compose project (%s)\n' "${EXISTING_PROJECT:-none}"
      remove_previous_container
      CONTAINER_REMOVED=1
    fi
  fi
  if [ "$APPLY_NEW_STATUS" = "absent" ]; then
    docker volume create "$NEW_VOLUME" >/dev/null
  fi
  SRC_FILES=""
  SRC_BYTES=""
  SRC_DB_SHA=""
  SRC_MARKER=""
  if ! read -r SRC_FILES SRC_BYTES SRC_DB_SHA SRC_MARKER <<<"$(inspect_volume_container "$LEGACY_VOLUME")"; then
    printf 'STATE-MIGRATION refused files=0 bytes=0\n'
    printf 'FAIL could not measure legacy volume %s\n' "$LEGACY_VOLUME" >&2
    exit 1
  fi
  # Prepare destination: if resuming an incomplete migration, wipe ONLY entries recorded by .opensquadron-migrating
  # (refuse if any unexpected file is present); then write .opensquadron-migrating and create .opensquadron-staging.
  if ! docker run --rm=true --network=none --pull=never --user 0:0 --entrypoint node \
    -v "${LEGACY_VOLUME}:/from:ro" \
    -v "${NEW_VOLUME}:/to:rw" \
    "$MIGRATION_IMAGE" \
    -e 'const fs=require("node:fs"),p=require("node:path");const LEGACY="ops_opensquadron-state",MIGRATING=".opensquadron-migrating",MIGRATED=".opensquadron-migrated",MIGRATED_TMP=".opensquadron-migrated.tmp",STAGING=".opensquadron-staging";const RESERVED=new Set([MIGRATING,MIGRATED,MIGRATED_TMP,STAGING]);const existing=fs.readdirSync("/to");if(existing.includes(MIGRATED)){console.error("destination already contains completion marker");process.exit(1);}if(existing.length>0){if(!existing.includes(MIGRATING)){console.error("destination is non-empty without migration marker");process.exit(1);}const meta=JSON.parse(fs.readFileSync(p.join("/to",MIGRATING),"utf8"));const prev=Array.isArray(meta&&meta.entries)?meta.entries:null;const ok=prev!==null&&prev.every((e)=>typeof e==="string"&&e.length>0&&!/[\/\\]/.test(e)&&e!=="."&&e!=="..");if(!meta||meta.version!==1||meta.legacyVolume!==LEGACY||!ok){console.error("malformed migration marker");process.exit(1);}const allow=new Set([MIGRATING,STAGING,MIGRATED_TMP,...prev]);for(const name of existing){if(!allow.has(name)){console.error("unexpected entry in incomplete volume: "+name);process.exit(1);}}for(const name of existing){if(name===MIGRATING)continue;fs.rmSync(p.join("/to",name),{recursive:true,force:true});}}const entries=fs.readdirSync("/from").filter((n)=>!RESERVED.has(n));fs.writeFileSync(p.join("/to",MIGRATING),JSON.stringify({version:1,legacyVolume:LEGACY,entries})+"\n",{mode:0o600});fs.mkdirSync(p.join("/to",STAGING),{recursive:true});'; then
    printf 'STATE-MIGRATION refused files=0 bytes=0\n'
    printf 'FAIL preparing state destination volume %s failed\n' "$NEW_VOLUME" >&2
    exit 1
  fi
  # Copy legacy volume contents into staging preserving owner, modes and timestamps.
  if ! docker run --rm=true --network=none --pull=never --user 0:0 --entrypoint sh \
    -v "${LEGACY_VOLUME}:/from:ro" \
    -v "${NEW_VOLUME}:/to:rw" \
    "$MIGRATION_IMAGE" \
    -c 'cp -a /from/. /to/.opensquadron-staging/'; then
    printf 'STATE-MIGRATION refused files=0 bytes=0\n'
    printf 'FAIL copying state from %s to %s failed\n' "$LEGACY_VOLUME" "$NEW_VOLUME" >&2
    exit 1
  fi
  # Ownership step (before the completion marker exists): the server runs as the image's node user and SQLite
  # creates journal files next to the database, so the volume root (0700) and everything copied (database 0600)
  # must belong to that user. The final step below verifies it and writes the marker only if it holds.
  if ! apply_state_ownership "$NODE_UID" "$NODE_GID"; then
    printf 'STATE-MIGRATION refused files=0 bytes=0\n'
    printf 'FAIL setting owner and mode of %s for the server user failed\n' "$NEW_VOLUME" >&2
    exit 1
  fi
  # Verify staged file count, total bytes and opensquadron.sqlite SHA-256 against legacy; promote staged entries,
  # re-verify final destination, verify owner and mode of the root directory, the database and every entry and that
  # the server user can create and delete a file there, then atomically write .opensquadron-migrated (root:root 0600,
  # read only by these helpers) and clear .opensquadron-migrating.
  FINAL_OUT=""
  if ! FINAL_OUT=$(docker run --rm=true --network=none --pull=never --user 0:0 --entrypoint node \
    -v "${LEGACY_VOLUME}:/from:ro" \
    -v "${NEW_VOLUME}:/to:rw" \
    "$MIGRATION_IMAGE" \
    -e "$OWN_JS"'const crypto=require("node:crypto"),fs=require("node:fs"),p=require("node:path");const expFiles=Number(process.argv[1]),expBytes=Number(process.argv[2]),expDb=process.argv[3];const LEGACY="ops_opensquadron-state",MIGRATING=".opensquadron-migrating",MIGRATED=".opensquadron-migrated",MIGRATED_TMP=".opensquadron-migrated.tmp",STAGING=".opensquadron-staging";const RESERVED=new Set([MIGRATING,MIGRATED,MIGRATED_TMP,STAGING]);function measure(root,skip){let f=0,b=0;function w(d,s){for(const e of fs.readdirSync(d,{withFileTypes:true})){if(s&&RESERVED.has(e.name))continue;const x=p.join(d,e.name);if(e.isDirectory())w(x,false);else{f++;b+=fs.lstatSync(x).size;}}}w(root,skip);let db="none";const dbp=p.join(root,"opensquadron.sqlite");if(fs.existsSync(dbp)&&fs.lstatSync(dbp).isFile()){db=crypto.createHash("sha256").update(fs.readFileSync(dbp)).digest("hex");}return{f,b,db};}const stageRoot=p.join("/to",STAGING);const st=measure(stageRoot,true);if(st.f!==expFiles||st.b!==expBytes||st.db!==expDb){console.error("staging mismatch "+JSON.stringify({expected:{f:expFiles,b:expBytes,db:expDb},actual:st}));process.exit(1);}for(const name of fs.readdirSync(stageRoot)){if(RESERVED.has(name))continue;fs.renameSync(p.join(stageRoot,name),p.join("/to",name));}fs.rmSync(stageRoot,{recursive:true,force:true});const fin=measure("/to",true);if(fin.f!==expFiles||fin.b!==expBytes||fin.db!==expDb){console.error("final mismatch "+JSON.stringify({expected:{f:expFiles,b:expBytes,db:expDb},actual:fin}));process.exit(1);}const uid=Number(process.argv[4]),gid=Number(process.argv[5]);const own=ownCheck("/to",uid,gid);if(own){console.error("ownership mismatch before completion marker: "+own);process.exit(1);}if(!ownProbe("/to",uid,gid)){console.error("server user cannot create and delete a file in the state directory");process.exit(1);}const tmpPath=p.join("/to",MIGRATED_TMP);const fd=fs.openSync(tmpPath,"w",0o600);try{fs.writeFileSync(fd,JSON.stringify({version:1,legacyVolume:LEGACY,files:fin.f,bytes:fin.b,dbSha256:fin.db})+"\n");fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(tmpPath,p.join("/to",MIGRATED));fs.rmSync(p.join("/to",MIGRATING),{force:true});console.log(fin.f+" "+fin.b+" "+fin.db);' \
    "$SRC_FILES" "$SRC_BYTES" "$SRC_DB_SHA" "$NODE_UID" "$NODE_GID"); then
    printf 'STATE-MIGRATION refused files=0 bytes=0\n'
    printf 'FAIL state migration verification or completion marker write failed for %s\n' "$NEW_VOLUME" >&2
    exit 1
  fi
  DST_FILES=""
  DST_BYTES=""
  DST_DB_SHA=""
  read -r DST_FILES DST_BYTES DST_DB_SHA <<<"$FINAL_OUT"
  if [ "$SRC_FILES" != "$DST_FILES" ] || [ "$SRC_BYTES" != "$DST_BYTES" ] || [ "$SRC_DB_SHA" != "$DST_DB_SHA" ]; then
    printf 'STATE-MIGRATION refused files=%s bytes=%s\n' "${DST_FILES:-0}" "${DST_BYTES:-0}"
    printf 'FAIL state migration verification mismatch: legacy files=%s bytes=%s db=%s, new files=%s bytes=%s db=%s\n' \
      "$SRC_FILES" "$SRC_BYTES" "$SRC_DB_SHA" "${DST_FILES:-unknown}" "${DST_BYTES:-unknown}" "${DST_DB_SHA:-unknown}" >&2
    exit 1
  fi
  printf 'STATE-MIGRATION copied files=%s bytes=%s\n' "$DST_FILES" "$DST_BYTES"
elif [ "$MIGRATION_DECISION" = "repair_ownership" ]; then
  # Complete volume (valid .opensquadron-migrated) whose root or contents the server user does not own, for
  # example a root-owned 0755 root left by an earlier migration: repair, re-verify, and only then start.
  if ! apply_state_ownership "$NODE_UID" "$NODE_GID"; then
    printf 'STATE-MIGRATION refused files=%s bytes=%s\n' "$MIGRATION_FILES" "$MIGRATION_BYTES"
    printf 'FAIL repairing owner and mode of %s for the server user failed\n' "$NEW_VOLUME" >&2
    exit 1
  fi
  REPAIR_OUT=""
  if ! REPAIR_OUT=$(verify_repaired_state "$NODE_UID" "$NODE_GID"); then
    printf 'STATE-MIGRATION refused files=%s bytes=%s\n' "$MIGRATION_FILES" "$MIGRATION_BYTES"
    printf 'FAIL verification after ownership repair of %s failed\n' "$NEW_VOLUME" >&2
    exit 1
  fi
  REPAIR_FILES=""
  REPAIR_BYTES=""
  read -r REPAIR_FILES REPAIR_BYTES _repair_db <<<"$REPAIR_OUT"
  printf 'STATE-MIGRATION ownership_repaired files=%s bytes=%s\n' "${REPAIR_FILES:-0}" "${REPAIR_BYTES:-0}"
else
  printf 'STATE-MIGRATION skipped files=%s bytes=%s\n' "$MIGRATION_FILES" "$MIGRATION_BYTES"
fi

# Remove a container left under an older Compose project name (such as "ops").
# A pinned switch stops only the exact container observed at assessment.
if [ "$CONTAINER_REMOVED" -eq 0 ] && migration_container_exists; then
  EXISTING_PROJECT=$(existing_container_project)
  if [ "$EXISTING_PROJECT" != "opensquadron-server" ]; then
    printf 'Removing container opensquadron-server from previous Compose project (%s)\n' "${EXISTING_PROJECT:-none}"
    docker stop "$MIGRATION_CONTAINER" >/dev/null 2>&1 || true
    remove_previous_container
  fi
fi

if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then
  release_start || exit 1
else
  "${UP_CMD[@]}"
fi

HEALTHY=0
i=0
while [ "$i" -lt "$WAIT_SECONDS" ]; do
  if "$HEALTH_SCRIPT" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  i=$((i + 1))
  sleep 1
done

if [ "$HEALTHY" -ne 1 ]; then
  "$HEALTH_SCRIPT" || true
  print_container_diagnostics
  exit 1
fi

if [ "$ACCESS_SOURCE" != "none" ]; then
  CF_ACCESS_CLIENT_ID="$ACCESS_ID" CF_ACCESS_CLIENT_SECRET="$ACCESS_SECRET" \
    "$HEALTH_SCRIPT" "${HEALTH_PUBLIC_ARGS[@]}" "${HOSTS[@]}"
else
  HEALTH_RC=0
  HEALTH_OUT=$("$HEALTH_SCRIPT" --allow-access-redirect "${HEALTH_PUBLIC_ARGS[@]}" "${HOSTS[@]}") || HEALTH_RC=$?
  printf '%s\n' "$HEALTH_OUT"
  if [ "$HEALTH_RC" -ne 0 ]; then
    exit "$HEALTH_RC"
  fi
  case "$HEALTH_OUT" in
    *=protected_not_checked*)
      printf 'INFO public host redirected to Cloudflare Access login without a token: protected, not checked (pass --access-env PATH to check through Access)\n'
      ;;
  esac
fi

if [ "${#RELEASE_ARGS[@]}" -gt 0 ]; then
  release_running || exit 1
  printf 'SERVER-DEPLOY PASS commit=%s image=%s container=%s\n' "$RELEASE_COMMIT" "$RELEASE_IMAGE" "$RELEASE_CONTAINER"
fi
