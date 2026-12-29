#!/bin/sh
# Renders the raster brand assets from the Beacon tokens and the shipped mark:
#   brand/og-card.png    1200x630 social card
#   brand/lockup@3x.png  mark + wordmark, transparent (README header, height 44 at 132px)
#   brand/wordmark@3x.png  wordmark alone, transparent
# Requires ImageMagick and DM Sans installed locally. Nothing at runtime needs either: the site
# ships the woff2 and these PNGs are committed.
set -e
cd "$(dirname "$0")/.."

# ImageMagick does not resolve `currentColor`, so raster from the baked-ink mark.
rsvg-convert brand/mark-ink.svg -w 104 -h 104 -o /tmp/pk-mark-ink.png

magick -size 1200x630 xc:'#F6F2E8' \
  /tmp/pk-mark-ink.png -gravity northwest -geometry +96+104 -composite \
  \( -background none -fill '#18332C' -font DM-Sans-Bold -pointsize 72 -kerning -1.6 label:presencekit -trim +repage \) -gravity northwest -geometry +248+120 -composite \
  \( -background none -fill 'rgba(24,51,44,0.62)' -font DM-Sans-Regular -pointsize 34 label:'Know what the web says about you, and when it changes.' \) -gravity northwest -geometry +96+300 -composite \
  \( -background none -fill '#18332C' -font DM-Sans-Medium -pointsize 30 label:'The rest of your marketing site, on domains you don'"'"'t own.' \) -gravity northwest -geometry +96+362 -composite \
  \( -background none -fill 'rgba(24,51,44,0.42)' -font DM-Sans-Regular -pointsize 24 label:'presencekit  ·  MIT  ·  URL-first import  ·  three independent health scores  ·  drift' \) -gravity northwest -geometry +96+520 -composite \
  brand/og-card.png

# Wordmark and lockup, transparent, 3x for crisp display at 44px tall.
magick -background none -fill '#18332C' -font DM-Sans-Bold -pointsize 96 -kerning -2 \
  label:presencekit -trim +repage brand/wordmark@3x.png

rsvg-convert brand/mark-ink.svg -w 108 -h 108 -o /tmp/pk-mark-108.png
mark_w=$(magick identify -format %w brand/wordmark@3x.png)
magick -size $((108 + 36 + mark_w + 16))x140 xc:none \
  /tmp/pk-mark-108.png -gravity northwest -geometry +8+16 -composite \
  brand/wordmark@3x.png -gravity northwest -geometry +$((108 + 36))x+24 -composite \
  brand/lockup@3x.png

echo "wrote brand/og-card.png, brand/wordmark@3x.png, brand/lockup@3x.png"
