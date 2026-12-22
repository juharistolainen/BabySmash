#!/usr/bin/env bash
# Adversarial checks for the BabySmash web container (web/Dockerfile,
# web/nginx.conf, web/compose.yaml). Complements web/test/container.sh: it
# builds the image from a throwaway fixture site, runs it under
# web/compose.yaml's limits on a free localhost port, and probes the edges:
# conditional and Range requests, HTTP/1.0, HTTP/0.9 and keep-alive, missing Host,
# encoded traversal and dotfiles, smuggling-style headers, error responses
# produced while parsing, slow and many connections, shutdown, restart, and
# what the image contains, a plain `docker run`, the healthcheck without an
# index page, and the .dockerignore exclusions. Cleans up only what it creates.
#
# Usage:
#   web/test/container-adversarial.sh
#
# Needs: docker (with buildx/BuildKit and compose v2), curl, python3.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
case "${1:-}" in -h|--help) sed -n '2,15p' "$0"; exit 0 ;; esac

RUN_ID="adv-$$-$(date +%s)"
PROJECT="babysmash-web-${RUN_ID}"
IMAGE="babysmash-web:${RUN_ID}"
PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
BASE="http://127.0.0.1:${PORT}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/babysmash-web-adv.XXXXXX")"
DIST="$TMP/dist"

EXTRA_CONTAINERS=(); EXTRA_IMAGES=()
export BABYSMASH_IMAGE="$IMAGE" BABYSMASH_PORT="$PORT"
compose() { docker compose -p "$PROJECT" -f "$ROOT/web/compose.yaml" "$@"; }

cleanup() {
  status=$?
  if [ $status -ne 0 ] && [ -n "${CID:-}" ]; then
    echo "--- container logs ---" >&2
    docker logs "$CID" 2>&1 | tail -n 30 >&2 || true
  fi
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  for c in "${EXTRA_CONTAINERS[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  for i in "${EXTRA_IMAGES[@]}"; do docker image rm "$i" >/dev/null 2>&1 || true; done
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
  rm -rf "$TMP"
  exit $status
}
trap cleanup EXIT

PASS=0; FAIL=0
ok()   { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad()  { FAIL=$((FAIL + 1)); echo "FAIL - $1" >&2; }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected '$3', got '$2')"; fi; }
info() { echo "info - $1"; }

# --- fixture site -------------------------------------------------------------
HASH=0123456789ab
mkdir -p "$DIST/icons" "$DIST/assets/$HASH" "$DIST/.git"
printf '<!doctype html><html><head><title>fixture</title></head><body>fixture</body></html>\n' >"$DIST/index.html"
{ echo '// fixture service worker'; for i in $(seq 1 40); do echo "self.addEventListener('fetch', () => {}); // $i"; done; } >"$DIST/sw.js"
printf '{"name":"fixture","start_url":"/","display":"fullscreen","icons":[{"src":"/icons/icon.png","sizes":"1x1","type":"image/png"}]}\n' >"$DIST/manifest.webmanifest"
python3 -c 'import sys,zlib,struct
def c(t,d): return struct.pack(">I",len(d))+t+d+struct.pack(">I",zlib.crc32(t+d))
sys.stdout.buffer.write(b"\x89PNG\r\n\x1a\n"+c(b"IHDR",struct.pack(">IIBBBBB",1,1,8,6,0,0,0))+c(b"IDAT",zlib.compress(b"\0\0\0\0\0"))+c(b"IEND",b""))' >"$DIST/icons/icon.png"
{ for i in $(seq 1 100); do echo "export const v$i = 'fixture asset line $i';"; done; } >"$DIST/assets/$HASH/app.js"
{ for i in $(seq 1 30); do echo ".c$i { color: #123456; }"; done; } >"$DIST/assets/$HASH/app.css"
echo 'SECRET_DOTFILE_CONTENT' >"$DIST/.secret"
echo 'SECRET_GIT_CONTENT' >"$DIST/.git/config"
echo 'SECRET_HIDDEN_ASSET' >"$DIST/assets/$HASH/.hidden"
ln -s /etc/passwd "$DIST/passwd-link"
JS="/assets/$HASH/app.js"
JS_SIZE="$(wc -c <"$DIST/assets/$HASH/app.js" | xargs)"

# --- raw socket helper ----------------------------------------------------------
cat >"$TMP/raw.py" <<'PY'
import socket, sys
host, port = sys.argv[1], int(sys.argv[2])
data = sys.stdin.buffer.read()
s = socket.create_connection((host, port), timeout=5)
s.sendall(data)
s.settimeout(3)
out = b""
while True:
    try:
        b = s.recv(65536)
    except (socket.timeout, ConnectionResetError):
        break
    if not b:
        break
    out += b
sys.stdout.buffer.write(out)
PY

# --- build and start ------------------------------------------------------------
echo "# building $IMAGE from fixture"
docker build -q -f "$ROOT/web/Dockerfile" -t "$IMAGE" --build-context "dist=$DIST" "$ROOT" >/dev/null

start_and_wait() {
  local health=""
  for _ in $(seq 1 40); do
    health="$(docker inspect -f '{{.State.Health.Status}}' "$CID" 2>/dev/null || true)"
    [ "$health" = "healthy" ] && break
    sleep 1
  done
  echo "$health"
}

echo "# starting $PROJECT on 127.0.0.1:$PORT"
compose up -d --no-build >"$TMP/compose.log" 2>&1 || { cat "$TMP/compose.log" >&2; exit 1; }
CID="$(compose ps -q web)"
check "container becomes healthy" "$(start_and_wait)" "healthy"

