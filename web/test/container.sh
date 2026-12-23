#!/usr/bin/env bash
# Builds the BabySmash web image, runs it under web/compose.yaml's
# restrictions on a free localhost port, and checks the HTTP surface and the
# container hardening. Cleans up only what it creates.
#
# Usage:
#   web/test/container.sh               # full build (needs `npm run web:build`)
#   web/test/container.sh --dist DIR    # skip the Node stage, serve DIR instead
#   --require-pwa                       # fail (not skip) if sw.js, the manifest
#                                       # or icons/ are missing
#
# Needs: docker (with buildx/BuildKit and compose v2), curl, python3.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DIST=""
REQUIRE_PWA=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dist) DIST="$(cd "$2" && pwd)"; shift 2 ;;
    --require-pwa) REQUIRE_PWA=1; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

RUN_ID="$$-$(date +%s)"
PROJECT="babysmash-web-test-${RUN_ID}"
IMAGE="babysmash-web:test-${RUN_ID}"
PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
BASE="http://127.0.0.1:${PORT}"
EMPTY_NAME="babysmash-web-test-empty-${RUN_ID}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/babysmash-web-test.XXXXXX")"

export BABYSMASH_IMAGE="$IMAGE" BABYSMASH_PORT="$PORT"
compose() { docker compose -p "$PROJECT" -f "$ROOT/web/compose.yaml" "$@"; }

cleanup() {
  status=$?
  if [ $status -ne 0 ] && [ -n "${CID:-}" ]; then
    echo "--- container logs ---" >&2
    docker logs "$CID" 2>&1 | tail -n 30 >&2 || true
  fi
  docker rm -f "$EMPTY_NAME" >/dev/null 2>&1 || true
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
  rm -rf "$TMP"
  exit $status
}
trap cleanup EXIT

PASS=0; FAIL=0
ok()   { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad()  { FAIL=$((FAIL + 1)); echo "FAIL - $1" >&2; }
skip() { if [ "$REQUIRE_PWA" = 1 ]; then bad "$1 (required by --require-pwa)"; else echo "skip - $1"; fi; }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected '$3', got '$2')"; fi; }

# --- build context: .dockerignore keeps secrets and container files out -------
# Builds a FROM-scratch probe over a planted tree with the real .dockerignore
# and exports the context it received. No image is created.
probe="$TMP/ctx"
for f in package.json package-lock.json tsconfig.json src/lib/a.ts src/app.css \
         static/favicon.png static/other.png README.md src-tauri/x.rs node_modules/x/y.js \
         src-tauri/tauri.conf.json \
         web/app.js web/new-source.js web/sw.js web/manifest.webmanifest web/icons/i.png \
         web/nginx.conf web/Dockerfile web/compose.yaml web/extra.conf web/test/x.sh \
         web/.env web/.env.local web/sub/.npmrc web/.git/config web/tls.key web/cert.pem \
         web/store.p12 web/node_modules/x/y.js .env; do
  mkdir -p "$probe/$(dirname "$f")"; echo x > "$probe/$f"
done
cp "$ROOT/.dockerignore" "$probe/.dockerignore"
printf 'FROM scratch\nCOPY . /\n' | docker build -q -o "type=local,dest=$TMP/ctxout" -f - "$probe" >/dev/null
for f in package.json package-lock.json tsconfig.json src/lib/a.ts src/app.css static/favicon.png \
         web/app.js web/new-source.js web/sw.js web/manifest.webmanifest web/icons/i.png web/nginx.conf src-tauri/tauri.conf.json; do
  if [ -f "$TMP/ctxout/$f" ]; then ok "build context includes $f"; else bad "build context drops $f"; fi
done
for f in static/other.png README.md src-tauri/x.rs node_modules/x/y.js web/Dockerfile web/compose.yaml \
         web/extra.conf web/test/x.sh web/.env web/.env.local web/sub/.npmrc web/.git/config web/tls.key \
         web/cert.pem web/store.p12 web/node_modules/x/y.js .env; do
  if [ -e "$TMP/ctxout/$f" ]; then bad "build context leaks $f"; else ok "build context excludes $f"; fi
