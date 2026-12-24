# The build box: what a site's build and upload run in (../build.ts), one
# throwaway container a step. ../image.ts builds it.
#
# Nothing of the app's is in it: no code, no env, no secrets. The site's own
# code arrives as a tar into a volume, and a framework package no registry
# serves arrives with it as a tarball the repository vendors, since a `link:`
# dependency resolves only on the machine that linked it.
#
# Every step runs as uid 1000, the base image's `node`.
#
# Node is the base because wrangler runs under Node; Bun is copied in at the
# version the framework is developed on, for `bun install` and `bun x site-kit`.
FROM oven/bun:1.4.5 AS bun

FROM node:22-bookworm-slim
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx

# The upload runs this wrangler, pinned here, and never the one a site's
# node_modules holds: the step that sees the token runs no code the site's
# repository chose.
ARG WRANGLER_VERSION=4.145.0
RUN npm install --global --no-fund --no-audit "wrangler@${WRANGLER_VERSION}" \
 && npm cache clean --force

COPY build.sh wrangler-config.mjs /opt/build-box/
RUN chmod 0755 /opt/build-box/build.sh

ENV WRANGLER_SEND_METRICS=false \
    CI=1 \
    HOME=/tmp
WORKDIR /src