# --- HTTP helpers ---------------------------------------------------------------
# fetch METHOD PATH [curl args] -> headers in $TMP/h, body in $TMP/b, prints status
fetch() {
  local method="$1" path="$2"; shift 2
  local m=(-X "$method"); [ "$method" = "HEAD" ] && m=(--head)
  rm -f "$TMP/b"; : >"$TMP/b"
  curl -sS -o "$TMP/b" -D "$TMP/h" -w '%{http_code}' "${m[@]}" "$@" "$BASE$path" || true
}
# raw 'REQUEST with \r\n escapes' -> response in $TMP/r, headers in $TMP/h, prints status
raw() {
  printf '%b' "$1" | python3 "$TMP/raw.py" 127.0.0.1 "$PORT" >"$TMP/r" || true
  awk 'NR==1{next} /^\r?$/{exit} {print}' "$TMP/r" >"$TMP/h"
  if [ ! -s "$TMP/r" ]; then echo "no-response"; return; fi
  head -n 1 "$TMP/r" | tr -d '\r' | awk '/^HTTP\//{print $2; exit} {print "no-status-line"; exit}'
}
hdr() { { grep -i "^$1:" "$TMP/h" || true; } | head -n 1 | cut -d: -f2- | sed 's/^ *//; s/\r$//'; }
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
  case "$(hdr Permissions-Policy)" in *"camera=()"*"microphone=()"*) ok "$ctx: Permissions-Policy" ;;
    *) bad "$ctx: Permissions-Policy (got '$(hdr Permissions-Policy)')" ;; esac
  check "$ctx: Server has no version" "$(hdr Server)" "nginx"
  for h in Content-Security-Policy X-Frame-Options Cache-Control; do
    check "$ctx: exactly one $h" "$(hcount "$h")" "1"
  done
}
# error responses: security headers plus never cacheable as immutable
error_headers() {
  security_headers "$1"
  check "$1: Cache-Control" "$(hdr Cache-Control)" "no-store"
}
no_leak() { # ctx file
  if grep -qaE 'root:x:0|SECRET_|nginx/[0-9]' "$2"; then bad "$1: leaked content ($(grep -aoE 'root:x:0|SECRET_[A-Z_]+|nginx/[0-9.]+' "$2" | head -n1))"
  else ok "$1: no leaked content"; fi
}

