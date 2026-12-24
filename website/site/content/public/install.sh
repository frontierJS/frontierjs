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
  curl -fsSL "$HOST/@frontierjs/cli@$version/frontierjs-cli-$version.tgz" -o "$work/cli.tgz" \
    || fail "fli $version is not up yet. A release may be in progress, so try again in a few minutes."
  tar -xzf "$work/cli.tgz" -C "$work"
  bun "$work/package/core/install-host.js"
}

main
