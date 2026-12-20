# Deploy the Schaffhausen game on schaffhausen.live (Ubuntu, Caddy)

[Deploy guide of the engine](DEPLOY.md) · [Build guide](BUILD.md) · [City folder](../cities/schaffhausen/README.md)

The game is **a folder of static files**. Caddy serves it over HTTPS. There is no application server, no database and no secret on the machine.

## Quick start: one script on the server

On the Ubuntu server, as a user with `sudo`. It installs Caddy if needed, downloads the newest release from GitHub and checks its checksum, adds the site to Caddy as `/etc/caddy/sites/schaffhausen.live.caddy` (your other sites and a backup of the main Caddyfile stay), switches to the release, reloads Caddy and runs the checks:

```sh
curl -fsSLO https://raw.githubusercontent.com/zahhar/Tyaicoon/schaffhausen/deploy/schaffhausen/install-on-server.sh
less install-on-server.sh                  # read it first
sudo bash install-on-server.sh             # stops if the main Caddyfile already has a schaffhausen.live block
sudo bash install-on-server.sh --replace-site   # comments that block out (every line gets "#~ "; nothing is deleted)
```

Roll back with `sudo rollback.sh`; update by running the installer again after a new release. The script was tried on a clean Ubuntu 24.04 whose Caddy already served another site and a redirect for `schaffhausen.live` ([test-installer-on-ubuntu.sh](../deploy/schaffhausen/test-installer-on-ubuntu.sh)). The sections below do the same by hand.

## What runs where

| What the page needs | Where the browser gets it |
| --- | --- |
| The game, the city tiles, fonts | `https://schaffhausen.live/…` (static files, cached for a year when the name carries a hash) |
| Today's events | `https://schaffhausen.live/api/events/?from_date=…&to_date=…&lang=de&region=schaffhausen`. The agenda server `bff.brifli.ch` sends no cross-origin permission, so Caddy passes this one GET request on, unchanged, and nothing else. The browser builds the request and reads the answer. |
| Free places of the three car parks | `https://skidata.parkhaus-sh.ch/live`, called by the browser, **only when a car park is clicked** |
| Construction sites | `https://baustellen.shpower.ch/rest/data/geojson/Ausfuehrung_Tiefbau` and `…_Hochbau`, called by the browser once at load |
| Radio | The stations' own audio streams (Radio Munot, RaSA, Schaffhuuse, the Christmas stations), played by the browser |
| Links | Wikipedia, urh.ch, parkhaus-sh.ch, brifli.ch, … open in a new tab |

The delay feed of the railway (it needs a private API key, so only a server can call it) is **off** in this build: the station board shows the timetable. Nothing on the server is called by the page except the files and the one agenda path.

## 1. Server

Ubuntu 22.04 or 24.04, 1 vCPU and 1 GB RAM are plenty (the site is 21 MB, 9 MB packed). Open ports 80 and 443. Point `schaffhausen.live` (and, if you want it, `www`) at the server with an A (and AAAA) record.

This guide assumes a public server with ports 80 and 443 open: Caddy then gets and renews its Let's Encrypt certificate by itself, with no setting beyond the domain name. If the machine is reachable **only through a VPN** (no public port 80), Caddy cannot prove the domain that way. Choose one: a DNS-challenge build of Caddy (`caddy add-package github.com/caddy-dns/<your-dns-provider>`, then `tls { dns <provider> {env.TOKEN} }` in the site block), a certificate you provide (`tls /etc/ssl/schaffhausen.live.crt /etc/ssl/schaffhausen.live.key`), or `tls internal` (Caddy's own CA; browsers must trust its root).

## 2. Install Caddy

```sh
sudo apt update
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

## 3. Configure

```sh
sudo mkdir -p /var/www/schaffhausen.live/releases
sudo cp deploy/schaffhausen/Caddyfile /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

The Caddyfile is in the repository: [deploy/schaffhausen/Caddyfile](../deploy/schaffhausen/Caddyfile). It serves `/var/www/schaffhausen.live/current`, compresses, sets security headers and cache rules (the scene manifest, the page and `version.json` are checked at every visit; hashed files are kept a year) and has the one `/api/events/` rule.

