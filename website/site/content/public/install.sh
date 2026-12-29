#!/bin/sh
# Installs fli, the FrontierJS command line, from the newest release.
#
#   curl -fsSL https://frontierjs.com/install.sh | sh
#
# It downloads the release and runs the installer inside it, so this file knows
# no version and no dependency. Everything runs from main(), on the last line:
# a download cut short then defines a function and runs nothing.
set -eu

MANIFEST=https://raw.githubusercontent.com/frontierJS/frontierjs/main/packages/cli/package.json
HOST=https://packages.frontierjs.com

fail() { printf '\n✗ %s\n' "$1" >&2; exit 1; }

main() {
  # A shell opened before Bun was installed does not have it on PATH.
  command -v bun >/dev/null 2>&1 || PATH="${BUN_INSTALL:-$HOME/.bun}/bin:$PATH"
  command -v bun >/dev/null 2>&1 || fail "FrontierJS runs on Bun. Install it, then run this again:
  curl -fsSL https://bun.sh/install | bash"

  version=$(curl -fsSL "$MANIFEST" | sed -n 's/^  "version": "\([^"]*\)".*/\1/p' | head -n 1)
  [ -n "$version" ] || fail "Could not read the newest fli version from GitHub."

  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT

  printf 'Downloading fli %s\n' "$version"
  # Only a 404 means the release is missing. Anything else is the way there: a
  # proxy that refuses the host answers 403, and no connection answers 000.
  url="$HOST/@frontierjs/cli@$version/frontierjs-cli-$version.tgz"
  status=$(curl -fsSL "$url" -o "$work/cli.tgz" -w '%{http_code}') || case "$status" in
    404) fail "fli $version is not up yet. A release may be in progress, so try again in a few minutes." ;;
    *)   fail "Could not download fli $version (HTTP status $status, curl's message is above).
  $url
  If a proxy or firewall limits this machine, it has to allow packages.frontierjs.com." ;;
  esac
  tar -xzf "$work/cli.tgz" -C "$work"
  bun "$work/package/core/install-host.js"
}

main
