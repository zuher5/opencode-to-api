#!/data/data/com.termux/files/usr/bin/bash
# Shared lifecycle flow for the managed Termux task and start widget.
source "$(dirname "$(readlink -f -- "${BASH_SOURCE[0]}")")/opapi-common.sh"
opapi_start
