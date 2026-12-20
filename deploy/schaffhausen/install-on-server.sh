#!/usr/bin/env bash
# One-step install of the Schaffhausen game on an Ubuntu server behind Caddy. Run as root on the server:
#
#   curl -fsSLO https://raw.githubusercontent.com/zahhar/Tyaicoon/schaffhausen/deploy/schaffhausen/install-on-server.sh
#   less install-on-server.sh                       # read it first
#   sudo bash install-on-server.sh                  # install the newest release
#   sudo bash install-on-server.sh --replace-site   # also switch off an existing `schaffhausen.live { ... }` block (see below)
#
# What it does, in order (it stops at the first problem and changes nothing it cannot undo):
#   1. installs Caddy from the official apt repository, if it is not installed;
#   2. downloads the release and its checksum from GitHub and checks the checksum;
#   3. puts the site's Caddy configuration in /etc/caddy/sites/schaffhausen.live.caddy and makes the main Caddyfile import /etc/caddy/sites/*.caddy
#      (the main Caddyfile is backed up first, and your other sites stay as they are);
#   4. unpacks the release under /var/www/schaffhausen.live/releases and switches `current` to it;
#   5. validates the configuration, reloads Caddy (a failing validation puts the backup back) and runs the checks.
#
# An existing block for schaffhausen.live in the main Caddyfile (for instance the redirect to brifli.ch) would clash with the new one. Without
# --replace-site the script stops and shows it; with --replace-site it comments that block out (every line gets "#~ " in front, nothing is deleted).
set -euo pipefail

REPO="${REPO:-zahhar/Tyaicoon}"
TAG="${TAG:-}"                      # empty: the newest release
REF="${REF:-schaffhausen}"          # branch or commit with the deploy/ files
BASE="${SITE_BASE:-/var/www/schaffhausen.live}"
DOMAIN="${DOMAIN:-schaffhausen.live}"
MAIN="/etc/caddy/Caddyfile"
replace=false; [[ "${1:-}" == "--replace-site" ]] && replace=true

[[ $EUID -eq 0 ]] || { echo "run as root (sudo bash $0)" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }

say "1. Caddy"
if ! command -v caddy >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gpg ca-certificates
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq -o Dpkg::Options::=--force-confold caddy
fi
caddy version

say "2. Release"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
if [[ -z "$TAG" ]]; then
  TAG="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"])')"
fi
echo "release $TAG"
assets="https://github.com/$REPO/releases/download/$TAG"
names="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/tags/$TAG" | python3 -c 'import json,sys; print(" ".join(a["name"] for a in json.load(sys.stdin)["assets"]))')"
pkg="$(tr ' ' '\n' <<<"$names" | grep -E '^schaffhausen\.live-.*\.tar\.gz$' | head -1)"
[[ -n "$pkg" ]] || { echo "no package in release $TAG" >&2; exit 1; }
curl -fsSL -o "$work/$pkg" "$assets/$pkg"
curl -fsSL -o "$work/$pkg.sha256" "$assets/$pkg.sha256"
( cd "$work" && sha256sum -c "$pkg.sha256" )
for f in Caddyfile deploy-release.sh rollback.sh verify-site.sh; do
  curl -fsSL -o "$work/$f" "https://raw.githubusercontent.com/$REPO/$REF/deploy/schaffhausen/$f"
done
chmod +x "$work"/*.sh

say "3. Caddy configuration"
mkdir -p /etc/caddy/sites
[[ -f "$MAIN" ]] || printf '# Main Caddyfile\n' > "$MAIN"
backup="$MAIN.backup-$(date +%Y%m%d-%H%M%S)"
cp -a "$MAIN" "$backup"; echo "backup: $backup"
existing="$(grep -nE "^[[:space:]]*(https?://)?(www\.)?${DOMAIN//./\\.}[[:space:],{]|^[[:space:]]*(https?://)?(www\.)?${DOMAIN//./\\.}\$" "$MAIN" | grep -v '^\s*[0-9]*:\s*#' || true)"
if [[ -n "$existing" ]]; then
  if ! $replace; then
    echo "The main Caddyfile already has a block for $DOMAIN:" >&2; echo "$existing" >&2
    echo "Run again with --replace-site to comment it out (reversible), or remove it yourself." >&2; exit 1
  fi
  awk -v dom="$DOMAIN" '
    function opens(s, t) { t = s; return gsub(/\{/, "{", t) }
    function closes(s, t) { t = s; return gsub(/\}/, "}", t) }
    depth == 0 && !off && $0 !~ /^[[:space:]]*#/ && index($0, dom) && $0 ~ /\{[[:space:]]*$/ { off = 1 }
    off { print "#~ " $0; depth += opens($0) - closes($0); if (depth <= 0) { off = 0; depth = 0 } next }
    { print }' "$backup" > "$MAIN"
  echo "commented out the existing $DOMAIN block"
fi
cp "$work/Caddyfile" /etc/caddy/sites/schaffhausen.live.caddy
grep -qE '^[[:space:]]*import[[:space:]]+/etc/caddy/sites/\*\.caddy' "$MAIN" || printf '\nimport /etc/caddy/sites/*.caddy\n' >> "$MAIN"

say "4. Release"
mkdir -p "$BASE/releases"
SITE_BASE="$BASE" "$work/deploy-release.sh" "$work/$pkg" "$(cut -d' ' -f1 "$work/$pkg.sha256")"
install -m 755 "$work/deploy-release.sh" "$work/rollback.sh" "$work/verify-site.sh" /usr/local/sbin/ 2>/dev/null || true
chown -R root:caddy "$BASE" 2>/dev/null || true

say "5. Reload and check"
if ! caddy validate --config "$MAIN" --adapter caddyfile; then
  echo "the configuration is not valid: putting the backup back" >&2
  cp -a "$backup" "$MAIN"; rm -f /etc/caddy/sites/schaffhausen.live.caddy; exit 1
fi
systemctl enable --now caddy >/dev/null 2>&1 || true
systemctl reload caddy || systemctl restart caddy
echo "Caddy asks Let's Encrypt for the certificate on the first request; this takes a few seconds."
sleep 8
"$work/verify-site.sh" "https://$DOMAIN" || { echo "A check failed: see docs/DEPLOY-SCHAFFHAUSEN.md, section 8. Certificate: journalctl -u caddy -n 50" >&2; exit 1; }
echo; echo "Done: https://$DOMAIN is serving $(readlink "$BASE/current" | xargs basename). Roll back with: sudo rollback.sh"