## 4. Put a release on the server

A release is `schaffhausen.live-DATE-COMMIT.tar.gz`, built by [build-package.sh](#5-build-a-package-yourself) or taken from the GitHub release of the repository. Copy it and its `.sha256` to the server, then:

```sh
sudo deploy/schaffhausen/deploy-release.sh schaffhausen.live-20261220-b2c31db.tar.gz "$(cut -d' ' -f1 schaffhausen.live-20261220-b2c31db.tar.gz.sha256)"
```

The script checks the checksum, unpacks into `/var/www/schaffhausen.live/releases/NAME`, switches the `current` link in one step and keeps the three newest releases. Go back with `sudo deploy/schaffhausen/rollback.sh`.

## 5. Check it

```sh
deploy/schaffhausen/verify-site.sh https://schaffhausen.live
```

It checks the page, the manifest, caching, compression, the agenda path (answers, refuses POST, no other `/api` path) and that the two data sources allow your site to read them. Then open https://schaffhausen.live in a browser: the opening view, the clock, buildings you can click, the star marks of today's events (only at times when an event runs), the "P" badges on the three car parks, construction sites with people on weekdays from 8:00 to 17:00. `?theme=winter` switches Christmas mode on, `?radio=schaffhuuse` selects a radio station ([BUILD.md](BUILD.md)).

### Tried on Ubuntu 24.04

The whole procedure (steps 2 to 5: Caddy 2.11 from the apt repository above, `caddy validate` of the production Caddyfile, `deploy-release.sh`, `rollback.sh`, `verify-site.sh`, a reload) was run on a clean Ubuntu 24.04 in a container with [deploy/schaffhausen/test-on-ubuntu.sh](../deploy/schaffhausen/test-on-ubuntu.sh); all 12 checks passed and the headers (HSTS, `nosniff`, `no-cache` on the manifest) came as set. What it cannot try is your DNS name and Let's Encrypt, so run `verify-site.sh https://schaffhausen.live` once after the first deploy.

## 6. Build a package yourself

On any machine with the repository, its Python environment (see the [README](../README.md)) and Node.js 20 or later:

```sh
deploy/schaffhausen/build-package.sh             # packs the scene that is built
deploy/schaffhausen/build-package.sh --rebuild   # builds it first from cities/schaffhausen (needs the LiDAR download)
```

The result is `dist/schaffhausen.live-DATE-COMMIT.tar.gz` and its `.sha256`. The script verifies the scene, builds the game with the scene as its default, compresses the files once and refuses a build that points at a development server. How the scene is made is in [cities/schaffhausen/README.md](../cities/schaffhausen/README.md).

## 7. Update, rollback, logs

* New release: step 4 again. Visitors see the old or the new release, never a mixture; open pages reload to the new scene at their next visit.
* `sudo journalctl -u caddy -f` shows the access log and certificate messages. `sudo systemctl status caddy` shows the service.
* Changed Caddyfile: `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`.

## 8. Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| No events marks | Open `https://schaffhausen.live/api/events/?from_date=2026-12-21&to_date=2026-12-21&lang=de&region=schaffhausen`: it must show JSON with `events`. If not, the server cannot reach `bff.brifli.ch` (firewall, DNS) or the Caddyfile block is missing. Marks also exist only where an event with coordinates inside the map runs at the selected time. |
| No construction sites | The browser console shows the blocked request. `baustellen.shpower.ch` must allow your origin; run `verify-site.sh`. |
| Car park card says "cannot be read" | `skidata.parkhaus-sh.ch` is down or blocks your origin. |
| Certificate error behind a VPN | See step 1. |
| Old scene after an update | Another cache in front of Caddy: the manifest and the page are sent with `Cache-Control: no-cache`. |

## Credits and terms

The scene credits (OpenStreetMap, swisstopo, opentransportdata.swiss, the sources of the landmarks) are in the game under **Who made it?**. Respect the terms of the data you call: brifli.ch (agenda), the parking operator, the city's construction register and the radio stations.
