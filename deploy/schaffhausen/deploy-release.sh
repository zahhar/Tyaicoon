#!/usr/bin/env bash
# Put a package on the server and switch to it (run on the Ubuntu host as root or with sudo):
#
#   sudo deploy-release.sh schaffhausen.live-20261220-b2c31db.tar.gz [expected-sha256]
#
# The package is unpacked next to the earlier ones in /var/www/schaffhausen.live/releases/, `current` is switched to it in one step (a
# visitor sees the old release or the new one, never a mixture) and the three newest releases are kept, so `rollback.sh` has something to go back to.
set -euo pipefail
# One step on Linux (GNU mv -T renames over the symlink); elsewhere (a local test) two steps.
switch() { mv -T "$1/current.next" "$1/current" 2>/dev/null || { rm -f "$1/current"; mv "$1/current.next" "$1/current"; }; }
root="${SITE_BASE:-/var/www/schaffhausen.live}"
tarball="${1:?usage: deploy-release.sh PACKAGE.tar.gz [sha256]}"
expected="${2:-}"

actual="$( { sha256sum "$tarball" 2>/dev/null || shasum -a 256 "$tarball"; } | cut -d' ' -f1)"
if [[ -n "$expected" && "$expected" != "$actual" ]]; then echo "checksum differs: $actual" >&2; exit 1; fi
echo "package sha256 $actual"

name="$(tar -tzf "$tarball" | sed -n 1p | cut -d/ -f1)"   # sed reads it all: head would end tar early and `pipefail` would stop the script
[[ "$name" == schaffhausen.live-* ]] || { echo "not a Schaffhausen package" >&2; exit 1; }
mkdir -p "$root/releases"
[[ -e "$root/releases/$name" ]] && { echo "$name is already on the server" >&2; exit 1; }
tar -xzf "$tarball" -C "$root/releases"
[[ -f "$root/releases/$name/index.html" && -f "$root/releases/$name/generated/schaffhausen-altstadt-tiles/scene.json" ]] || { echo "the package is incomplete" >&2; exit 1; }

ln -sfn "releases/$name" "$root/current.next"
switch "$root"
[[ $EUID -eq 0 ]] && chown -R root:root "$root/releases/$name" || true
find "$root/releases/$name" -type d -exec chmod 755 {} + && find "$root/releases/$name" -type f -exec chmod 644 {} +
ls -1dt "$root"/releases/*/ | tail -n +4 | xargs -r rm -rf
echo "now serving $name"