done

# --- build and start --------------------------------------------------------
echo "# building $IMAGE"
build_args=(-f "$ROOT/web/Dockerfile" -t "$IMAGE")
[ -n "$DIST" ] && build_args+=(--build-context "dist=$DIST")
docker build -q "${build_args[@]}" "$ROOT" >/dev/null

echo "# starting $PROJECT on 127.0.0.1:$PORT"
compose up -d --no-build >"$TMP/compose.log" 2>&1 || { cat "$TMP/compose.log" >&2; exit 1; }
CID="$(compose ps -q web)"

for _ in $(seq 1 30); do
  health="$(docker inspect -f '{{.State.Health.Status}}' "$CID")"
  [ "$health" = "healthy" ] && break
  sleep 1
done
check "container becomes healthy" "$health" "healthy"

# --- HTTP helpers -----------------------------------------------------------
# fetch METHOD PATH [extra curl args] -> writes headers to $TMP/h, prints status
fetch() {
  local method="$1" path="$2"; shift 2
  local m=(-X "$method"); [ "$method" = "HEAD" ] && m=(-I)
  curl -sS -o /dev/null -D "$TMP/h" -w '%{http_code}' "${m[@]}" "$@" "$BASE$path"
}
hdr() { grep -i "^$1:" "$TMP/h" | head -n 1 | cut -d: -f2- | sed 's/^ *//; s/\r$//'; }
hcount() { grep -ci "^$1:" "$TMP/h" || true; }

CSP="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

security_headers() {
  local ctx="$1"
  check "$ctx: CSP" "$(hdr Content-Security-Policy)" "$CSP"
  check "$ctx: nosniff" "$(hdr X-Content-Type-Options)" "nosniff"
  check "$ctx: X-Frame-Options" "$(hdr X-Frame-Options)" "DENY"
  check "$ctx: Referrer-Policy" "$(hdr Referrer-Policy)" "no-referrer"
  check "$ctx: COOP" "$(hdr Cross-Origin-Opener-Policy)" "same-origin"
  check "$ctx: CORP" "$(hdr Cross-Origin-Resource-Policy)" "same-origin"
  local pp; pp="$(hdr Permissions-Policy)"
  for want in "fullscreen=(self)" "screen-wake-lock=(self)" "camera=()" "microphone=()" \
              "geolocation=()" "payment=()" "usb=()"; do
    case "$pp" in *"$want"*) ok "$ctx: Permissions-Policy has $want" ;;
                  *) bad "$ctx: Permissions-Policy missing $want (got '$pp')" ;; esac
  done
  check "$ctx: Server has no version" "$(hdr Server)" "nginx"
  check "$ctx: no HSTS" "$(hcount Strict-Transport-Security)" "0"
  for h in Content-Security-Policy X-Content-Type-Options X-Frame-Options Referrer-Policy \
           Cross-Origin-Opener-Policy Cross-Origin-Resource-Policy Permissions-Policy Cache-Control; do
    check "$ctx: exactly one $h" "$(hcount "$h")" "1"
  done
}

# --- status codes and headers -----------------------------------------------
check "GET / -> 200" "$(fetch GET /)" "200"
security_headers "200 /"
check "GET / content-type" "$(hdr Content-Type)" "text/html; charset=utf-8"
check "GET / cache" "$(hdr Cache-Control)" "no-cache"
check "GET / no Allow header" "$(hcount Allow)" "0"

check "HEAD / -> 200" "$(fetch HEAD /)" "200"
check "GET /index.html -> 200" "$(fetch GET /index.html)" "200"
check "GET /index.html cache" "$(hdr Cache-Control)" "no-cache"

check "GET /missing -> 404" "$(fetch GET /does-not-exist)" "404"
security_headers "404"
check "404 cache" "$(hdr Cache-Control)" "no-store"

