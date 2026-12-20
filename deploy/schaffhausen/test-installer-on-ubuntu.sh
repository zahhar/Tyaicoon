#!/usr/bin/env bash
# Try install-on-server.sh on a clean Ubuntu 24.04 whose Caddy already serves another site and a redirect for schaffhausen.live, like a real server:
#   docker run --rm -v "$PWD":/work ubuntu:24.04 bash /work/deploy/schaffhausen/test-installer-on-ubuntu.sh
# There is no systemd and no DNS in a container: a stub `systemctl` reloads Caddy by hand and the site runs on https://localhost (Caddy's own CA).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null && apt-get install -y -qq curl gpg python3 ca-certificates >/dev/null
# a server that already runs Caddy (the documented install), with its own Caddyfile
apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https >/dev/null
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
apt-get update -qq >/dev/null && apt-get install -y -qq caddy >/dev/null
cat > /etc/caddy/Caddyfile <<'C'
# an existing server: another site, and the current answer of schaffhausen.live
http://:8088 {
	respond "other site still here"
}
schaffhausen.live {
	redir https://brifli.ch/
}
C
cat > /usr/local/bin/systemctl <<'S'
#!/bin/sh
case "$1" in
  reload|restart) (SITE_ADDRESS=localhost caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile || SITE_ADDRESS=localhost caddy start --config /etc/caddy/Caddyfile --adapter caddyfile) >/tmp/caddy.log 2>&1 </dev/null ;;
  *) exit 0 ;;
esac
S
chmod +x /usr/local/bin/systemctl
echo "== without --replace-site: must refuse and change nothing"
DOMAIN=schaffhausen.live bash /work/deploy/schaffhausen/install-on-server.sh 2>&1 | tail -6 || true
grep -c '^schaffhausen.live {' /etc/caddy/Caddyfile | sed 's/^/old block still in place: /'; ls /etc/caddy/sites 2>/dev/null | sed 's/^/sites dir: /'
echo "== with --replace-site"
export SITE_ADDRESS=localhost CURL_OPTS=-k
DOMAIN=localhost bash -c 'true'
# the check looks for the old block under the real domain, the verify runs against localhost
sed 's#"https://\$DOMAIN"#"https://localhost"#; s#https://\$DOMAIN is serving#https://localhost is serving#' /work/deploy/schaffhausen/install-on-server.sh > /tmp/install.sh
bash /tmp/install.sh --replace-site 2>&1 | tail -40
echo "== the main Caddyfile afterwards"; cat /etc/caddy/Caddyfile
echo "== the other site still answers"; curl -s --max-time 20 http://127.0.0.1:8088/ || echo "(curl failed: $?)"; echo; tail -5 /tmp/caddy.log | cut -c1-200
