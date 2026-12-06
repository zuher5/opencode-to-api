#!/data/data/com.termux/files/usr/bin/bash
source "$(dirname "$(readlink -f -- "${BASH_SOURCE[0]}")")/opapi-common.sh"
if STATUS="$(cli status 2>&1)"; then notify "$STATUS"; else notify "$STATUS"; exit 1; fi
