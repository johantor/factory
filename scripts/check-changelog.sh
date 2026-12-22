#!/usr/bin/env bash
# Fails when shipped files changed since the base branch without a new version and changelog entry.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

base="$(git merge-base "origin/${GITHUB_BASE_REF:-main}" HEAD)"
if git diff --quiet "$base" -- src images examples; then
  echo "No shipped files changed."
  exit 0
fi

version() { node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version'; }
old="$(git show "$base:package.json" | version)"
new="$(version <package.json)"
fail() { echo "FAIL: $1 (AGENTS.md, Version and changelog)" >&2; exit 1; }

[ "$old" != "$new" ] || fail "shipped files changed, but the version is still $new"
[ "$new" = "$(version <package-lock.json)" ] || fail "package-lock.json has another version than package.json"
grep -qF "## [$new]" CHANGELOG.md || fail "CHANGELOG.md has no entry for $new"
echo "Version $old -> $new, with a changelog entry."
