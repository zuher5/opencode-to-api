#!/data/data/com.termux/files/usr/bin/bash
source "$(dirname "$(readlink -f -- "${BASH_SOURCE[0]}")")/opapi-common.sh"
RESULT="$(cli start --json)" || exit 1
URL="$(printf '%s' "$RESULT" | "$OPAPI_NODE_BIN" -e 'let s="";process.stdin.on("data",b=>s+=b);process.stdin.on("end",()=>console.log(JSON.parse(s).url))')"
notify "opencode-to-api ready at $URL"
if command -v termux-open-url >/dev/null 2>&1; then termux-open-url "$URL/" || true; fi
