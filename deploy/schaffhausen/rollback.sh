#!/usr/bin/env bash
# Go back to the release before the current one (run on the server with sudo).
set -euo pipefail
# One step on Linux (GNU mv -T renames over the symlink); elsewhere (a local test) two steps.
switch() { mv -T "$1/current.next" "$1/current" 2>/dev/null || { rm -f "$1/current"; mv "$1/current.next" "$1/current"; }; }
root="${SITE_BASE:-/var/www/schaffhausen.live}"
current="$(readlink "$root/current" | xargs basename)"
previous="$(ls -1t "$root/releases" | grep -vx "$current" | head -1 || true)"
[[ -n "$previous" ]] || { echo "no earlier release" >&2; exit 1; }
ln -sfn "releases/$previous" "$root/current.next"
switch "$root"
echo "was $current, now serving $previous"
