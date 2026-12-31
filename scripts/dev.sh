#!/usr/bin/env bash
# Start the Yours dev servers.
#
# Node >= 22.19 is required (see package.json engines). The launcher never pins
# one installation: it takes the first compliant binary from YOURS_NODE_BIN,
# `node` on PATH, then versioned installs under ~/opt and ~/.hermes/tools.
# `--check` prints the chosen binary and exits without starting anything.
set -euo pipefail

cd "$(dirname "$0")/.."

node_ok() {
  local bin=$1 version major minor
  [ -x "$bin" ] || return 1
  version=$("$bin" -v 2>/dev/null) || return 1
  version=${version#v}
  major=${version%%.*}
  minor=${version#*.}
  minor=${minor%%.*}
  [[ $major =~ ^[0-9]+$ && $minor =~ ^[0-9]+$ ]] || return 1
  (( major > 22 || (major == 22 && minor >= 19) ))
}

candidates=()
if [ -n "${YOURS_NODE_BIN:-}" ]; then
  candidates+=("$YOURS_NODE_BIN")
fi
if node_on_path=$(command -v node 2>/dev/null); then
  candidates+=("$node_on_path")
fi
for bin in "$HOME"/opt/node-*/bin/node "$HOME"/.hermes/tools/node-*/bin/node; do
  if [ -x "$bin" ]; then
    candidates+=("$bin")
  fi
done

node_bin=""
for bin in "${candidates[@]}"; do
  if node_ok "$bin"; then
    node_bin=$bin
    break
  fi
done

if [ -z "$node_bin" ]; then
  echo "Node >= 22.19 not found. Install it or set YOURS_NODE_BIN=/path/to/node." >&2
  exit 1
fi

if [ "${1:-}" = "--check" ]; then
  echo "$node_bin"
  exit 0
fi

# Keep npm paired with the chosen Node, then start both dev servers.
export PATH="$(dirname "$node_bin"):$PATH"
exec npm run dev
