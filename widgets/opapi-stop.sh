#!/data/data/com.termux/files/usr/bin/bash
source "$(dirname "$(readlink -f -- "${BASH_SOURCE[0]}")")/opapi-common.sh"
cli stop
clear_notification
