#!/usr/bin/env bash
# Starts a NAIS3 image under the same restrictions as the NAS deployment and checks that the
# server works there. CI runs it before pushing an image; on the NAS it checks a pulled image
# without touching the real data folders (it uses a new temporary directory and container).
#
#   deploy/smoke-test.sh <image>
#
# Environment (all optional):
#   SMOKE_UID / SMOKE_GID   uid:gid the container runs as and that owns the data folders
#                           (default 1026:100, the NAS user)
#   SMOKE_MEMORY            container memory limit (default 768m, compose's default)
#   SMOKE_NODE_OPTIONS      NODE_OPTIONS for the server (default --max-old-space-size=384)
#   SMOKE_WORK_DIR          parent of the temporary data folders (default: system temp)
#   EXPECT_VERSION          fail unless app:version reports this version
#
# Needs docker, curl and jq. sudo is used only to hand the temporary folders to SMOKE_UID when
# the current user is someone else (CI), and to remove them afterwards. It does not call
# NovelAI; nothing it does needs a token. It runs no docker system/prune commands.
set -Eeuo pipefail

IMAGE=${1:?usage: smoke-test.sh <image>}
RUN_UID=${SMOKE_UID:-1026}
RUN_GID=${SMOKE_GID:-100}
MEMORY=${SMOKE_MEMORY:-768m}
NODE_OPTIONS_VALUE=${SMOKE_NODE_OPTIONS:---max-old-space-size=384}
NAME="nais3-smoke-$$"
# The first entry is what the image's HEALTHCHECK sends as Host; 127.0.0.1 lets curl in
ALLOWED_HOSTS="nais.smoke.test,127.0.0.1"
STOP_TIMEOUT=10

for tool in docker curl jq; do
  command -v "$tool" >/dev/null || { echo "smoke-test: $tool is required" >&2; exit 2; }
done

# Runs a command as root when the folders belong to someone else (bash 4.3 safe with set -u)
as_owner() {
  if [ "$(id -u)" = "$RUN_UID" ] || [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi
}

WORK=$(mktemp -d "${SMOKE_WORK_DIR:-${TMPDIR:-/tmp}}/nais3-smoke.XXXXXX")
DATA="$WORK/data"
PICTURES="$WORK/pictures"
mkdir -p "$DATA" "$PICTURES"
as_owner chown "$RUN_UID:$RUN_GID" "$DATA" "$PICTURES"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  as_owner rm -rf "$WORK" || true
}
trap cleanup EXIT

passed=0
failed=0
pass() { passed=$((passed + 1)); echo "PASS  $*"; }
fail() { failed=$((failed + 1)); echo "FAIL  $*"; }
section() { echo; echo "== $*"; }
now() {
  local t
  t=$(date +%s.%N)
  # date without %N (BusyBox) prints it literally: fall back to whole seconds
  case $t in *N) echo "${t%%.*}" ;; *) echo "$t" ;; esac
}
elapsed() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.2f", b - a }'; }

BASE=''
refresh_base() {
  local mapping
  mapping=$(docker port "$NAME" 8080/tcp | head -n 1)
  BASE="http://127.0.0.1:${mapping##*:}"
}

# invoke <channel> [json]: sets BODY and STATUS (not run in a subshell, so both stay set)
BODY=''
STATUS=''
invoke() {
  local out
  out=$(curl -sS -m 60 -o - -w '\n%{http_code}' -X POST -H 'content-type: application/json' \
    --data-binary "${2:-}" "$BASE/api/invoke/$1") || out=$'\n000'
  STATUS=${out##*$'\n'}
  BODY=${out%$'\n'*}
}

# wait_ready <label>: /healthz 200 and Docker's own health check healthy
wait_ready() {
  local start code health state
  start=$(now)
  for _ in $(seq 1 480); do
    state=$(docker inspect -f '{{.State.Status}}' "$NAME")
    if [ "$state" != running ]; then
      echo "container is $state:"
      docker logs "$NAME" 2>&1 | tail -n 50
      return 1
    fi
    refresh_base
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "$BASE/healthz" || true)
    health=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$NAME")
    if [ "$code" = 200 ] && [ "$health" = healthy ]; then
      echo "$1: ready after $(elapsed "$start" "$(now)")s (healthz 200, docker health $health)"
      return 0
    fi
    sleep 0.25 2>/dev/null || sleep 1
  done
  echo "$1: not ready after 120s (healthz $code, docker health $health)"
  docker logs "$NAME" 2>&1 | tail -n 50
  return 1
}

