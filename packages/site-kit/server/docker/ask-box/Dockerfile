# The Ask box: what one ask runs in (../ask.ts), in a throwaway container.
# ../image.ts builds it.
#
# It holds Claude Code and nothing else: no app code, no bun, no wrangler, no
# git. What arrives at run time is a copy of one draft's content, in a volume,
# and the Claude credential as env. It runs as uid 1000, the base image's `node`.
#
# A separate image from the build box on purpose. The build box runs a
# site's own code and must never be near the Claude credential; this one holds
# the credential and runs no site code, because an Ask has no shell: its tools
# are Read, Grep, Glob, Edit and Write, scoped to that folder
# (@frontierjs/claude's edit profile).
FROM node:22-bookworm-slim

# Pinned: an Ask's argv is written for this version's flags.
ARG CLAUDE_CODE_VERSION=2.1.341
RUN npm install --global --no-fund --no-audit "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force

# No updater, no telemetry, no error reports: a run reaches the model and nothing else.
ENV DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    CI=1 \
    HOME=/tmp
WORKDIR /ask
