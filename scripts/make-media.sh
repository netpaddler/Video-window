#!/usr/bin/env bash
# Solid-color clips with thick edge bars so letterboxing is obvious in screenshots.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/test-page/media"
mkdir -p "$out"

ffmpeg -y -f lavfi -i "color=c=0x2266ff:s=1280x720:r=24:d=30" \
  -vf "drawbox=x=0:y=0:w=iw:h=48:color=yellow:t=fill,drawbox=x=0:y=ih-48:w=iw:h=48:color=red:t=fill,drawbox=x=0:y=0:w=48:h=ih:color=lime:t=fill,drawbox=x=iw-48:y=0:w=48:h=ih:color=magenta:t=fill" \
  -c:v libx264 -pix_fmt yuv420p -crf 18 -movflags +faststart \
  "$out/wide.mp4"

ffmpeg -y -f lavfi -i "color=c=0xff8800:s=640x480:r=24:d=4" \
  -c:v libx264 -pix_fmt yuv420p -crf 28 -movflags +faststart \
  "$out/small.mp4"

echo "wrote $out/wide.mp4 and $out/small.mp4"
