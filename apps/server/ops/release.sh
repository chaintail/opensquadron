# Sourced by both deploy scripts only for --release. The Compose definition
# keeps the normal network, volumes and hardening. No tag is created or moved.
release_compose() {
  printf 'services:\n  %s:\n    image: "%s"\n    pull_policy: never\n' "$RELEASE_SERVICE" "$RELEASE_IMAGE" |
    docker compose --env-file /dev/null -p "$PROJECT_NAME" -f "$COMPOSE_FILE" -f - "$@" 2>/dev/null
}

release_local() {
  local found
  found=$(docker image inspect -f '{{.Id}}' "$1" 2>/dev/null) && [[ "$found" == "$1" ]]
}

release_images() {
  release_local "$RELEASE_IMAGE" && { [[ "$RELEASE_FALLBACK" == "$RELEASE_IMAGE" ]] || release_local "$RELEASE_FALLBACK"; }
}

# Inspect by fixed name. A failed inspection is never proof of absence.
release_observe() {
  local listed observed
  listed=$(docker container ls --all --no-trunc --quiet --filter "name=^/$CONTAINER_NAME$" 2>/dev/null) || return 1
  if [[ -z "$listed" ]]; then
    OBS_ID=- OBS_IMAGE=- OBS_STATE=absent
    return 0
  fi
  [[ "$listed" =~ ^[a-f0-9]{64}$ ]] || return 1
  observed=$(docker container inspect -f '{{.Id}} {{.Image}} {{.State.Status}}' "$CONTAINER_NAME" 2>/dev/null) || return 1
  [[ "$observed" =~ ^($listed)\ (sha256:[a-f0-9]{64})\ ([a-z]+)$ ]] || return 1
  OBS_ID=${BASH_REMATCH[1]} OBS_IMAGE=${BASH_REMATCH[2]} OBS_STATE=${BASH_REMATCH[3]}
}

release_prepare() {
  RELEASE_SERVICE=$1
  local fields active candidate rendered
  fields=$(node "$REPO_ROOT/apps/server/ops/release-plan.ts" "$@") || return 1
  read -r RELEASE_COMMIT RELEASE_IMAGE active RELEASE_FALLBACK candidate <<<"$fields"
  if [[ ! "$RELEASE_COMMIT" =~ ^[a-f0-9]{40}$ || ! "$RELEASE_IMAGE" =~ ^sha256:[a-f0-9]{64}$ ]] ||
      ! release_images; then
    printf 'FAIL selected or fallback image unavailable by full local ID\n' >&2
    return 1
  fi
  if ! rendered=$(release_compose config --images) || [[ "$rendered" != "$RELEASE_IMAGE" ]]; then
    printf 'FAIL Compose did not preserve the selected image ID\n' >&2
    return 1
  fi
  if ! release_observe; then
    printf 'FAIL cannot establish current container identity\n' >&2
    return 1
  fi
  if [[ "$active" == "-" ]]; then
    if [[ "$OBS_STATE" != absent ]] && {
      [[ ! "$OBS_STATE" =~ ^(created|exited|dead)$ ]] || [[ "$OBS_IMAGE" != "$RELEASE_FALLBACK" && "$OBS_IMAGE" != "$candidate" ]];
    }; then
      printf 'FAIL stopped service does not match a known release\n' >&2
      return 1
    fi
  elif [[ "$OBS_STATE" != running || "$OBS_IMAGE" != "$active" ]]; then
    printf 'FAIL current container differs from inventory\n' >&2
    return 1
  fi
  RELEASE_BEFORE=$OBS_ID
  IMAGE_PLAN="Use verified local image $RELEASE_IMAGE ($5, commit $RELEASE_COMMIT)."
  START_PLAN="Compose up --no-build --pull never --no-start. Check the created image, start by container ID and verify again after health."
}

release_running() {
  if ! release_images || ! release_observe || [[ "$OBS_ID" != "$RELEASE_CONTAINER" || "$OBS_IMAGE" != "$RELEASE_IMAGE" || "$OBS_STATE" != running ]]; then
    printf 'FAIL running container, image or retained fallback differs from the verified release\n' >&2
    return 1
  fi
}

release_unchanged() {
  if ! release_images || ! release_observe || [[ "$OBS_ID" != "$RELEASE_BEFORE" ]]; then
    printf 'FAIL local image or current container changed before replacement\n' >&2
    return 1
  fi
}

release_start() {
  release_unchanged || return 1
  # Compose treats an image field as a reference. Even when config preserves
  # its spelling, prove the daemon resolved it to the expected ID before start.
  if ! release_compose up --no-build --pull never --no-start --force-recreate --no-deps "$RELEASE_SERVICE" >/dev/null ||
      ! release_observe || [[ "$OBS_ID" == "$RELEASE_BEFORE" || "$OBS_IMAGE" != "$RELEASE_IMAGE" || "$OBS_STATE" != created ]]; then
    printf 'FAIL could not create a matching stopped container. Check the release and current state.\n' >&2
    return 1
  fi
  RELEASE_CONTAINER=$OBS_ID
  if ! docker start "$RELEASE_CONTAINER" >/dev/null 2>&1; then
    printf 'FAIL could not start the verified container\n' >&2
    return 1
  fi
  release_running
}
