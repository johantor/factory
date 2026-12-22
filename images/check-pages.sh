#!/usr/bin/env bash
# Starts the site through crew's site runner, loads each page given as an argument, and stops the
# site. Crew takes any response as "up", so an error page has to be caught here.
set -uo pipefail

site=/opt/crew/plugin/scripts/site.sh
url="$(sed -n 's/^runUrl:[[:space:]]*//p' .claude/crew.md | head -n 1 | tr -d '\r')"
url="${url%/}"

state="$(bash "$site" start)"
if [ "$state" != ready ]; then
  echo "the site did not start: $state"
  bash "$site" stop
  exit 1
fi

failed=0
for page in "$@"; do
  status="$(curl -ksL -o /tmp/page -w '%{http_code}' --max-time 120 "$url$page")"
  echo "$status $page"
  case "$status" in
    2*) ;;
    *) failed=1; head -c 2000 /tmp/page; echo ;;
  esac
done
[ "$failed" -eq 0 ] || tail -n 40 /tmp/crew-site-*/log
echo "site: $(bash "$site" stop)"
exit "$failed"
