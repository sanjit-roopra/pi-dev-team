#!/bin/sh
# Usage: set-safe-chain-release.sh <release> <installer sha256>
set -eu
echo "$1" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "bad release: $1" >&2; exit 1; }
echo "$2" | grep -qE '^[0-9a-f]{64}$' || { echo "bad sha256: $2" >&2; exit 1; }
action="$(dirname "$0")/../actions/safe-chain/action.yml"
sed -i.bak -E "s/^( *RELEASE: *).*/\1$1/; s/^( *INSTALLER_SHA256: *).*/\1$2/" "$action"
rm "$action.bak"
grep -qE "^ *RELEASE: $1\$" "$action" && grep -qE "^ *INSTALLER_SHA256: $2\$" "$action"
