#!/usr/bin/env bash
# Build dist-zip/video-window.zip with manifest.json at video-window/ (load unpacked).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
stage="$(mktemp -d)"
dest="$stage/video-window"
mkdir -p "$dest/icons" "$root/dist-zip"
cp "$root/extension/manifest.json" \
  "$root/extension/background.js" \
  "$root/extension/content.js" \
  "$root/extension/video-window.css" \
  "$root/README.md" \
  "$dest/"
cp "$root/extension/icons/"*.png "$dest/icons/"
rm -f "$root/dist-zip/video-window.zip"
(
  cd "$stage"
  zip -r "$root/dist-zip/video-window.zip" video-window
)
rm -rf "$stage"
echo "wrote $root/dist-zip/video-window.zip"
unzip -t "$root/dist-zip/video-window.zip" >/dev/null
