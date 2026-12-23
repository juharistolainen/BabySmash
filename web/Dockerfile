# BabySmash web: static site served by unprivileged nginx.
# Build from the repo root:  docker build -f web/Dockerfile -t babysmash-web .
# Base images are pinned as tag@sha256 multi-arch index digests.

# --- build: produce dist-web/ ---------------------------------------------
# Always on the builder's own platform: the output is the same static files for
# every architecture, and Node under emulation is slow.
FROM --platform=$BUILDPLATFORM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /src
COPY package.json package-lock.json ./
# --ignore-scripts: no install-time scripts from dependencies run in the build.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src/lib ./src/lib
COPY src/app.css ./src/app.css
COPY static/favicon.png ./static/favicon.png
COPY src-tauri/tauri.conf.json ./src-tauri/tauri.conf.json
COPY web ./web
RUN npm run web:build

# --- dist: just the static files ------------------------------------------
# A separate stage so the test script can swap in a prebuilt directory with
# `--build-context dist=<dir>`.
FROM scratch AS dist
COPY --from=build /src/dist-web/ /

# --- hardened root filesystem ----------------------------------------------
FROM nginxinc/nginx-unprivileged:alpine-slim@sha256:a8cb0f33d51fa107c96fd2bd3a71aaf564ec131e9d2bdf8700944f0ed8b170d7 AS rootfs

USER root
# Drop the stock entrypoint (it rewrites config at start), the default site
# and its html, and the apk binary (the /lib/apk database stays so image
# scanners can still list packages). Make the config tree, the unused nginx
# cache dir and /var/tmp root-owned and not writable by nginx. Only /tmp
# stays writable (compose mounts a tmpfs over it).
#
# First install Alpine security fixes newer than the pinned base. A cached
# layer hides later fixes: rebuild with --pull --no-cache to pick them up.
RUN apk upgrade --no-cache \
 && rm -rf /docker-entrypoint.sh /docker-entrypoint.d /etc/nginx/conf.d \
        /usr/share/nginx/html /sbin/apk \
 && chown -R -h root:root /etc/nginx /var/cache/nginx \
 && chmod -R go-w /etc/nginx /var/cache/nginx \
 && chmod 0755 /var/tmp

COPY --chown=0:0 --chmod=0644 web/nginx.conf /etc/nginx/nginx.conf
COPY --from=dist --chown=0:0 --chmod=u=rwX,go=rX / /usr/share/nginx/html/

# --- runtime --------------------------------------------------------------
# Flattened to one layer, so files replaced or removed above (old packages,
# apk) are really gone and add no size.
FROM scratch
COPY --from=rootfs / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

USER 101:101
EXPOSE 8080
STOPSIGNAL SIGQUIT
# Health means the site is served: fetch the real index page, so an empty or
# broken web root reports unhealthy. /healthz stays as a cheap liveness probe.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --start-interval=1s --retries=3 \
    CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/index.html"]
ENTRYPOINT ["nginx", "-e", "stderr", "-c", "/etc/nginx/nginx.conf"]
CMD []
