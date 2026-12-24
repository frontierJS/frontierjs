#!/bin/sh
# The build step, in the site's directory: `site-kit build`, then the site's own
# Sierra writes the wrangler config the upload step reads. Runs with no network
# and no token (../build.ts). `--bun` runs site-kit on Bun, not
# the image's Node, which refuses the .ts files a vendored package ships (ksite).
#   build.sh [--preview]
set -eu
if [ "${1:-}" = "--preview" ]; then
  bun x --bun site-kit build . --preview
  bun /opt/build-box/wrangler-config.mjs . --preview
else
  bun x --bun site-kit build .
  bun /opt/build-box/wrangler-config.mjs .
fi
