#!/usr/bin/env bash
# Prints one version's section of CHANGELOG.md, without its heading: scripts/release-notes.sh 0.2.0
set -euo pipefail
notes="$(awk -v heading="## [$1]" '
  /^## \[/ { found = index($0, heading) == 1; next }
  found
' "$(dirname "$0")/../CHANGELOG.md")"
[ -n "$notes" ] || { echo "CHANGELOG.md has no entry for $1" >&2; exit 1; }
printf '%s\n' "$notes"
