#!/usr/bin/env bash
# Copied under four different names in the temporary PATH of release.test.ts.
set -euo pipefail
[[ "$PATH" == "$HOME/bin" && "$0" == "$PATH/"* ]] || exit 97
event() { printf '%s\n' "$*" >>"$HOME/events"; }
unexpected() { event "unexpected ${0##*/} $1"; exit 98; }
trap 'unexpected "$1"' ERR
case "${0##*/}" in
  git)
    case "$*" in
      *"rev-parse --show-toplevel") echo "$ROOT" ;;
      *"rev-parse --short HEAD") echo "${CANDIDATE:0:8}" ;;
      *"rev-parse --verify HEAD") echo "$CANDIDATE" ;;
      *"rev-parse --verify $CANDIDATE^{tree}") echo "$TREE" ;;
      *"rev-parse --verify $PREVIOUS^{tree}") echo "$OLD_TREE" ;;
      *"status --porcelain "*) if [[ "$FAULT" == dirty ]]; then echo ' M changed'; fi ;;
      *) unexpected git ;;
    esac
    exit 0 ;;
  df) printf 'fs\nlocal 1 1 41943040 0 /tmp\n'; exit 0 ;;
  curl)
    event probe
    case "${!#}" in
      */healthz) printf 'ok\n200' ;;
      */v1/health)
        if [[ "$FAULT" == health ]]; then exit 7; fi
        printf '{"version":"1","slot":42,"providers":[]}'
        if [[ "$*" == *redirect_url* ]]; then printf '\n'; fi
        printf '\n200' ;;
      */assets/nonexistent.js) echo 404 ;;
      */assets/a.js) printf 'HTTP/1.1 200 OK\ncache-control: immutable\n' ;;
      */|*/settings)
        printf 'HTTP/1.1 200 OK\ncache-control: no-cache\n'
        for header in content-security-policy x-content-type-options referrer-policy permissions-policy cross-origin-opener-policy; do
          echo "$header: value"
        done
        echo '<div id="root"><script src="/assets/a.js"></script></div>' ;;
      *) unexpected probe ;;
    esac
    exit 0 ;;
  docker) ;;
  *) unexpected tool ;;
esac