# --- conditional requests -------------------------------------------------------
for p in /index.html / /sw.js /manifest.webmanifest "$JS" /icons/icon.png; do
  case "$p" in /assets/*) want="public, max-age=31536000, immutable" ;;
               /icons/*)  want="public, max-age=86400" ;; *) want="no-cache" ;; esac
  fetch GET "$p" >/dev/null
  etag="$(hdr ETag)"; lm="$(hdr Last-Modified)"
  [ -n "$etag" ] && ok "$p has ETag" || bad "$p has no ETag"
  check "If-None-Match $p -> 304" "$(fetch GET "$p" -H "If-None-Match: $etag")" "304"
  security_headers "304 INM $p"
  check "304 INM $p cache" "$(hdr Cache-Control)" "$want"
  check "304 INM $p empty body" "$(wc -c <"$TMP/b" | xargs)" "0"
  check "If-Modified-Since $p -> 304" "$(fetch GET "$p" -H "If-Modified-Since: $lm")" "304"
  security_headers "304 IMS $p"
  check "304 IMS $p cache" "$(hdr Cache-Control)" "$want"
  check "HEAD If-None-Match $p -> 304" "$(fetch HEAD "$p" -H "If-None-Match: $etag")" "304"
done

# gzip turns the strong ETag weak; revalidation with it must still give 304.
for p in "$JS" /sw.js /index.html; do
  code="$(fetch GET "$p" -H 'Accept-Encoding: gzip')"
  enc="$(hdr Content-Encoding)"; wetag="$(hdr ETag)"; lm="$(hdr Last-Modified)"
  info "$p with gzip: $code enc='$enc' etag='$wetag'"
  case "$p" in /assets/*) want="public, max-age=31536000, immutable" ;; *) want="no-cache" ;; esac
  if [ -n "$wetag" ]; then
    check "gzip INM $p -> 304" "$(fetch GET "$p" -H 'Accept-Encoding: gzip' -H "If-None-Match: $wetag")" "304"
    security_headers "gzip 304 $p"
    check "gzip 304 $p cache" "$(hdr Cache-Control)" "$want"
  else
    bad "gzip $p: no ETag to revalidate with"
  fi
  check "gzip IMS $p -> 304" "$(fetch GET "$p" -H 'Accept-Encoding: gzip' -H "If-Modified-Since: $lm")" "304"
  check "gzip IMS $p cache" "$(hdr Cache-Control)" "$want"
done

check "If-Match mismatch -> 412" "$(fetch GET "$JS" -H 'If-Match: "nope"')" "412"
error_headers "412 asset"
check "If-Unmodified-Since past -> 412" \
  "$(fetch GET /index.html -H 'If-Unmodified-Since: Thu, 01 Jan 1970 00:00:01 GMT')" "412"
error_headers "412 IUS"

# --- Range (deliberately unsupported) ------------------------------------------------
# Every Range or If-Range request gets the full 200 with exactly one copy of
# each header, no Content-Range, and no Accept-Ranges advertising support.
full_200() { # ctx path size-of-file expected-cache
  check "$1 -> 200" "$CODE" "200"
  security_headers "$1"
  check "$1: cache" "$(hdr Cache-Control)" "$4"
  check "$1: no Content-Range" "$(hcount Content-Range)" "0"
  case "$(hdr Accept-Ranges)" in ""|none) ok "$1: no Accept-Ranges: bytes";;
    *) bad "$1: Accept-Ranges '$(hdr Accept-Ranges)'";; esac
  [ -n "$3" ] && check "$1: full body" "$(wc -c <"$TMP/b" | xargs)" "$3"
  for h in X-Content-Type-Options Referrer-Policy Cross-Origin-Opener-Policy \
           Cross-Origin-Resource-Policy Permissions-Policy Content-Type ETag Last-Modified; do
    check "$1: exactly one $h" "$(hcount "$h")" "1"
  done
}
IMM="public, max-age=31536000, immutable"
IDX_SIZE="$(wc -c <"$DIST/index.html" | xargs)"
SW_SIZE="$(wc -c <"$DIST/sw.js" | xargs)"
for r in 'bytes=0-9' 'bytes=0-1,5-6' 'bytes=999999-' 'bytes=-5' 'bytes=5-1' 'bytes=0-' \
         'bytes=abc' 'items=0-1' "bytes=$(python3 -c 'print(",".join(["0-"]*200))')"; do
  CODE="$(fetch GET "$JS" -H "Range: $r")"; full_200 "Range '${r:0:20}' asset" "$JS" "$JS_SIZE" "$IMM"
done
CODE="$(fetch GET /index.html -H 'Range: bytes=999999-')"; full_200 "Range unsatisfiable index" x "$IDX_SIZE" "no-cache"
CODE="$(fetch GET / -H 'Range: bytes=0-3')"; full_200 "Range on /" x "$IDX_SIZE" "no-cache"
CODE="$(fetch GET /sw.js -H 'Range: bytes=0-3')"; full_200 "Range sw.js" x "$SW_SIZE" "no-cache"
CODE="$(fetch GET /icons/icon.png -H 'Range: bytes=0-3')"; full_200 "Range icon" x "" "public, max-age=86400"
CODE="$(fetch HEAD "$JS" -H 'Range: bytes=999999-')"; full_200 "HEAD Range unsatisfiable asset" x "" "$IMM"
CODE="$(fetch HEAD "$JS" -H 'Range: bytes=0-9')"; full_200 "HEAD Range asset" x "" "$IMM"
check "HEAD Range asset Content-Length is full size" "$(hdr Content-Length)" "$JS_SIZE"
CODE="$(fetch GET "$JS" -H 'Range: bytes=0-9' -H 'If-Range: "stale"')"; full_200 "If-Range stale" x "$JS_SIZE" "$IMM"
fetch GET "$JS" >/dev/null; et="$(hdr ETag)"; lm="$(hdr Last-Modified)"
CODE="$(fetch GET "$JS" -H 'Range: bytes=0-9' -H "If-Range: $et")"; full_200 "If-Range matching ETag" x "$JS_SIZE" "$IMM"
CODE="$(fetch GET "$JS" -H 'Range: bytes=0-9' -H "If-Range: $lm")"; full_200 "If-Range matching date" x "$JS_SIZE" "$IMM"
CODE="$(fetch GET "$JS" -H "If-Range: $et")"; full_200 "If-Range alone" x "$JS_SIZE" "$IMM"
CODE="$(fetch GET "$JS" -H 'Range: bytes=0-9' -H 'Accept-Encoding: gzip')"; full_200 "Range + gzip" x "" "$IMM"
check "Range + gzip still gzipped" "$(hdr Content-Encoding)" "gzip"
CODE="$(fetch GET "$JS" -H 'Range: bytes=0-9' -H 'Range: bytes=5-6')"
case "$CODE" in 200|400) ok "two Range headers handled ($CODE)";; *) bad "two Range headers -> $CODE";; esac
security_headers "two Range headers ($CODE)"
check "two Range headers: no Content-Range" "$(hcount Content-Range)" "0"
# Range with a matching validator: 304 is the correct answer, and it too must
# carry one copy of each header.
check "Range + If-None-Match match -> 304" "$(fetch GET "$JS" -H 'Range: bytes=0-9' -H "If-None-Match: $et")" "304"
security_headers "Range + INM 304"
check "Range on 404 -> 404" "$(fetch GET /missing.js -H 'Range: bytes=0-9')" "404"
error_headers "Range 404"
check "Range on dotfile -> 404" "$(fetch GET /.secret -H 'Range: bytes=0-9')" "404"
no_leak "Range dotfile" "$TMP/b"
check "Range on /healthz -> 200" "$(fetch GET /healthz -H 'Range: bytes=0-0')" "200"
check "Range /healthz full body" "$(cat "$TMP/b")" "ok"

# --- protocol edge cases -----------------------------------------------------------
check "HTTP/1.0 without Host -> 200" "$(raw 'GET /index.html HTTP/1.0\r\n\r\n')" "200"
security_headers "HTTP/1.0 no Host"
check "HTTP/1.0 cache" "$(hdr Cache-Control)" "no-cache"

check "HTTP/1.1 without Host -> 400" "$(raw 'GET / HTTP/1.1\r\nConnection: close\r\n\r\n')" "400"
error_headers "400 missing Host"

check "two Host headers -> 400" "$(raw 'GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\nConnection: close\r\n\r\n')" "400"
error_headers "400 two Hosts"

code="$(raw 'GET / HTTP/1.1\r\nHost: ../../etc\r\nConnection: close\r\n\r\n')"
case "$code" in 400|200) ok "Host with traversal handled ($code)";; *) bad "Host with traversal -> $code";; esac
security_headers "Host traversal ($code)"

check "garbage request line -> 400" "$(raw 'NOT A REQUEST\r\n\r\n')" "400"
error_headers "400 garbage"

check "lowercase method -> 400" "$(raw 'get / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')" "400"
error_headers "400 lowercase method"

check "HTTP/2 preface -> rejected" \
  "$(raw 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n' | sed -E 's/^(400|405|505)$/rejected/')" "rejected"
security_headers "HTTP/2 preface"

check "HTTP/9.9 -> 505" "$(raw 'GET / HTTP/9.9\r\nHost: x\r\nConnection: close\r\n\r\n')" "505"
error_headers "505"

# HTTP/0.9 has no headers, so no CSP could be sent: a 0.9 request that parses
# must get zero bytes back.
site_content() { grep -qaE 'fixture|SECRET_|root:x:0|self\.addEventListener|export const|PNG|"start_url"|^ok$' "$1"; }
for req in 'GET /index.html\r\n' 'GET /\r\n' 'GET /healthz\r\n' 'GET /sw.js\r\n' 'GET /manifest.webmanifest\r\n' \
           "GET $JS\r\n" 'GET /icons/icon.png\r\n' 'GET /missing\r\n' 'GET /.secret\r\n' 'GET /index.html\n' \
           'GET /index.html\r\nHost: x\r\n\r\n' 'GET /%69ndex.html\r\n' "GET /$(head -c 3000 /dev/zero | tr '\0' a)\r\n" \
           'GET http://x/index.html\r\n' 'GET /index.html \r\n' 'GET  /index.html\r\n'; do
  raw "$req" >/dev/null
  check "HTTP/0.9 '${req:0:30}' gets zero bytes" "$(wc -c <"$TMP/r" | xargs)" "0"
done
# 0.9 with other methods: nginx only parses 0.9 for GET; the rest must not leak.
for req in 'HEAD /index.html\r\n' 'POST /index.html\r\n' 'FOO /index.html\r\n'; do
  raw "$req" >/dev/null
  if [ -s "$TMP/r" ] && site_content "$TMP/r"; then bad "HTTP/0.9 '${req:0:20}' returned site content"
  else ok "HTTP/0.9 '${req:0:20}': $(wc -c <"$TMP/r" | xargs) bytes, no site content"; fi
done
# Accepted exception: a 0.9 request nginx rejects at parse time may get the
# built-in error page, but never site content.
for req in 'GET /../x\r\n' 'GET /../index.html\r\n' 'GET /%00\r\n' 'GET /../../etc/passwd\r\n' \
           "GET /$(head -c 10000 /dev/zero | tr '\0' a)\r\n" 'GET /..%2f.secret\r\n' \
           'GET /index.html\t\r\n' 'GET\t/index.html\r\n'; do
  raw "$req" >/dev/null
  if site_content "$TMP/r"; then bad "HTTP/0.9 parse-reject '${req:0:24}' returned site content"
  elif [ ! -s "$TMP/r" ] || { grep -qaE '<center><h1>[0-9]{3} ' "$TMP/r" &&
       { ! grep -qa '^HTTP/' "$TMP/r" || grep -qaF "Content-Security-Policy: $CSP" "$TMP/r"; }; }; then
    ok "HTTP/0.9 parse-reject '${req:0:24}': $(wc -c <"$TMP/r" | xargs) bytes, built-in page or nothing"
  else bad "HTTP/0.9 parse-reject '${req:0:24}' returned unexpected bytes: $(head -c 80 "$TMP/r" | tr -d '\r\n')"; fi
  no_leak "HTTP/0.9 parse-reject '${req:0:24}'" "$TMP/r"
done
# A 0.9 request pipelined after a valid one: the 0.9 part must get nothing.
# (nginx's 444 close also drops the buffered first response; that is reported
# as info, since a client that pipelines HTTP/0.9 is not a valid client.)
raw 'GET /index.html HTTP/1.1\r\nHost: x\r\n\r\nGET /index.html\r\n' >/dev/null
n200="$(grep -ac '^HTTP/1.1 200' "$TMP/r" || true)"; npage="$(grep -ac 'fixture</body>' "$TMP/r" || true)"
info "1.1 + pipelined 0.9: $n200 responses, $npage page copies, $(wc -c <"$TMP/r" | xargs) bytes"
if [ "$npage" -le "$n200" ]; then ok "pipelined 0.9 gets no header-less body"; else bad "pipelined 0.9 got a header-less body"; fi

# --- $server_protocol check must not break valid HTTP/1.0 and HTTP/1.1 ---------
check "HTTP/1.0 HEAD -> 200" "$(raw 'HEAD /index.html HTTP/1.0\r\n\r\n')" "200"
security_headers "HTTP/1.0 HEAD"
check "HTTP/1.0 HEAD no body" "$(awk 'f{print} /^\r?$/{f=1}' "$TMP/r" | wc -c | xargs)" "0"
check "HTTP/1.1 HEAD -> 200" "$(raw 'HEAD /sw.js HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')" "200"
security_headers "HTTP/1.1 HEAD"
check "HTTP/1.0 POST -> 405" "$(raw 'POST / HTTP/1.0\r\nContent-Length: 0\r\n\r\n')" "405"
error_headers "HTTP/1.0 405"
check "HTTP/1.0 dotfile -> 404" "$(raw 'GET /.secret HTTP/1.0\r\n\r\n')" "404"
error_headers "HTTP/1.0 404"
check "HTTP/1.0 /healthz -> 200" "$(raw 'GET /healthz HTTP/1.0\r\n\r\n')" "200"
check "HTTP/1.1 /healthz -> 200" "$(raw 'GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')" "200"
check "HTTP/1.0 304" "$(raw "GET $JS HTTP/1.0\r\nIf-None-Match: $(fetch GET "$JS" >/dev/null; hdr ETag)\r\n\r\n")" "304"
security_headers "HTTP/1.0 304"
for v in 'HTTP/1.2' 'HTTP/1.10' 'HTTP/01.1' 'HTTP/1.01'; do
  code="$(raw "GET /index.html $v\r\nHost: x\r\nConnection: close\r\n\r\n")"
  if [ "$code" = 200 ] || [ "$code" = 400 ] || [ "$code" = 505 ] || [ "$code" = no-response ]; then
    ok "$v -> ${code} ($(wc -c <"$TMP/r" | xargs) bytes)"
  else bad "$v -> $code"; fi
  if [ -s "$TMP/r" ]; then
    case "$(hdr Content-Security-Policy)" in "$CSP") ok "$v response carries CSP";; *) bad "$v response without CSP";; esac
  fi
done

# Keep-alive: pipelined and sequential requests on one connection.
raw 'GET /index.html HTTP/1.0\r\nConnection: keep-alive\r\n\r\nHEAD /sw.js HTTP/1.0\r\nConnection: keep-alive\r\n\r\nGET /nope HTTP/1.0\r\n\r\n' >/dev/null
check "HTTP/1.0 keep-alive pipelined statuses" "$(grep -a '^HTTP/1.1 ' "$TMP/r" | awk '{print $2}' | xargs)" "200 200 404"
check "HTTP/1.0 keep-alive: CSP on every response" "$(grep -aci '^Content-Security-Policy:' "$TMP/r")" "3"
raw 'GET / HTTP/1.1\r\nHost: x\r\n\r\nHEAD /index.html HTTP/1.1\r\nHost: x\r\n\r\nGET /missing HTTP/1.1\r\nHost: x\r\n\r\nGET /sw.js HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' >/dev/null
check "HTTP/1.1 keep-alive pipelined statuses" "$(grep -a '^HTTP/1.1 ' "$TMP/r" | awk '{print $2}' | xargs)" "200 200 404 200"
check "HTTP/1.1 keep-alive: CSP on every response" "$(grep -aci '^Content-Security-Policy:' "$TMP/r")" "4"
cat >"$TMP/ka.py" <<'PY'
import socket, sys, time
host, port = sys.argv[1], int(sys.argv[2])
s = socket.create_connection((host, port), timeout=5)
f = s.makefile("rb")
out = []
for req in sys.argv[3:]:
    s.sendall(req.encode().decode("unicode_escape").encode("latin-1"))
    line = f.readline()
    if not line:
        out.append("closed"); break
    hdrs = {}
    while True:
        h = f.readline()
        if h in (b"\r\n", b"\n", b""): break
        k, _, v = h.decode("latin-1").partition(":")
        hdrs.setdefault(k.strip().lower(), []).append(v.strip())
    status = line.split()[1].decode()
    if not req.startswith("HEAD") and status not in ("304",):
        f.read(int(hdrs.get("content-length", ["0"])[0]))
    out.append(f"{status}:{len(hdrs.get('content-security-policy', []))}")
    time.sleep(0.3)
print(" ".join(out))
PY
check "HTTP/1.1 sequential keep-alive (status:CSP count)" \
  "$(python3 "$TMP/ka.py" 127.0.0.1 "$PORT" 'GET /index.html HTTP/1.1\r\nHost: x\r\n\r\n' 'HEAD /index.html HTTP/1.1\r\nHost: x\r\n\r\n' "GET $JS HTTP/1.1\r\nHost: x\r\n\r\n" 'GET /index.html HTTP/1.1\r\nHost: x\r\n\r\n')" \
  "200:1 200:1 200:1 200:1"
check "HTTP/1.0 sequential keep-alive (status:CSP count)" \
  "$(python3 "$TMP/ka.py" 127.0.0.1 "$PORT" 'GET /index.html HTTP/1.0\r\nConnection: keep-alive\r\n\r\n' 'HEAD /index.html HTTP/1.0\r\nConnection: keep-alive\r\n\r\n' 'GET /index.html HTTP/1.0\r\nConnection: keep-alive\r\n\r\n')" \
  "200:1 200:1 200:1"

check "absolute-form URI -> 200" "$(raw 'GET http://evil.example/index.html HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')" "200"
security_headers "absolute-form"

long="/$(head -c 10000 /dev/zero | tr '\0' a)"
check "10k URI -> 414" "$(fetch GET "$long")" "414"
error_headers "414"

check "16k header -> 400 (431-style)" "$(fetch GET / -H "X-Big: $(head -c 16000 /dev/zero | tr '\0' a)")" "400"
error_headers "400 header too large"
hs=(); for i in 1 2 3 4 5; do hs+=(-H "X-H$i: $(head -c 7000 /dev/zero | tr '\0' b)"); done
check "5 x 7k headers -> 400" "$(fetch GET / "${hs[@]}")" "400"
error_headers "400 too many large headers"
check "huge Cookie -> 400" "$(fetch GET / -H "Cookie: a=$(head -c 9000 /dev/zero | tr '\0' c)")" "400"
error_headers "400 cookie too large"

check "GET with 5000-byte Content-Length -> 413" \
  "$(raw 'GET / HTTP/1.1\r\nHost: x\r\nContent-Length: 5000\r\nConnection: close\r\n\r\n')" "413"
error_headers "413"
head -c 5000 /dev/zero >"$TMP/body5k"
check "GET with 5000-byte body via curl -> 413" "$(fetch GET / --data-binary "@$TMP/body5k")" "413"

check "POST huge body -> 405 (not 413)" "$(raw 'POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n')" "405"
error_headers "405 large POST"
check "405 Allow" "$(hdr Allow)" "GET, HEAD"

for m in CONNECT TRACE OPTIONS; do
  code="$(raw "$m / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")"
  case "$code" in 400|405) ok "$m rejected ($code)";; *) bad "$m -> $code";; esac
  error_headers "$m"
done
check "OPTIONS * -> rejected" \
  "$(raw 'OPTIONS * HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' | sed -E 's/^(400|405)$/rejected/')" "rejected"

check "NUL in URI -> 400" "$(fetch GET '/index.html%00.js')" "400"
error_headers "400 NUL"

# --- traversal and dotfiles ---------------------------------------------------------
for p in /%2e%2e/%2e%2e/etc/passwd /..%2f..%2fetc/passwd /%2e%2e%2f%2e%2e%2fetc%2fpasswd \
         /%252e%252e/%252e%252e/etc/passwd /assets/..%5c..%5cetc/passwd \
         /%c0%ae%c0%ae/%c0%ae%c0%ae/etc/passwd "/assets/$HASH/%2e%2e/%2e%2e/%2e%2e/etc/passwd" \
         /icons/../../../../etc/nginx/nginx.conf /..%00/etc/passwd /passwd-link \
         "/assets/$HASH/../../passwd-link" "//etc/passwd" "/index.html/../../etc/passwd"; do
  code="$(fetch GET "$p" --path-as-is)"
  case "$code" in 400|404) ok "traversal $p rejected ($code)";; *) bad "traversal $p -> $code";; esac
  no_leak "traversal $p" "$TMP/b"
  [ "$code" = 404 ] && check "traversal $p cache" "$(hdr Cache-Control)" "no-store"
done

for p in /.secret /%2esecret /%2Esecret /.%73ecret /.secret/ /.secret%20 /.secret. "/.secret;x" \
         /.git/config /%2egit/config /.git%2fconfig /%2e%67it/config "/assets/$HASH/.hidden" \
         "/assets/$HASH/%2ehidden" "/assets/$HASH/x/../.hidden" "/assets/%2e%2e/.secret" \
         "/index.html/../.secret" "/assets/$HASH/./.hidden" "/.secret?x=1" "/%252esecret"; do
  code="$(fetch GET "$p" --path-as-is)"
  case "$code" in 400|404) ok "dotfile $p rejected ($code)";; *) bad "dotfile $p -> $code";; esac
  no_leak "dotfile $p" "$TMP/b"
  [ "$code" = 404 ] && error_headers "dotfile $p 404"
done
check "HEAD dotfile -> 404" "$(fetch HEAD /.secret)" "404"

# Uppercase or Windows-style variants must not serve existing files differently.
for p in /INDEX.HTML "/assets/$HASH/APP.JS" "/assets/$HASH/app.js%20" "/assets/$HASH/app.js::\$DATA"; do
  check "case/suffix variant $p -> 404" "$(fetch GET "$p")" "404"
done

# Directory without slash must not redirect (a redirect would leak the layout).
for p in "/assets/$HASH" /icons /assets; do
  check "directory $p -> 404" "$(fetch GET "$p")" "404"
  check "directory $p no Location" "$(hcount Location)" "0"
done

# The immutable policy must not attach to anything that is not a real asset.
check "404 under asset dir not immutable" "$(fetch GET "/assets/$HASH/missing.js"; hdr Cache-Control)" "404no-store"
check "405 under asset dir not immutable" "$(fetch POST "$JS" --data x; hdr Cache-Control)" "405no-store"
check "404 icon not cached" "$(fetch GET /icons/missing.png; hdr Cache-Control)" "404no-store"

# --- smuggling-style headers ----------------------------------------------------------
check "CL + TE -> 400" \
  "$(raw 'GET / HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n')" "400"
error_headers "400 CL+TE"
check "duplicate differing CL -> 400" \
  "$(raw 'GET / HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello')" "400"
error_headers "400 dup CL"
code="$(raw 'GET / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: gzip, chunked\r\nConnection: close\r\n\r\n0\r\n\r\n')"
case "$code" in 400|501) ok "unknown TE rejected ($code)";; *) bad "TE gzip,chunked -> $code";; esac
error_headers "TE gzip,chunked ($code)"
code="$(raw 'GET / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding : chunked\r\nConnection: close\r\n\r\n0\r\n\r\n')"
case "$code" in 400) ok "space before colon rejected";; *) bad "'Transfer-Encoding :' -> $code";; esac
code="$(raw 'GET / HTTP/1.1\r\nHost: x\r\nX-A: a\r\n folded\r\nConnection: close\r\n\r\n')"
case "$code" in 400) ok "obs-fold rejected";; *) bad "obs-fold header -> $code";; esac
check "negative Content-Length -> 400" "$(raw 'GET / HTTP/1.1\r\nHost: x\r\nContent-Length: -1\r\nConnection: close\r\n\r\n')" "400"
check "bare LF request handled" "$(raw 'GET / HTTP/1.1\nHost: x\nConnection: close\n\n')" "200"

# A body smuggling a second request must never reach /.secret's content.
raw 'GET / HTTP/1.1\r\nHost: x\r\nContent-Length: 40\r\n\r\nGET /.secret HTTP/1.1\r\nHost: x\r\n\r\n\r\n' >/dev/null
no_leak "CL body smuggling" "$TMP/r"
raw 'GET / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /.git/config HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' >/dev/null
no_leak "TE pipelined smuggling" "$TMP/r"
n="$(grep -ac '^HTTP/1.1 ' "$TMP/r" || true)"
info "chunked GET + pipelined request produced $n responses"
# Pipelined responses after the first must still carry the headers.
resp2="$(raw 'GET /index.html HTTP/1.1\r\nHost: x\r\n\r\nGET /nope HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' >/dev/null
         awk '/^HTTP\/1.1 /{n++} n==2' "$TMP/r" | grep -ci '^Content-Security-Policy:' || true)"
check "second pipelined response has CSP" "$resp2" "1"

# --- slow and many connections (small, short, local only) ------------------------------
cat >"$TMP/slow.py" <<'PY'
import socket, sys, time
host, port, n, mode = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
socks = []
for _ in range(n):
    try:
        s = socket.create_connection((host, port), timeout=3)
        s.sendall(b"GET / HTTP/1.1\r\nHost: x\r\n")
        socks.append(s)
    except OSError:
        pass
print(f"opened {len(socks)}", flush=True)
if mode == "trickle":
    # slowloris: one header line per second; nginx's client_header_timeout
    # is a total timeout, so the server must close us within ~10s.
    start = time.time(); alive = list(socks)
    while alive and time.time() - start < 20:
        nxt = []
        for s in alive:
            try:
                s.sendall(b"X-a: b\r\n")
                nxt.append(s)
            except OSError:
                pass
        alive = nxt
        time.sleep(1)
    # A send can succeed into the kernel buffer after the peer closed: probe with recv.
    still = 0
    for s in alive:
        s.setblocking(False)
        try:
            if s.recv(1) != b"":
                still += 1
        except BlockingIOError:
            still += 1
        except OSError:
            pass
    print(f"still_open_after_20s {still}", flush=True)
else:  # hold
    time.sleep(float(mode))
for s in socks:
    s.close()
PY

python3 "$TMP/slow.py" 127.0.0.1 "$PORT" 60 trickle >"$TMP/slow.out" &
SLOW_PID=$!
sleep 2
check "normal request during 60 slowloris connections" "$(fetch GET /index.html)" "200"
wait "$SLOW_PID" || true
cat "$TMP/slow.out" | sed 's/^/info - slowloris: /'
check "slowloris connections closed by server" "$(awk '/still_open/{print $2}' "$TMP/slow.out")" "0"

# More idle connections than worker_connections (512): the server may refuse
# while they are held but must recover once they go, without restarting.
python3 "$TMP/slow.py" 127.0.0.1 "$PORT" 600 6 >"$TMP/many.out" &
MANY_PID=$!
sleep 3
info "during 600 held connections: GET / -> $(fetch GET /index.html --max-time 2)"
wait "$MANY_PID" || true
info "many: $(cat "$TMP/many.out")"
recovered=""
for _ in $(seq 1 15); do
  [ "$(fetch GET /index.html --max-time 2)" = 200 ] && { recovered=yes; break; }
  sleep 1
done
check "serves again after 600 connections close" "$recovered" "yes"
check "not OOM-killed" "$(docker inspect -f '{{.State.OOMKilled}}' "$CID")" "false"
check "no restart from load" "$(docker inspect -f '{{.RestartCount}}' "$CID")" "0"
procs="$(docker exec "$CID" sh -c 'ls -d /proc/[0-9]* | wc -l' | xargs)"
info "processes in container: $procs (pids limit 32)"
mem="$(docker stats --no-stream --format '{{.MemUsage}}' "$CID")"
info "memory after load: $mem"

# --- image contents ------------------------------------------------------------------
webroot="$(docker exec "$CID" sh -c 'cd /usr/share/nginx/html && find . \( -type f -o -type l \) | sort' | xargs)"
check "web root holds only the dist files" "$webroot" \
  "./.git/config ./.secret ./assets/$HASH/.hidden ./assets/$HASH/app.css ./assets/$HASH/app.js ./icons/icon.png ./index.html ./manifest.webmanifest ./passwd-link ./sw.js"
check "no setuid/setgid files" \
  "$(docker exec "$CID" sh -c 'find / -xdev -type f -perm /6000 2>/dev/null' | xargs)" ""
check "nothing world-writable outside /tmp" \
  "$(docker exec "$CID" sh -c 'find / -xdev -perm -0002 ! -type l ! -path "/tmp" ! -path "/tmp/*" 2>/dev/null' | xargs)" ""
check "nothing owned by uid 101 outside /tmp" \
  "$(docker exec "$CID" sh -c 'find / -xdev -user 101 ! -path "/tmp" ! -path "/tmp/*" 2>/dev/null' | xargs)" ""
for d in /var/tmp /var/cache/nginx /run /var/run; do
  check "cannot write in $d" "$(docker exec "$CID" sh -c "touch $d/x 2>/dev/null && echo writable || echo ro")" "ro"
done
check "no build leftovers (node, npm, package.json, src)" \
  "$(docker exec "$CID" sh -c 'ls -d /src /usr/local/bin/node /usr/local/bin/npm 2>/dev/null; find / -xdev \( -name package.json -o -name "*.mjs" -o -name Dockerfile -o -name compose.yaml -o -name .dockerignore \) 2>/dev/null' | xargs)" ""
check "no default site config or html" \
  "$(docker exec "$CID" sh -c 'ls /etc/nginx/conf.d /usr/share/nginx/html/50x.html /docker-entrypoint.sh 2>/dev/null' | xargs)" ""
check "image user" "$(docker image inspect -f '{{.Config.User}}' "$IMAGE")" "101:101"
check "image exposes only 8080" "$(docker image inspect -f '{{json .Config.ExposedPorts}}' "$IMAGE")" '{"8080/tcp":{}}'
info "image env: $(docker image inspect -f '{{json .Config.Env}}' "$IMAGE")"
check "apk binary gone" "$(docker exec "$CID" sh -c 'command -v apk; ls /sbin/apk /usr/bin/apk /usr/sbin/apk /bin/apk 2>/dev/null; find / -xdev -name "apk*" -type f -perm -0100 2>/dev/null' | xargs)" ""
check "no apk.static" "$(docker exec "$CID" sh -c 'find / -xdev -name "apk.static" 2>/dev/null' | xargs)" ""
# libapk without the binary is not a usable package manager: info only.
info "apk leftovers: $(docker exec "$CID" sh -c 'find / -xdev -name "libapk*" 2>/dev/null; ls -d /lib/apk 2>/dev/null' | xargs)"
info "shell present: $(docker exec "$CID" sh -c 'readlink -f /bin/sh')"
# Expected client-error noise is filtered (including the [crit] disable_symlinks
# logs for the fixture's passwd-link); anything left is printed.
docker logs "$CID" 2>&1 >/dev/null | grep -iE '\[(error|crit|alert|emerg)\]' \
  | grep -vE 'client sent|client intended|request URI is too large|header or cookie too large|worker_connections are not enough|is forbidden|No such file|too large body|invalid|not found|passwd-link.*Symbolic link loop' \
  >"$TMP/errlog" || true
sed 's/^/info - unexpected log line: /' "$TMP/errlog"
check "no unexpected errors in nginx log during the probes" "$(wc -l <"$TMP/errlog" | xargs)" "0"

# --- plain docker run (no --read-only, no tmpfs, no cap drop) -----------------
# Without compose's restrictions uid 101 must still be unable to write anywhere
# outside /tmp.
PLAIN="${PROJECT}-plain"
EXTRA_CONTAINERS+=("$PLAIN")
docker run -d --name "$PLAIN" "$IMAGE" >/dev/null
PCID="$PLAIN"
for _ in $(seq 1 20); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$PLAIN")" = healthy ] && break; sleep 1; done
check "plain run: healthy" "$(docker inspect -f '{{.State.Health.Status}}' "$PLAIN")" "healthy"
check "plain run: runs as 101" "$(docker exec "$PLAIN" id -u)" "101"
check "plain run: ReadonlyRootfs off (precondition)" "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$PLAIN")" "false"
check "plain run: nothing writable by uid 101 outside /tmp" \
  "$(docker exec "$PLAIN" sh -c 'find / -xdev ! -path /tmp ! -path "/tmp/*" 2>/dev/null | while read -r f; do
       case "$(readlink "$f")" in /dev/*|/proc/*) continue;; esac; [ -w "$f" ] && echo "$f"; done' | xargs)" ""
info "plain run: symlinks into /dev: $(docker exec "$PLAIN" sh -c 'find / -xdev -type l 2>/dev/null | while read -r f; do case "$(readlink "$f")" in /dev/*) echo "$f";; esac; done' | xargs)"
for p in /usr/share/nginx/html/x /usr/share/nginx/html/index.html /etc/nginx/nginx.conf /etc/nginx/x \
         /var/cache/nginx/x /var/tmp/x /var/run/x /run/x /var/log/nginx/x /x /home/x /root/x; do
  if docker exec "$PLAIN" sh -c "echo x >> $p" 2>/dev/null; then bad "plain run: write to $p succeeded"
  else ok "plain run: cannot write $p"; fi
done
check "plain run: no setuid/setgid files" \
  "$(docker exec "$PLAIN" sh -c 'find / -xdev -type f -perm /6000 2>/dev/null' | xargs)" ""
check "plain run: serves index" "$(docker exec "$PLAIN" wget -q -O - http://127.0.0.1:8080/index.html | grep -c fixture)" "1"
check "plain run: nginx pid file is in /tmp" \
  "$(docker exec "$PLAIN" sh -c 'ls /tmp/nginx.pid')" "/tmp/nginx.pid"
docker rm -f "$PLAIN" >/dev/null

# --- healthcheck must fail without the index page --------------------------------
check "healthcheck fetches the index page" \
  "$(docker image inspect -f '{{json .Config.Healthcheck.Test}}' "$IMAGE" | grep -c 'index.html')" "1"
NOIDX_DIST="$TMP/dist-noindex"; cp -R "$DIST" "$NOIDX_DIST"; rm "$NOIDX_DIST/index.html"
NOIDX_IMAGE="${IMAGE}-noindex"; EXTRA_IMAGES+=("$NOIDX_IMAGE")
docker build -q -f "$ROOT/web/Dockerfile" -t "$NOIDX_IMAGE" --build-context "dist=$NOIDX_DIST" "$ROOT" >/dev/null
check "healthcheck command fails without index (exec)" \
  "$(docker run --rm --read-only --tmpfs /tmp --entrypoint sh "$NOIDX_IMAGE" -c \
     'nginx -e stderr -c /etc/nginx/nginx.conf >/dev/null 2>&1 & sleep 1; wget -q -O /dev/null http://127.0.0.1:8080/index.html; echo $?')" "1"
NOIDX="${PROJECT}-noindex"; EXTRA_CONTAINERS+=("$NOIDX")
docker run -d --name "$NOIDX" --read-only --tmpfs /tmp --cap-drop ALL \
  --health-interval 1s --health-start-period 0s --health-retries 2 --health-timeout 2s "$NOIDX_IMAGE" >/dev/null
for _ in $(seq 1 20); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$NOIDX")" = unhealthy ] && break; sleep 1; done
check "container without index page reports unhealthy" "$(docker inspect -f '{{.State.Health.Status}}' "$NOIDX")" "unhealthy"
check "...while nginx itself is up (/healthz)" "$(docker exec "$NOIDX" wget -q -O - http://127.0.0.1:8080/healthz)" "ok"
docker rm -f "$NOIDX" >/dev/null
# An empty index.html still serves 200, so health stays green. Info only.
EMPTY_DIST="$TMP/dist-empty"; cp -R "$DIST" "$EMPTY_DIST"; : >"$EMPTY_DIST/index.html"
info "empty index.html health exit: $(docker run --rm --read-only --tmpfs /tmp --entrypoint sh -v "$EMPTY_DIST/index.html:/usr/share/nginx/html/index.html:ro" "$IMAGE" -c \
  'nginx -e stderr -c /etc/nginx/nginx.conf >/dev/null 2>&1 & sleep 1; wget -q -O /dev/null http://127.0.0.1:8080/index.html; echo $?')"

# --- .dockerignore: secrets never reach the build context ---------------------------
# Copies the real .dockerignore into a throwaway context full of planted files
# and exports what BuildKit sends (no image is created).
CTX="$TMP/ctx"; PROBE="$TMP/probe"; mkdir -p "$CTX" "$PROBE"
cp "$ROOT/.dockerignore" "$CTX/.dockerignore"
plant() { for f in "$@"; do mkdir -p "$CTX/$(dirname "$f")"; echo "PLANTED $f" >"$CTX/$f"; done; }
MUST_KEEP=(web/fonts/a.woff2 package.json package-lock.json tsconfig.json src/lib/a.ts src/lib/sub/b.ts src/app.css static/favicon.png
           web/app.js web/nginx.conf web/fonts/x.woff2 web/build.mjs web/index.html web/sub/page.js)
MUST_DROP=(.env .git/config .npmrc secrets.json src/routes/+page.svelte static/other.png src-tauri/key
           web/.env web/.env.local web/.env.production web/.npmrc web/.git/HEAD web/.aws/credentials web/sub/.secret
           web/sub/dir/.env src/lib/.env src/lib/.npmrc web/.ssh/id_ed25519 web/.DS_Store
           web/key.pem web/sub/server.key web/cert.crt web/x.cer web/a.p12 web/a.pfx web/a.jks web/a.keystore
           web/id_rsa web/id_rsa.pub web/sub/id_ed25519 web/id_ed25519.pub src/lib/id_rsa src/lib/tls.key
           web/Dockerfile web/compose.yaml web/compose.override.yml web/compose.prod.yaml web/other.conf
           web/fonts/key.pem web/fonts/.env web/fonts/id_rsa
           web/test/container.sh web/test/x.mjs web/node_modules/x/index.js src/lib/node_modules/y.js node_modules/z.js)
# SSH private keys: .dockerignore says it keeps "key and certificate material"
# out, and web/build.mjs copies web/fonts/ wholesale into the public site.
SSH_KEYS=(web/id_ecdsa web/id_dsa web/fonts/id_ecdsa web/fonts/id_ecdsa_sk web/fonts/id_ed25519_sk)
MAYBE=(web/KEY.PEM web/Server.Key web/credentials.json web/secrets.env web/putty.ppk
       web/key.gpg web/sub/Dockerfile web/sub/nginx.conf web/.dockerignore web/Dockerfile.dockerignore)
plant "${MUST_KEEP[@]}" "${MUST_DROP[@]}" "${SSH_KEYS[@]}" "${MAYBE[@]}"
printf 'FROM scratch\nCOPY . /\n' >"$PROBE/Dockerfile"
docker build -q -f "$PROBE/Dockerfile" --output "type=local,dest=$TMP/ctxout" "$CTX" >/dev/null
for f in "${MUST_KEEP[@]}"; do
  [ -f "$TMP/ctxout/$f" ] && ok ".dockerignore keeps $f" || bad ".dockerignore drops needed file $f"
done
for f in "${MUST_DROP[@]}"; do
  [ -e "$TMP/ctxout/$f" ] && bad ".dockerignore lets $f into the build context" || ok ".dockerignore excludes $f"
done
for f in "${SSH_KEYS[@]}"; do
  [ -e "$TMP/ctxout/$f" ] && bad ".dockerignore lets SSH private key $f into the build context" || ok ".dockerignore excludes $f"
done
for f in "${MAYBE[@]}"; do
  [ -e "$TMP/ctxout/$f" ] && info ".dockerignore lets $f through" || info ".dockerignore excludes $f"
done
check "no .dockerignore itself in context" "$([ -e "$TMP/ctxout/.dockerignore" ] && echo present || echo absent)" "absent"
check "no per-Dockerfile ignore overriding the root one" \
  "$(ls "$ROOT/web/Dockerfile.dockerignore" "$ROOT/web/.dockerignore" 2>/dev/null | xargs)" ""

# --- shutdown and restart ------------------------------------------------------------
t0="$(date +%s)"
docker stop -t 10 "$CID" >/dev/null
t1="$(date +%s)"
check "docker stop exits 0 (STOPSIGNAL)" "$(docker inspect -f '{{.State.ExitCode}}' "$CID")" "0"
if [ $((t1 - t0)) -lt 8 ]; then ok "docker stop finished in $((t1 - t0))s"; else bad "docker stop took $((t1 - t0))s (killed by timeout?)"; fi
check "no emerg/alert on stop" "$(docker logs "$CID" 2>&1 | grep -ciE '\[(emerg|alert)\]' || true)" "0"

docker start "$CID" >/dev/null
check "healthy again after docker start" "$(start_and_wait)" "healthy"
check "serves after restart" "$(fetch GET /index.html)" "200"
security_headers "after restart"

t0="$(date +%s)"
docker kill -s TERM "$CID" >/dev/null
for _ in $(seq 1 10); do [ "$(docker inspect -f '{{.State.Running}}' "$CID")" = false ] && break; sleep 0.5; done
t1="$(date +%s)"
check "SIGTERM stops nginx" "$(docker inspect -f '{{.State.Running}}' "$CID")" "false"
check "SIGTERM exit code 0" "$(docker inspect -f '{{.State.ExitCode}}' "$CID")" "0"
if [ $((t1 - t0)) -lt 5 ]; then ok "SIGTERM shutdown in $((t1 - t0))s"; else bad "SIGTERM shutdown took $((t1 - t0))s"; fi

# A crash (master killed from inside) must be restarted by the policy, under
# the same limits.
docker start "$CID" >/dev/null
check "healthy before crash" "$(start_and_wait)" "healthy"
# PID 1 ignores SIGKILL from inside its namespace; nginx's own TERM handler
# exits, which Docker did not initiate, so unless-stopped must restart it.
docker exec "$CID" kill -TERM 1 || true
for _ in $(seq 1 20); do
  [ "$(docker inspect -f '{{.RestartCount}}' "$CID")" -ge 1 ] && break; sleep 0.5
done
check "restart policy restarts after crash" "$(docker inspect -f '{{.RestartCount}}' "$CID" | awk '{print ($1>=1)?"yes":"no"}')" "yes"
check "healthy after crash restart" "$(start_and_wait)" "healthy"
check "serves after crash restart" "$(fetch GET /index.html)" "200"
check "after restart: uid 101" "$(docker exec "$CID" sh -c 'awk "/^Uid:/{print \$2}" /proc/1/status')" "101"
check "after restart: no caps" "$(docker exec "$CID" sh -c 'awk "/^CapEff:/{print \$2}" /proc/1/status')" "0000000000000000"
check "after restart: NoNewPrivs" "$(docker exec "$CID" sh -c 'awk "/^NoNewPrivs:/{print \$2}" /proc/1/status')" "1"
check "after restart: read-only root" \
  "$(docker exec "$CID" sh -c 'touch /x 2>/dev/null && echo writable || echo ro')" "ro"
check "after restart: memory limit" "$(docker inspect -f '{{.HostConfig.Memory}}' "$CID")" "$((64 * 1024 * 1024))"
check "after restart: pids limit" "$(docker inspect -f '{{.HostConfig.PidsLimit}}' "$CID")" "32"
check "after restart: stale pid file did not block start" \
  "$(docker logs "$CID" 2>&1 | grep -c 'nginx.pid' || true)" "0"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]
