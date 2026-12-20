#!/usr/bin/env bash
# Build the ready-to-serve Schaffhausen site: the game, the scene tiles and the version file, packed as dist/schaffhausen.live-VERSION.tar.gz.
#
#   deploy/schaffhausen/build-package.sh            package the scene that is already built (generated/schaffhausen-altstadt-tiles)
#   deploy/schaffhausen/build-package.sh --rebuild  build the scene from cities/schaffhausen first (needs the LiDAR and the other
#                                                   downloads of cities/schaffhausen/README.md; takes a few minutes)
#
# Needs: the Python environment of the repository (README.md), Node.js 20 or later, gzip, sha256sum or shasum.
set -euo pipefail
cd "$(dirname "$0")/../.."

scene=schaffhausen-altstadt-tiles
version="$(date -u +%Y%m%d)-$(git rev-parse --short HEAD)"
name="schaffhausen.live-${version}"

if [[ "${1:-}" == "--rebuild" ]]; then
  ./city lidar cities/schaffhausen/area.json --out cities/schaffhausen/measured
  ./city build cities/schaffhausen/measured/area.json --tiles
fi
[[ -f generated/${scene}/scene.json ]] || { echo "generated/${scene}/scene.json is missing: run with --rebuild" >&2; exit 1; }
[[ -d game/node_modules/vite ]] || npm --prefix game ci

mkdir -p dist
rm -rf "dist/${name}" "dist/${name}.tar.gz"
./city verify "${scene}"
./city package "${scene}" --engine --out "dist/${name}"

# Compress once, here: Caddy then serves the .gz files as they are (the Caddyfile says `precompressed gzip`).
find "dist/${name}" -type f \( -name '*.json' -o -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.svg' \) -print0 | xargs -0 -n 50 gzip -9 -k -f

# Fail the build when the pages point at a development server (a bare http://localhost/ is only a fallback base for code that runs outside a browser).
if grep -rIlE "127\.0\.0\.1|localhost:[0-9]+" "dist/${name}/assets" "dist/${name}/index.html" >/dev/null 2>&1; then
  echo "the build refers to a development server" >&2; exit 1
fi

# no macOS attributes in the archive (GNU tar on the server would warn about them)
COPYFILE_DISABLE=1 tar --no-xattrs -C dist -czf "dist/${name}.tar.gz" "${name}" 2>/dev/null || COPYFILE_DISABLE=1 tar -C dist -czf "dist/${name}.tar.gz" "${name}"
( cd dist && { sha256sum "${name}.tar.gz" 2>/dev/null || shasum -a 256 "${name}.tar.gz"; } > "${name}.tar.gz.sha256" )
echo
echo "Package: dist/${name}.tar.gz ($(du -h "dist/${name}.tar.gz" | cut -f1))"
cat "dist/${name}.tar.gz.sha256"