# Each command is local to this test directory. No daemon or service exists.
case "$1 $2" in
  'compose version') exit 0 ;;
  'compose '*)
    if [[ "$FAULT" == checkout ]]; then
      case " $* " in
        *' build '*) event build ;;
        *' up -d '*) event up ;;
        *) unexpected checkout ;;
      esac
      exit 0
    fi
    [[ "$*" == "compose --env-file /dev/null -p opensquadron-$SERVICE -f $ROOT/apps/$SERVICE/ops/compose.yml -f - "* ]]
    input=$(cat)
    [[ "$input" == "$(printf 'services:\n  %s:\n    image: "%s"\n    pull_policy: never' "$SERVICE" "$SELECTED")" ]]
    if [[ "$SERVICE" == server ]]; then
      [[ "$OPENSQUADRON_ENV_FILE" == "$HOME/test.env" && "$OPENSQUADRON_PORT" == 27461 ]]
    fi
    case "$*" in
      *' config --images')
        event config
        if [[ "$FAULT" == compose ]]; then echo alias:local; else echo "$SELECTED"; fi ;;
      *" up --no-build --pull never --no-start --force-recreate --no-deps $SERVICE")
        event "create $SELECTED"
        echo "$CANARY" >&2
        if [[ "$FAULT" == create ]]; then exit 7; fi
        touch "$HOME/created" ;;
      *) unexpected compose ;;
    esac ;;
  'image inspect')
    if [[ "$FAULT" == checkout ]]; then echo "$SELECTED"; exit 0; fi
    [[ "$3" == -f && "$4" == '{{.Id}}' && ( "$5" == "$SELECTED" || "$5" == "$FALLBACK" ) ]]
    event "image $5"
    if [[ "$FAULT" == missing || ( "$FAULT" == fallback && "$5" == "$FALLBACK" ) ]]; then exit 1; fi
    if [[ "$FAULT" == lost-fallback && "$5" == "$FALLBACK" && -e "$HOME/started" ]]; then exit 1; fi
    if [[ "$FAULT" == wrong-image ]] || { [[ "$FAULT" == changed ]] && grep -q '^config' "$HOME/events"; }; then
      echo "$OTHER"
    else
      echo "$5"
    fi ;;
  'container ls'|'container inspect')
    if [[ "$2" == inspect && "$3" == opensquadron-server ]]; then exit 0; fi
    if [[ "$2" == inspect && "$4" == *com.docker.compose.project* ]]; then
      if [[ "$FAULT" == legacy* ]]; then echo ops; else echo opensquadron-server; fi
      exit 0
    fi
    if [[ "$2" == inspect && "$4" == '{{.State.Status}} {{.RestartCount}} {{.State.ExitCode}}' ]]; then
      event diagnostics
      echo 'running 0 0'
      exit 0
    fi
    id=$OLD_ID image=$ACTIVE state=running
    if [[ -e "$HOME/stopped" ]]; then
      state=exited
      if [[ "$FAULT" == legacy-swapped ]]; then id=$NEW_ID; fi
    fi
    if [[ "$image" == "-" || -e "$HOME/removed" ]]; then state=absent; fi
    if [[ "$FAULT" == stopped ]]; then state=exited; image=$SELECTED; fi
    if [[ "$FAULT" == alien-stopped ]]; then state=exited; image=$OTHER; fi
    if [[ "$FAULT" == swapped ]] && grep -q '^inspect running' "$HOME/events"; then id=$NEW_ID; fi
    if [[ "$FAULT" == foreign ]]; then image=$OTHER; fi
    if [[ -e "$HOME/created" ]]; then
      id=$NEW_ID image=$SELECTED state=created
      if [[ "$FAULT" == staged ]]; then image=$OTHER; fi
      if [[ -e "$HOME/started" ]]; then
        state=running
        if [[ "$FAULT" == running ]]; then image=$OTHER; fi
        if [[ "$FAULT" == drift ]] && grep -q '^probe' "$HOME/events"; then id=$OLD_ID; fi
      fi
    fi
    if [[ "$2" == ls ]]; then
      [[ "$*" == "container ls --all --no-trunc --quiet --filter name=^/opensquadron-$SERVICE$" ]]
      if [[ "$FAULT" == inaccessible ]]; then exit 1; fi
      if [[ "$state" != absent ]]; then echo "$id"; fi
    else
      [[ "$4" == '{{.Id}} {{.Image}} {{.State.Status}}' && "$5" == "opensquadron-$SERVICE" ]]
      event "inspect $state $image"
      echo "$id $image $state"
    fi ;;
  'start '*)
    [[ "$2" == "$NEW_ID" && -e "$HOME/created" ]]
    event start
    touch "$HOME/started" ;;
  'volume inspect')
    [[ "$SERVICE" == server ]]
    if [[ "$4" == '{{.Mountpoint}}' ]]; then exit 1; fi
    if [[ "$FAULT" == lost-volume || ( "$5" == ops_opensquadron-state && "$VOLUME" == absent ) ]]; then
      echo 'no such volume' >&2; exit 1
    fi
    echo "$5" ;;
  'run '*)
    [[ "$SERVICE" == server && "$*" == *' --network=none --pull=never '* && "$*" == *" $SELECTED "* ]]
    if [[ "$*" == *":rw "* ]]; then
      event "write $SELECTED"
      if [[ "$*" == *'expFiles=Number'* || "$FAULT" == repair ]]; then echo '2 20 fixture'; fi
    elif [[ "$*" == *' --user node '* ]]; then
      event "uid $SELECTED"
      echo '1000 1000'
    else
      event "read $SELECTED"
      case "$*" in
        *'ops_opensquadron-state:/data:ro'*) echo '2 20 fixture unmarked 1000:1000:1' ;;
        *)
          if [[ "$VOLUME" == copy ]]; then echo '0 0 none empty 1000:1000:1'
          elif [[ "$FAULT" == repair ]]; then echo '2 20 fixture migrated 1001:1001:1'
          else echo "2 20 fixture $VOLUME 1000:1000:1"
          fi ;;
      esac
    fi ;;
  'stop '*) [[ "$2" == "$OLD_ID" ]]; event stop; touch "$HOME/stopped" ;;
  'rm opensquadron-server') [[ -e "$HOME/stopped" ]]; event remove; touch "$HOME/removed" ;;
  *) unexpected docker ;;
esac