check "POST / -> 405" "$(fetch POST / --data x)" "405"
security_headers "405"
check "405 Allow" "$(hdr Allow)" "GET, HEAD"
check "405 cache" "$(hdr Cache-Control)" "no-store"
for m in PUT DELETE PATCH OPTIONS TRACE PROPFIND FOO; do
  check "$m / -> 405" "$(fetch "$m" /)" "405"
done
check "POST /missing -> 405" "$(fetch POST /does-not-exist --data x)" "405"

check "/healthz -> 200" "$(fetch GET /healthz)" "200"
check "/healthz cache" "$(hdr Cache-Control)" "no-store"

for p in /.env /.git/config /.git/ /.well-known/x /assets/.hidden; do
  check "dotfile $p -> 404" "$(fetch GET "$p")" "404"
done
for p in /assets /assets/ /icons/ /web/nginx.conf /etc/passwd /etc/nginx/nginx.conf; do
  check "no listing or out-of-root file $p -> 404" "$(fetch GET "$p")" "404"
done
for p in /../etc/passwd /%2e%2e/etc/passwd /assets/../../etc/passwd; do
  code="$(fetch GET "$p" --path-as-is)"
  case "$code" in 400|404) ok "traversal $p rejected ($code)";; *) bad "traversal $p -> $code";; esac
done
check "SPA fallback off: /some/route -> 404" "$(fetch GET /some/route)" "404"
code="$(fetch GET / -H "X-Big: $(head -c 16000 /dev/zero | tr '\0' a)")"
case "$code" in 4??) ok "oversized header rejected ($code)";; *) bad "oversized header -> $code";; esac
security_headers "oversized header $code"

# Error responses nginx generates itself still carry every header.
check "traversal -> 400" "$(fetch GET /../etc/passwd --path-as-is)" "400"
security_headers "400"
check "400 cache" "$(hdr Cache-Control)" "no-store"
check "GET with large body -> 413" "$(fetch GET / -H 'Content-Type: text/plain' --data-binary "$(head -c 4096 /dev/zero | tr '\0' a)" -X GET)" "413"
security_headers "413"
check "long URI -> 414" "$(fetch GET "/$(head -c 10000 /dev/zero | tr '\0' a)")" "414"
security_headers "414"

# Range is ignored (max_ranges 0): never 206 or 416.
check "Range past EOF -> 200" "$(fetch GET /index.html -H 'Range: bytes=999999-')" "200"
security_headers "Range past EOF"
check "Range past EOF: no Content-Range" "$(hcount Content-Range)" "0"
check "Range 0-0 -> 200" "$(fetch GET /index.html -H 'Range: bytes=0-0')" "200"
check "no Accept-Ranges advertised" "$(hcount Accept-Ranges)" "0"

# HTTP/0.9 has no headers, so the server must refuse it (connection closed).
http09() {
  python3 - "$PORT" "$1" <<'PY'
import socket, sys
s = socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=5)
s.sendall(f"GET {sys.argv[2]}\r\n".encode())
data = b""
try:
    while True:
        chunk = s.recv(4096)
        if not chunk:
            break
        data += chunk
except socket.timeout:
    data += b"<timeout>"
print(len(data))
PY
}
check "HTTP/0.9 GET /index.html refused (0 bytes)" "$(http09 /index.html)" "0"
check "HTTP/0.9 GET / refused (0 bytes)" "$(http09 /)" "0"

# --- files discovered inside the image ---------------------------------------
first() { docker exec "$CID" sh -c "find /usr/share/nginx/html/$1 -type f -name '$2' 2>/dev/null | head -n 1" | sed 's#^/usr/share/nginx/html##'; }

