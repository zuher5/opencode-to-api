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
clear_notification() {
    if command -v termux-notification-remove >/dev/null 2>&1; then
        termux-notification-remove opapi >/dev/null 2>&1 || true
    fi
}
shell_quote() { printf "'%s'" "${1//\'/\'\\\'\'}"; }
opapi_start() {
    local result url stop_action
    if ! result="$(cli start --json 2>&1)"; then
        clear_notification
        case "$result" in
            *'Lifecycle is locked:'*) notify 'opencode-to-api startup busy; retry shortly. See: opapi logs' ;;
            *) notify 'opencode-to-api startup failed. See: opapi logs' ;;
        esac
        return 1
    fi
    # Never echo CLI output: malformed JSON and errors may contain private data.
    # Lifecycle endpoints are HTTP origins, without credentials or key-bearing
    # paths, queries or fragments. Preserve the actual published port exactly.
    if ! url="$(printf '%s' "$result" | "$OPAPI_NODE_BIN" -e '
        let text = "";
        process.stdin.on("data", bytes => text += bytes);
        process.stdin.on("end", () => {
            try {
                const data = JSON.parse(text);
                if (data?.ready !== true || typeof data.url !== "string" ||
                    !/^https?:\/\//.test(data.url) || /[\s\\\u0000-\u001f\u007f]/.test(data.url)) throw Error();
                const url = new URL(data.url);
                if (url.username || url.password || url.search || url.hash || url.pathname !== "/") throw Error();
                process.stdout.write(data.url);
            } catch { process.exitCode = 1; }
        });
    ' 2>/dev/null)"; then
        clear_notification
        notify 'opencode-to-api readiness response invalid. See: opapi logs'
        return 1
    fi
    if command -v termux-wake-lock >/dev/null 2>&1; then termux-wake-lock >/dev/null 2>&1 || true; fi
    notify "opencode-to-api ready at $url"
    if command -v termux-notification >/dev/null 2>&1; then
        stop_action="$(shell_quote "$BASH") $(shell_quote "$OPAPI_CLI_ROOT/widgets/opapi-stop.sh")"
        termux-notification --id opapi --ongoing --title 'opencode-to-api' \
            --content "Ready at $url" --button1 'Stop' --button1-action "$stop_action" >/dev/null 2>&1 || true
    fi
    if command -v termux-open-url >/dev/null 2>&1; then termux-open-url "$url" >/dev/null 2>&1 || true; fi
}
