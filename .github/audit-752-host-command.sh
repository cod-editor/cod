#!/bin/bash
set -euo pipefail
[[ $# == 1 ]] || exit 2
case "$1" in bootstrap|metrics|state|prior-status|status|stage|activate|diagnostics) ;; *) exit 2 ;; esac
exec /usr/bin/ssh -F "$COD752_SSH_CONFIG" "$COD752_SSH_ALIAS" '$HOME/.cod752/guest-control.sh' "$1"