section "image $IMAGE"
docker image inspect -f 'size {{.Size}} bytes, created {{.Created}}' "$IMAGE"

section "start (user $RUN_UID:$RUN_GID, read-only, tmpfs /tmp, cap-drop ALL, no-new-privileges, memory $MEMORY)"
# --health-interval / --health-start-interval only shorten the wait; the check itself is the image's HEALTHCHECK.
# Docker 25+ defaults start-interval to 5s during start-period even when --health-interval is 1s.
DOCKER_RUN_HELP=$(docker run --help 2>&1 || true)
HEALTH_START_ARGS=()
case "$DOCKER_RUN_HELP" in
  *--health-start-interval*) HEALTH_START_ARGS=(--health-start-interval 1s) ;;
esac
docker run -d --name "$NAME" \
  --user "$RUN_UID:$RUN_GID" \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  --cap-drop ALL --security-opt no-new-privileges \
  --memory "$MEMORY" \
  --health-interval 1s \
  "${HEALTH_START_ARGS[@]+"${HEALTH_START_ARGS[@]}"}" \
  -e NAIS_ALLOWED_HOSTS="$ALLOWED_HOSTS" \
  -e NODE_OPTIONS="$NODE_OPTIONS_VALUE" \
  -e TZ=UTC \
  -v "$DATA:/data" -v "$PICTURES:/data/pictures" \
  -p 127.0.0.1::8080 \
  "$IMAGE" >/dev/null
if ! wait_ready start; then
  echo "smoke-test: the server did not start"
  exit 1
fi
echo "base URL $BASE, node $(docker exec "$NAME" node -v), uid $(docker exec "$NAME" id -u):$(docker exec "$NAME" id -g)"

section "a. GET /healthz"
body=$(curl -sS -m 10 -w '\n%{http_code}' "$BASE/healthz")
echo "${body%$'\n'*}"
if [ "${body##*$'\n'}" = 200 ]; then pass "a /healthz 200"; else fail "a /healthz ${body##*$'\n'}"; fi

section "b. db:status, app:version, settings round trip"
invoke db:status; out=$BODY; echo "db:status $STATUS $out"
if [ "$STATUS" = 200 ] && jq -e '.result.version > 0 and .result.path == "/data/app/nais3.db"' <<<"$out" >/dev/null; then
  pass "b db:status"
else fail "b db:status"; fi
invoke app:version; out=$BODY; echo "app:version $STATUS $out"
version=$(jq -r '.result.version // empty' <<<"$out")
if [ -n "$version" ] && { [ -z "${EXPECT_VERSION:-}" ] || [ "$version" = "$EXPECT_VERSION" ]; }; then
  pass "b app:version $version"
else fail "b app:version '$version' (expected ${EXPECT_VERSION:-any})"; fi
token="smoke-$(date +%s)-$$"
invoke settings:set "{\"key\":\"smoke.check\",\"value\":\"$token\"}"; out=$BODY; echo "settings:set $STATUS $out"
invoke settings:get '{"key":"smoke.check"}'; out=$BODY; echo "settings:get $STATUS $out"
if [ "$(jq -r '.result.value' <<<"$out")" = "$token" ]; then pass "b settings round trip"; else fail "b settings round trip"; fi

section "c. tags:search and tokens:count (worker threads, resources/)"
invoke tags:search '{"query":"blue","limit":3}'; out=$BODY; echo "tags:search $STATUS $out"
if jq -e '.result.items | length > 0' <<<"$out" >/dev/null; then pass "c tags:search"; else fail "c tags:search"; fi
for model in nai-diffusion-5-full nai-diffusion-4-5-full; do
  invoke tokens:count "{\"texts\":[\"1girl, blue hair, smiling\"],\"model\":\"$model\"}"; out=$BODY
  echo "tokens:count $model $STATUS $out"
  if jq -e '.result.counts[0] > 0' <<<"$out" >/dev/null; then pass "c tokens:count $model"; else fail "c tokens:count $model"; fi
