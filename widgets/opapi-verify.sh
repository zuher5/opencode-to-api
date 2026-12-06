#!/data/data/com.termux/files/usr/bin/bash
source "$(dirname "$(readlink -f -- "${BASH_SOURCE[0]}")")/opapi-common.sh"
cli verify --quick
