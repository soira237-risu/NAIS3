#!/usr/bin/env bash
# Deploys or updates NAIS3 on the NAS with docker-compose.yml and .env from this folder:
# checks .env, prepares the data folders, pulls the image, recreates the container and waits
# until it reports healthy.
#
#   sudo ./nas-deploy.sh          deploy NAIS3_TAG from .env (normally `latest`)
#   sudo ./nas-deploy.sh <sha>    deploy that commit's image instead, for this run only
#
# Rolling back: run it with the SHA of the last good `web` commit (the tags are listed under the
# repository's Packages page, and `docker inspect nais3` shows the running revision label).
# To stay on that version across later runs and restarts by compose, also set NAIS3_TAG=<sha>
# in .env; set it back to `latest` to follow updates again. The database keeps its own
# snapshots in <data>/app/backups and upgrade-backups if a newer version migrated it.
#
# Old images are left in place so a rollback does not need a download. Remove one with
# `docker image rm <id>` when it is no longer needed. Do not run `docker system df` or
# `docker system prune` on a NAS with little memory: they have taken the Docker daemon down.
set -Eeuo pipefail

cd "$(dirname "$0")"
CONTAINER=nais3
HEALTH_TIMEOUT=180

die() { echo "nas-deploy: $*" >&2; exit 1; }
info() { echo "nas-deploy: $*"; }

command -v docker >/dev/null || die 'docker is not installed or not on PATH'
docker compose version >/dev/null 2>&1 || die 'docker compose (v2) is required'
docker info >/dev/null 2>&1 || die 'cannot reach the Docker daemon (run with sudo?)'

[ -f docker-compose.yml ] || die "docker-compose.yml not found in $(pwd)"
[ -f .env ] || die '.env not found: copy .env.example to .env and fill it in'

# Last KEY=value in .env, without surrounding quotes (what compose reads)
env_value() {
  local line
  line=$(grep -E "^[[:space:]]*$1=" .env | tail -n 1 || true)
  line=${line#*=}
  line=${line%$'\r'}
  line=${line#[\"\']}
  line=${line%[\"\']}
  printf '%s' "$line"
}

data_dir=$(env_value NAIS3_DATA_DIR)
pictures_dir=$(env_value NAIS3_PICTURES_DIR)
puid=$(env_value PUID); puid=${puid:-1026}
pgid=$(env_value PGID); pgid=${pgid:-100}
port=$(env_value NAIS3_HOST_PORT); port=${port:-8585}
mem_limit=$(env_value NAIS3_MEM_LIMIT); mem_limit=${mem_limit:-768m}
secret=$(env_value NAIS_SECRET_KEY)
allowed_hosts=$(env_value NAIS_ALLOWED_HOSTS)

[ -n "$data_dir" ] || die 'set NAIS3_DATA_DIR in .env'
[ -n "$pictures_dir" ] || die 'set NAIS3_PICTURES_DIR in .env'
[[ "$data_dir" == /* && "$pictures_dir" == /* ]] || die 'data folders must be absolute paths'
[ "$data_dir" != "$pictures_dir" ] || die 'NAIS3_DATA_DIR and NAIS3_PICTURES_DIR must differ'

if [ -n "$secret" ] && [ -n "$(find .env -perm /o+r 2>/dev/null)" ]; then
  info 'warning: .env holds NAIS_SECRET_KEY and is readable by every user; run chmod 600 .env'
fi
[ -n "$allowed_hosts" ] || info 'note: NAIS_ALLOWED_HOSTS is empty, so any Host header is accepted'

# Data folders: create missing ones for PUID:PGID; never change the owner of an existing folder
prepare_dir() {
  local dir=$1 owner
  if [ ! -d "$dir" ]; then
    info "creating $dir"
    mkdir -p "$dir"
    if [ "$(id -u)" = 0 ]; then chown "$puid:$pgid" "$dir"; fi
  fi
  owner=$(stat -c '%u' "$dir")
  if [ "$owner" != "$puid" ]; then
    die "$dir belongs to uid $owner, but the container runs as $puid (PUID). Fix the owner (chown $puid:$pgid \"$dir\") or PUID in .env."
  fi
  info "$dir: owner $(stat -c '%u:%g, mode %a' "$dir")"
}
prepare_dir "$data_dir"
prepare_dir "$pictures_dir"

if [ $# -gt 0 ]; then
  export NAIS3_TAG=$1
  info "deploying tag $NAIS3_TAG for this run (.env says $(env_value NAIS3_TAG))"
fi

previous=$(docker inspect -f '{{.Config.Image}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$CONTAINER" 2>/dev/null || true)
[ -z "$previous" ] || info "running before: $previous"

info 'pulling the image'
docker compose pull
info 'starting the container'
docker compose up -d

info "waiting up to ${HEALTH_TIMEOUT}s for the health check"
status=''
for _ in $(seq 1 "$((HEALTH_TIMEOUT / 3))"); do
  state=$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null || echo missing)
  status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CONTAINER" 2>/dev/null || true)
  if [ "$status" = healthy ]; then break; fi
  if [ "$state" != running ] && [ "$state" != restarting ]; then status=$state; break; fi
  sleep 3
done

echo
docker inspect -f 'image:    {{.Config.Image}}
revision: {{index .Config.Labels "org.opencontainers.image.revision"}}
state:    {{.State.Status}}, health {{if .State.Health}}{{.State.Health.Status}}{{end}}, restarts {{.RestartCount}}' "$CONTAINER" || true
docker stats --no-stream --format 'memory:   {{.MemUsage}} ({{.MemPerc}}), limit set in .env: '"$mem_limit" "$CONTAINER" || true

if [ "$status" != healthy ]; then
  echo
  echo '-- last log lines --'
  docker logs --tail 40 "$CONTAINER" 2>&1 || true
  die "the container is not healthy ($status). Roll back with: sudo ./nas-deploy.sh <previous sha>"
fi

echo
info "NAIS3 is up on http://127.0.0.1:$port (this NAS only)."
info "Other devices: tailscale serve --bg --https=<port> http://127.0.0.1:$port"
