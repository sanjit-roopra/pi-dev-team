#!/bin/sh
# Prints "<release> <installer sha256>" for the newest safe-chain release that is at least 7 days old and newer than
# the one in .github/actions/safe-chain/action.yml. Prints nothing when there is none.
# Fails if the installer's checksum does not match the one Aikido publishes in its README.
set -eu
repo=AikidoSec/safe-chain
action="$(dirname "$0")/../actions/safe-chain/action.yml"

current="$(sed -nE 's/^ *RELEASE: *([0-9.]+) *$/\1/p' "$action")"
[ -n "$current" ] || { echo "RELEASE not found in $action" >&2; exit 1; }

# Wait 7 days after a release, as Dependabot does: most malicious versions are caught and pulled within days.
release="$(gh api "repos/$repo/releases?per_page=30" --jq '[.[] | select((.draft or .prerelease) | not)
  | select((.published_at | fromdateiso8601) <= (now - 7 * 86400))][0].tag_name // empty')"
[ -n "$release" ] || { echo "no release older than 7 days" >&2; exit 0; }
echo "$release" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "unexpected release name: $release" >&2; exit 1; }
if [ "$release" = "$current" ] || [ "$(printf '%s\n%s\n' "$current" "$release" | sort -V | tail -1)" != "$release" ]; then
  echo "safe-chain $current is up to date (newest release past the wait: $release)" >&2
  exit 0
fi

actual="$(curl -fsSL "https://github.com/$repo/releases/download/$release/install-safe-chain.sh" | sha256sum | cut -d' ' -f1)"

# The README on main names the latest release's checksum. Once a newer release is out, the README at that newer
# tag names it instead, so look on main first and then at each tag.
documented=""
for ref in main $(gh api "repos/$repo/releases?per_page=30" --jq '.[].tag_name'); do
  documented="$(gh api "repos/$repo/contents/README.md?ref=$ref" --jq .content | base64 -d \
    | grep -A1 -F "download/$release/install-safe-chain.sh -o" | grep -oE '[0-9a-f]{64}' | head -1 || true)"
  [ -n "$documented" ] && break
done
[ -n "$documented" ] || { echo "no checksum for $release in $repo's README" >&2; exit 1; }
[ "$actual" = "$documented" ] || { echo "installer $release: sha256 $actual, README says $documented" >&2; exit 1; }

echo "$release $actual"