done

section "d. request checks"
json=(-H 'content-type: application/json')
code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -X POST "${json[@]}" -H 'origin: https://evil.example' "$BASE/api/invoke/db:status")
echo "POST from Origin https://evil.example -> $code"
if [ "$code" = 403 ]; then pass "d cross-origin POST 403"; else fail "d cross-origin POST $code"; fi
code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -X POST "${json[@]}" -H "origin: $BASE" "$BASE/api/invoke/db:status")
echo "POST from Origin $BASE -> $code"
if [ "$code" = 200 ]; then pass "d same-origin POST 200"; else fail "d same-origin POST $code"; fi
code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -H 'host: evil.example' "$BASE/healthz")
echo "GET /healthz with Host evil.example -> $code"
if [ "$code" = 403 ]; then pass "d unlisted Host 403"; else fail "d unlisted Host $code"; fi

section "e. web client"
page=$(curl -sS -m 10 -w '\n%{http_code}' "$BASE/")
csp=$(grep -o '<meta http-equiv="Content-Security-Policy"[^>]*>' <<<"${page%$'\n'*}" || true)
echo "GET / -> ${page##*$'\n'}; $csp"
if [ "${page##*$'\n'}" = 200 ] && [ -n "$csp" ]; then pass "e GET / 200 with CSP"; else fail "e GET /"; fi

