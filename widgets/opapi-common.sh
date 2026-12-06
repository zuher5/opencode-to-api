#!/data/data/com.termux/files/usr/bin/bash
# UI only. Process ownership and dependency management live in the Node CLI.
set -eu
OPAPI_WIDGET_FILE="$(readlink -f -- "${BASH_SOURCE[0]}")"
OPAPI_CLI_ROOT="$(cd "$(dirname "$OPAPI_WIDGET_FILE")/.." && pwd -P)"
OPAPI_NODE_BIN="${OPAPI_NODE_BIN:-$(command -v node)}"
cli() { "$OPAPI_NODE_BIN" "$OPAPI_CLI_ROOT/src/cli.js" "$@"; }
notify() {
    printf '%s\n' "$1"
    if command -v termux-toast >/dev/null 2>&1; then termux-toast "$1" || true; fi
}
