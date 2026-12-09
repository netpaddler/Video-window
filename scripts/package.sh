#!/usr/bin/env bash
# Build dist-zip/winmax.zip with manifest.json inside the winmax/ folder.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
stage="$(mktemp -d)"
dest="$stage/winmax"
mkdir -p "$dest/icons" "$root/dist-zip"
cp "$root/extension/manifest.json" \
  "$root/extension/background.js" \
  "$root/extension/content.js" \
  "$root/extension/video-window.css" \
  "$root/README.md" \
  "$dest/"
cp "$root/extension/icons/"*.png "$dest/icons/"
rm -f "$root/dist-zip/winmax.zip" "$root/dist-zip/video-window.zip"
(
  cd "$stage"
  zip -r "$root/dist-zip/winmax.zip" winmax
)
rm -rf "$stage"
echo "wrote $root/dist-zip/winmax.zip"
unzip -t "$root/dist-zip/winmax.zip" >/dev/null
