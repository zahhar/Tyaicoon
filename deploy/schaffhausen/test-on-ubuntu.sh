#!/usr/bin/env bash
# Try the whole server procedure on a clean Ubuntu 24.04 without a server: Caddy from the official apt repository, the production Caddyfile,
# deploy-release.sh, rollback and verify-site.sh, with Caddy on https://localhost (its own CA; a container has no DNS name).
# Needs Docker and a package in dist/:   docker run --rm -v "$PWD":/work ubuntu:24.04 bash /work/deploy/schaffhausen/test-on-ubuntu.sh
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gpg python3 ca-certificates >/dev/null
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
apt-get update -qq >/dev/null && apt-get install -y -qq caddy >/dev/null
. /etc/os-release; echo "== $PRETTY_NAME, $(caddy version)"
mkdir -p /var/www/schaffhausen.live/releases
cp /work/deploy/schaffhausen/Caddyfile /etc/caddy/Caddyfile
echo "== caddy validate (production Caddyfile, domain schaffhausen.live)"; caddy validate --config /etc/caddy/Caddyfile 2>&1 | tail -2
cd /work/dist
echo "== deploy-release.sh"; /work/deploy/schaffhausen/deploy-release.sh schaffhausen.live-*.tar.gz "$(cut -d' ' -f1 schaffhausen.live-*.sha256)"
ls -la /var/www/schaffhausen.live /var/www/schaffhausen.live/current/ | head -12
echo "== second release and rollback"
cp -r /var/www/schaffhausen.live/releases/schaffhausen.live-* /var/www/schaffhausen.live/releases/schaffhausen.live-0000-test
/work/deploy/schaffhausen/rollback.sh; readlink /var/www/schaffhausen.live/current
rm -rf /var/www/schaffhausen.live/releases/schaffhausen.live-0000-test
ln -sfn "$(ls /var/www/schaffhausen.live/releases | head -1 | sed 's#^#releases/#')" /var/www/schaffhausen.live/current.next && mv -T /var/www/schaffhausen.live/current.next /var/www/schaffhausen.live/current
echo "== run Caddy with the same file, on https://localhost (no DNS in a container: Caddy's own CA)"
SITE_ADDRESS=https://localhost caddy start --config /etc/caddy/Caddyfile --adapter caddyfile >/tmp/caddy.log 2>&1; sleep 6
cat > /tmp/verify.sh <<'V'
sed 's#curl -s#curl -sk#g; s#curl -sI#curl -skI#g; s#code() { curl -s#code() { curl -sk#' /work/deploy/schaffhausen/verify-site.sh > /tmp/verify-k.sh
V
bash /tmp/verify.sh; bash /tmp/verify-k.sh https://localhost || true
echo "== headers"; curl -skI https://localhost/ | grep -iE "^(HTTP|strict-transport|x-content|referrer|cache-control|server)"
echo "== caddy reload"; caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -1
