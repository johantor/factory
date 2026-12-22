#!/usr/bin/env bash
# Fails when shipped files changed since the base branch without a new version and changelog entry.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

base="$(git merge-base "origin/${GITHUB_BASE_REF:-main}" HEAD)"
if git diff --quiet "$base" -- src images examples; then
  echo "No shipped files changed."
  exit 0
fi

read_json() { node -p "const file = JSON.parse(require('fs').readFileSync(0, 'utf8')); $1"; }
old="$(git show "$base:package.json" | read_json file.version)"
new="$(read_json file.version <package.json)"
fail() { echo "FAIL: $1 (AGENTS.md, Version and changelog)" >&2; exit 1; }

[ "$old" != "$new" ] || fail "shipped files changed, but the version is still $new"
[ "$new $new" = "$(read_json "file.version + ' ' + file.packages[''].version" <package-lock.json)" ] || fail "package-lock.json has another version than package.json"
# Read from the diff, so an entry of an earlier version does not count.
[[ "$(git diff --no-color --no-ext-diff "$base" -- CHANGELOG.md)" == *$'\n'"+## [$new]"* ]] || fail "CHANGELOG.md has no new entry for $new"
echo "Version $old -> $new, with a changelog entry."