asset_check() { # ext expected-content-type
  local f; f="$(first assets "*.$1")"
  if [ -z "$f" ]; then echo "skip - no assets/**/*.$1 in image"; return; fi
  check "GET $f -> 200" "$(fetch GET "$f")" "200"
  check "$f cache" "$(hdr Cache-Control)" "public, max-age=31536000, immutable"
  check "$f Range past EOF -> 200" "$(fetch GET "$f" -H 'Range: bytes=999999-')" "200"
  check "$f Range past EOF cache" "$(hdr Cache-Control)" "public, max-age=31536000, immutable"
  check "$f Range: single Cache-Control" "$(hcount Cache-Control)" "1"
  fetch GET "$f" >/dev/null
  case "$(hdr Content-Type)" in "$2"*) ok "$f content-type $2";;
    *) bad "$f content-type (got '$(hdr Content-Type)')";; esac
  security_headers "asset .$1"
}
asset_check js text/javascript
asset_check css text/css
asset_check woff2 font/woff2

js="$(first assets '*.js')"
if [ -n "$js" ]; then
  size="$(docker exec "$CID" stat -c %s "/usr/share/nginx/html$js")"
  if [ "$size" -ge 256 ]; then
    fetch GET "$js" -H 'Accept-Encoding: gzip' >/dev/null
    check "$js gzip" "$(hdr Content-Encoding)" "gzip"
  fi
  check "missing asset -> 404" "$(fetch GET "${js%/*}/nope.js")" "404"
  check "missing asset not cached" "$(hdr Cache-Control)" "no-store"
fi

if docker exec "$CID" test -f /usr/share/nginx/html/sw.js; then
  check "GET /sw.js -> 200" "$(fetch GET /sw.js)" "200"
  check "/sw.js cache" "$(hdr Cache-Control)" "no-cache"
  case "$(hdr Content-Type)" in text/javascript*) ok "/sw.js content-type";;
    *) bad "/sw.js content-type (got '$(hdr Content-Type)')";; esac
else skip "no sw.js in image"; fi

if docker exec "$CID" test -f /usr/share/nginx/html/manifest.webmanifest; then
  check "GET /manifest.webmanifest -> 200" "$(fetch GET /manifest.webmanifest)" "200"
  check "manifest cache" "$(hdr Cache-Control)" "no-cache"
  case "$(hdr Content-Type)" in application/manifest+json*) ok "manifest content-type";;
    *) bad "manifest content-type (got '$(hdr Content-Type)')";; esac
else skip "no manifest.webmanifest in image"; fi

icon="$(first icons '*')"
if [ -n "$icon" ]; then
  check "GET $icon -> 200" "$(fetch GET "$icon")" "200"
  check "$icon cache" "$(hdr Cache-Control)" "public, max-age=86400"
else skip "no icons/ in image"; fi

# --- container hardening ------------------------------------------------------
check "runs as uid 101" "$(docker exec "$CID" id -u)" "101"
check "nginx master not root" \
  "$(docker exec "$CID" sh -c 'awk "/^Uid:/{print \$2}" /proc/1/status')" "101"
check "ReadonlyRootfs" "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$CID")" "true"
check "CapDrop" "$(docker inspect -f '{{json .HostConfig.CapDrop}}' "$CID")" '["ALL"]'
check "effective caps empty" \
  "$(docker exec "$CID" sh -c 'awk "/^CapEff:/{print \$2}" /proc/1/status')" "0000000000000000"
check "no-new-privileges" \
  "$(docker inspect -f '{{json .HostConfig.SecurityOpt}}' "$CID" | grep -c 'no-new-privileges')" "1"
check "NoNewPrivs in kernel" \
  "$(docker exec "$CID" sh -c 'awk "/^NoNewPrivs:/{print \$2}" /proc/1/status')" "1"
check "memory limit" "$(docker inspect -f '{{.HostConfig.Memory}}' "$CID")" "$((64 * 1024 * 1024))"
check "pids limit" "$(docker inspect -f '{{.HostConfig.PidsLimit}}' "$CID")" "32"
check "cpu limit" "$(docker inspect -f '{{.HostConfig.NanoCpus}}' "$CID")" "500000000"
check "restart policy" "$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$CID")" "unless-stopped"
check "port bound to localhost only" \
  "$(docker inspect -f '{{range (index .NetworkSettings.Ports "8080/tcp")}}{{.HostIp}} {{end}}' "$CID" | xargs)" "127.0.0.1"
check "/tmp is noexec tmpfs" \
  "$(docker exec "$CID" sh -c 'grep " /tmp " /proc/mounts | grep -c "tmpfs.*noexec"')" "1"

for p in /usr/share/nginx/html/x /usr/share/nginx/html/index.html /etc/nginx/nginx.conf /etc/nginx/x /x; do
  if docker exec "$CID" sh -c "echo x >> $p" 2>/dev/null; then bad "write to $p succeeded"
  else ok "cannot write $p"; fi
done
check "no files owned by nginx in web root or config" \
  "$(docker exec "$CID" sh -c 'find /usr/share/nginx/html /etc/nginx -user 101 | wc -l' | xargs)" "0"
check "nothing group/world-writable in web root or config" \
  "$(docker exec "$CID" sh -c 'find /usr/share/nginx/html /etc/nginx ! -type l -perm /022 | wc -l' | xargs)" "0"
check "stock entrypoint removed" \
  "$(docker exec "$CID" sh -c 'ls /docker-entrypoint.sh /docker-entrypoint.d 2>/dev/null | wc -l' | xargs)" "0"
check "apk binary removed" \
  "$(docker exec "$CID" sh -c 'command -v apk; ls /sbin/apk /usr/sbin/apk /bin/apk 2>/dev/null' | wc -l | xargs)" "0"
check "apk database kept for scanners" \
  "$(docker exec "$CID" sh -c 'test -s /lib/apk/db/installed && echo yes')" "yes"
check "nothing outside /tmp owned by or writable for nginx" \
  "$(docker exec "$CID" sh -c 'find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /tmp \) -prune -o \( -user 101 -o -perm -0002 \) ! -type l -print 2>/dev/null' | tr '\n' ' ' | xargs)" ""
check "log driver" "$(docker inspect -f '{{.HostConfig.LogConfig.Type}}' "$CID")" "json-file"
check "log max-size" "$(docker inspect -f '{{index .HostConfig.LogConfig.Config "max-size"}}' "$CID")" "10m"
check "log max-file" "$(docker inspect -f '{{index .HostConfig.LogConfig.Config "max-file"}}' "$CID")" "3"

# Health must reflect the site, not just a live nginx: the image's own
# healthcheck command passes here and fails with an empty web root.
hc_json="$(docker inspect -f '{{json .Config.Healthcheck.Test}}' "$IMAGE")"
hc_cmd=()
while IFS= read -r line; do hc_cmd+=("$line"); done < <(python3 -c 'import json,sys; t=json.loads(sys.argv[1]); assert t[0]=="CMD"; print("\n".join(t[1:]))' "$hc_json")
if docker exec "$CID" "${hc_cmd[@]}" >/dev/null 2>&1; then ok "healthcheck command passes on the real site"
else bad "healthcheck command fails on the real site"; fi
docker run -d --name "$EMPTY_NAME" --read-only --tmpfs /tmp --tmpfs /usr/share/nginx/html:ro \
  --cap-drop ALL --security-opt no-new-privileges:true "$IMAGE" >/dev/null
sleep 1
if docker exec "$EMPTY_NAME" "${hc_cmd[@]}" >/dev/null 2>&1; then bad "healthcheck passes with an empty web root"
else ok "healthcheck fails with an empty web root"; fi
docker rm -f "$EMPTY_NAME" >/dev/null

check "nginx -t" "$(docker exec "$CID" nginx -t -q -e stderr >/dev/null 2>&1 && echo ok || echo bad)" "ok"

# The 413 check above makes nginx log "client intended to send too large body".
check "no unexpected warnings or errors in nginx log" \
  "$(docker logs "$CID" 2>&1 >/dev/null | grep -iE '\[(warn|error|crit|alert|emerg)\]' \
     | grep -vc 'client intended to send too large body' || true)" "0"

echo
echo "image size: $(docker image inspect -f '{{.Size}}' "$IMAGE" | awk '{printf "%.1f MB", $1/1000000}')"
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]