section "f. persistence across a restart, data folder ownership"
char="smoke-$$"
invoke chars:create "{\"name\":\"$char\",\"folderId\":null}"; out=$BODY; echo "chars:create $STATUS $out"
if jq -e '.result.id > 0' <<<"$out" >/dev/null; then pass "f chars:create"; else fail "f chars:create"; fi
# A 16x16 RGB PNG; saving it writes into the pictures volume and makes a thumbnail with sharp
png='iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAABlElEQVR4nBWRURFEMQjEkFAJSKgEJFQCEiohEiqhEpCAhEpAAhLuHt87THYjIgxBhSmYsAQXtoBwhCuEkMITSmhBZDAGOpgDG6yBD/aAwRncQQxy8AY16IGIMhRVpmLKUlzZCspRrhJKKk8ppRWRyZjoZE5ssiY+2RMmZ3InMcnJm9SkJyLGMNSYhhnLcGMbGMe4RhhpPKOMNkQWY6GLubDFWvhiL1icxV3EIhdvUYteiDjDUWc65izHne3gHOc64aTznHLaEdmMjW7mxjZr45u9YXM2dxOb3LxNbXoj8g2IfiWxDwT/wt8duBCQ8KCg/3rkMA56mAc7rIMf9vni53APccjDO9Shz9/DZVz0Mi92WRe/7Ps9P5d7iUte3qUuff8eghFoMAMLVuDBjg/lBDeIIIMXVNDx95CMRJOZWLIST3Z+4Ce5SSSZvKSSzr+Hx3joYz7ssR7+2O+reR73EY98vEc9+v09FKPQYhZWrMKLXd8op7hFFFm8ooquv4dmNNrMxprVeLP7m/A0t4kmm9dU080PiAJwEDqK72wAAAAASUVORK5CYII='
invoke images:saveLocal "{\"base64\":\"$png\",\"kind\":\"mosaic\"}"; out=$BODY; echo "images:saveLocal $STATUS $out"
image_path=$(jq -r '.result.filePath // empty' <<<"$out")
if [[ "$image_path" == /data/pictures/NAIS3/* ]]; then pass "f images:saveLocal"; else fail "f images:saveLocal"; fi

restart_start=$(now)
docker restart -t "$STOP_TIMEOUT" "$NAME" >/dev/null
echo "docker restart took $(elapsed "$restart_start" "$(now)")s"
if wait_ready restart; then pass "f restart"; else fail "f restart"; fi
invoke chars:list; out=$BODY; echo "chars:list $STATUS $(jq -c '[.result.items[] | {id, name}]' <<<"$out" 2>/dev/null || echo "$out")"
if jq -e --arg name "$char" '[.result.items[] | select(.name == $name)] | length == 1' <<<"$out" >/dev/null; then
  pass "f character kept after restart"
else fail "f character kept after restart"; fi
invoke images:readForSource "{\"filePath\":\"$image_path\"}"; out=$BODY
echo "images:readForSource $STATUS $(jq -c '.result | {width, height, error}' <<<"$out" 2>/dev/null || echo "$out")"
if jq -e '.result.width == 16 and .result.height == 16' <<<"$out" >/dev/null; then
  pass "f saved image readable after restart"
else fail "f saved image readable after restart"; fi
db_owner=$(as_owner stat -c '%u:%g %a %n' "$DATA/app/nais3.db" 2>&1 || true)
echo "host: $db_owner"
if [[ "$db_owner" == "$RUN_UID:"* ]]; then pass "f app/nais3.db owned by $RUN_UID"; else fail "f app/nais3.db owner"; fi
picture=${image_path#/data/pictures/}
picture_owner=$(as_owner stat -c '%u:%g %a %n' "$PICTURES/$picture" 2>&1 || true)
echo "host: $picture_owner"
if [[ "$picture_owner" == "$RUN_UID:"* ]]; then pass "f picture owned by $RUN_UID"; else fail "f picture owner"; fi

section "h. native modules in the server process, memory"
# /proc/1/maps lists the shared objects PID 1 (the server) has loaded
maps=$(docker exec "$NAME" sh -c 'grep -oE "/[^ ]*\.(node|so[.0-9]*)$" /proc/1/maps | sort -u | grep -E "sharp|vips|sqlite" || true')
echo "$maps"
if grep -qE '@img/sharp-linux-x64/lib/sharp-linux-x64[^/]*\.node' <<<"$maps" && grep -q 'libvips-cpp' <<<"$maps"; then
  pass "h sharp loaded natively (sharp-linux-x64.node, libvips-cpp)"
else fail "h sharp native build not loaded"; fi
if grep -q 'better-sqlite3/prebuilds/linux-x64.node' <<<"$maps"; then
  pass "h better-sqlite3 N-API prebuild loaded"
else fail "h better-sqlite3 binary"; fi
if docker exec "$NAME" test -e /app/node_modules/@img/sharp-wasm32; then
  fail "h image contains @img/sharp-wasm32"
else pass "h no WebAssembly sharp in the image"; fi
docker exec "$NAME" grep -E '^(VmRSS|VmHWM|Threads)' /proc/1/status | tr -s '[:blank:]' ' ' | paste -sd ',' | sed 's/^/server process: /'
docker stats --no-stream --format 'docker stats: mem {{.MemUsage}} ({{.MemPerc}}), cpu {{.CPUPerc}}, pids {{.PIDs}}' "$NAME"

section "g. docker stop"
stop_start=$(now)
docker stop -t "$STOP_TIMEOUT" "$NAME" >/dev/null
stop_seconds=$(elapsed "$stop_start" "$(now)")
exit_code=$(docker inspect -f '{{.State.ExitCode}}' "$NAME")
oom=$(docker inspect -f '{{.State.OOMKilled}}' "$NAME")
echo "docker stop took ${stop_seconds}s, exit code $exit_code, OOMKilled $oom"
if awk -v s="$stop_seconds" -v t="$STOP_TIMEOUT" 'BEGIN { exit !(s < t - 1) }' && [ "$exit_code" = 0 ]; then
  pass "g graceful stop (${stop_seconds}s, exit 0)"
else fail "g stop (${stop_seconds}s, exit $exit_code)"; fi
if [ "$oom" = false ]; then pass "g not OOM-killed"; else fail "g OOM-killed"; fi
# SQLite removes the WAL file when the last connection closes cleanly
echo "host: $(as_owner ls "$DATA/app" | tr '\n' ' ')"
if as_owner test -e "$DATA/app/nais3.db-wal"; then
  fail "g database not closed on stop (nais3.db-wal left)"
else pass "g database closed on stop (no nais3.db-wal)"; fi

echo
echo "-- container log --"
logs=$(docker logs "$NAME" 2>&1)
echo "$logs"
echo "-- end of log --"
problems=$(grep -Ei 'error|exception|critical|fatal|unhandled|warn' <<<"$logs" || true)
if [ -z "$problems" ]; then pass "g log has no errors or warnings"; else fail "g log has errors or warnings"; fi

echo
echo "smoke-test: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
