#!/usr/bin/env bash
# Check a running site from outside: deploy/schaffhausen/verify-site.sh https://schaffhausen.live
set -uo pipefail
curl() { command curl ${CURL_OPTS:-} "$@"; }   # CURL_OPTS=-k trusts a self-signed certificate (tests only)
base="${1:?usage: verify-site.sh https://schaffhausen.live}"; base="${base%/}"
fail=0
check() { # name, ok
  if [[ "$2" == ok ]]; then echo "  ok    $1"; else echo "  FAIL  $1"; fail=1; fi
}
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$@"; }

echo "Site $base"
check "page answers 200" "$([[ $(code "$base/") == 200 ]] && echo ok)"
scene="$base/generated/schaffhausen-altstadt-tiles/scene.json"
check "scene manifest answers 200" "$([[ $(code "$scene") == 200 ]] && echo ok)"
check "scene manifest is JSON of the right kind" "$(curl -s --max-time 20 "$scene" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("ok" if d.get("kind")=="city-tiles" else "")' 2>/dev/null)"
check "scene manifest is revalidated at each visit" "$(curl -sI "$scene" | grep -qi '^cache-control:.*no-cache' && echo ok)"
tile="$(curl -s "$scene" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["tiles"][0]["file"])' 2>/dev/null)"
check "a tile answers 200 and is cached for a year" "$([[ -n "$tile" && $(curl -sI "$base/generated/schaffhausen-altstadt-tiles/$tile" | grep -ci 'max-age=31536000') -ge 1 ]] && echo ok)"
check "files are compressed" "$(curl -sI -H 'Accept-Encoding: gzip' "$base/" | grep -qi '^content-encoding: gzip' && echo ok)"
today="$(TZ=Europe/Zurich date +%F)"
events="$base/api/events/?from_date=$today&to_date=$today&lang=de&region=schaffhausen"
check "agenda path answers with events JSON" "$(curl -s --max-time 20 "$events" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("ok" if isinstance(d.get("events"),list) else "")' 2>/dev/null)"
check "agenda path refuses POST" "$([[ $(code -X POST "$base/api/events/") == 405 ]] && echo ok)"
check "no other /api path exists" "$([[ $(code "$base/api/other/") == 404 ]] && echo ok)"
echo "Data sources the browser calls itself (must answer for any site):"
for u in "https://baustellen.shpower.ch/rest/data/geojson/Ausfuehrung_Tiefbau" "https://skidata.parkhaus-sh.ch/live"; do
  allow="$(curl -sI --max-time 20 -H "Origin: $base" "$u" | tr -d '\r' | grep -i '^access-control-allow-origin' | cut -d' ' -f2)"
  check "$u allows $base ($allow)" "$([[ "$allow" == "*" || "$allow" == "$base" ]] && echo ok)"
done
exit $fail
