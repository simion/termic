#!/usr/bin/env bash
#
# gen-icon.sh — render the master SVGs in src-tauri/icons/ into every size +
# format Tauri (and the OS) needs. Edit an SVG, run this (`make icons`),
# commit the regenerated rasters.
#
# Masters (all under src-tauri/icons/):
#   icon.svg             — the app icon (macOS grid: 848px tile, 88px inset)
#   icon-small.svg       — small optical size, used for every raster <= 32px
#   icon-local.svg       — icon.svg + LOCAL band → local/
#   icon-beta.svg        — icon.svg + BETA band  → beta/icon.png
#   icon-dev.svg         — icon.svg + DEV band   → dev/
#   icon-ios.svg         — full-bleed, opaque    → ios/
#   icon-android-fg.svg  — adaptive foreground   → android/
#   tray.svg             — menu-bar template     → tray/tray.png (embedded by lib.rs)
#
# Generates:
#   icon.png             — master raster (rendered at 1024, then rewritten at 512 by tauri icon)
#   32x32.png            — small dock / legacy               (icon-small.svg)
#   64x64.png, 128x128.png, 128x128@2x.png — Finder / About
#   Square*Logo.png      — Windows Store sizes (created by `tauri icon`)
#   icon.icns            — macOS bundle icon (iconutil; 16/32 from icon-small.svg)
#   icon.ico             — Windows bundle icon (16/24/32 from icon-small.svg)
#   (all but icon.icns use the taskbar crop: see bleed() below)
#
# Requires: rsvg-convert (brew install librsvg), node, the Tauri CLI from
# devDeps, and iconutil (ships with macOS).

set -euo pipefail

cd "$(dirname "$0")/.."

OUT_DIR="src-tauri/icons"
SVG="$OUT_DIR/icon.svg"
SMALL="$OUT_DIR/icon-small.svg"
MASTER="$OUT_DIR/icon.png"

for tool in rsvg-convert iconutil node; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "error: $tool not found (rsvg-convert: brew install librsvg; iconutil: macOS only)"
    exit 1
  fi
done
[[ -f "$SVG" ]] || { echo "error: $SVG not found"; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

render() { rsvg-convert -w "$2" -h "$2" "$1" -o "$3"; }

# Windows and Linux draw icons edge to edge, so the macOS grid's 88px inset
# made the taskbar icon ~17% smaller than its neighbours. Their rasters (PNGs,
# ico, Square*Logo) use this crop: tile at ~96% of the canvas, no Dock shadow.
# icns keeps the macOS grid.
#   bleed <in.svg> <out.svg>
bleed() {
  sed -e 's/viewBox="0 0 1024 1024"/viewBox="72 72 880 880"/' \
      -e 's/ filter="url(#tileShadow)"//' "$1" > "$2"
  grep -q 'viewBox="72 72 880 880"' "$2" || { echo "error: $1 has no 1024 viewBox to crop"; exit 1; }
}

# icns via iconutil, so 16/32 can come from the small optical size.
#   pack_icns <big.svg> <small.svg> <out.icns>
pack_icns() {
  local big="$1" small="$2" out="$3" set="$TMP/icon.iconset"
  rm -rf "$set"; mkdir -p "$set"
  render "$small" 16   "$set/icon_16x16.png"
  render "$small" 32   "$set/icon_16x16@2x.png"
  render "$small" 32   "$set/icon_32x32.png"
  render "$big"   64   "$set/icon_32x32@2x.png"
  render "$big"   128  "$set/icon_128x128.png"
  render "$big"   256  "$set/icon_128x128@2x.png"
  render "$big"   256  "$set/icon_256x256.png"
  render "$big"   512  "$set/icon_256x256@2x.png"
  render "$big"   512  "$set/icon_512x512.png"
  render "$big"   1024 "$set/icon_512x512@2x.png"
  iconutil -c icns "$set" -o "$out"
}

# ico with PNG entries: 16/24/32 small, 48/64/256 big.
#   pack_ico <big.svg> <small.svg> <out.ico>
pack_ico() {
  local big="$1" small="$2" out="$3" d="$TMP/ico"
  rm -rf "$d"; mkdir -p "$d"
  for s in 16 24 32; do render "$small" "$s" "$d/$s.png"; done
  for s in 48 64 256; do render "$big" "$s" "$d/$s.png"; done
  node scripts/pack-ico.mjs "$out" "$d"/*.png
}

bleed "$SVG" "$TMP/bleed.svg"
bleed "$SMALL" "$TMP/bleed-small.svg"

echo "→ Rendering $SVG (taskbar crop) @ 1024×1024 → $MASTER"
render "$TMP/bleed.svg" 1024 "$MASTER"

echo "→ Running tauri icon to fan out to all platform sizes"
# `tauri icon` writes 32/64/128/128@2x, icon.icns, icon.ico, the Windows Store
# Square*Logo set and android/ + ios/ from the master. The small sizes, icns,
# ico, ios/ and android/ are then replaced below from their own masters.
npx --yes @tauri-apps/cli icon "$MASTER" -o "$OUT_DIR"

echo "→ Small optical size (<= 32px) from $SMALL"
render "$TMP/bleed-small.svg" 32 "$OUT_DIR/32x32.png"
render "$TMP/bleed-small.svg" 30 "$OUT_DIR/Square30x30Logo.png"
pack_icns "$SVG" "$SMALL" "$OUT_DIR/icon.icns"
pack_ico  "$TMP/bleed.svg" "$TMP/bleed-small.svg" "$OUT_DIR/icon.ico"

echo "→ iOS from $OUT_DIR/icon-ios.svg"
render "$OUT_DIR/icon-ios.svg" 1024 "$TMP/ios.png"
npx --yes @tauri-apps/cli icon "$TMP/ios.png" -o "$TMP/ios-out" --ios-color "#151311" >/dev/null
rm -rf "$OUT_DIR/ios" && cp -R "$TMP/ios-out/ios" "$OUT_DIR/ios"

echo "→ Android from $OUT_DIR/icon-android-fg.svg"
# Round launcher: a circle in the screen colour with the adaptive foreground
# on top (what a round-masked adaptive icon shows). The foreground is embedded
# as a data URI because rsvg only loads files next to the SVG it renders.
render "$OUT_DIR/icon-android-fg.svg" 1024 "$TMP/fg.png"
FG_B64="$(base64 < "$TMP/fg.png" | tr -d '\n')"
cat > "$TMP/round.svg" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1024" height="1024" viewBox="0 0 1024 1024">
  <linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1A1815"/><stop offset="1" stop-color="#0A0908"/></linearGradient>
  <circle cx="512" cy="512" r="512" fill="url(#s)"/>
  <image x="0" y="0" width="1024" height="1024" xlink:href="data:image/png;base64,$FG_B64"/>
</svg>
SVG
# density → launcher px (48dp) and foreground px (108dp)
for pair in mdpi:48:108 hdpi:72:162 xhdpi:96:216 xxhdpi:144:324 xxxhdpi:192:432; do
  IFS=: read -r dpi px fg <<<"$pair"
  dir="$OUT_DIR/android/mipmap-$dpi"
  mkdir -p "$dir"
  render "$OUT_DIR/icon-android-fg.svg" "$fg" "$dir/ic_launcher_foreground.png"
  render "$SMALL" "$px" "$dir/ic_launcher.png"
  render "$TMP/round.svg" "$px" "$dir/ic_launcher_round.png"
done
cat > "$OUT_DIR/android/values/ic_launcher_background.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<resources>
  <color name="ic_launcher_background">#0F0E0C</color>
</resources>
XML

echo "→ Menu-bar template from $OUT_DIR/tray.svg"
mkdir -p "$OUT_DIR/tray"
render "$OUT_DIR/tray.svg" 32 "$OUT_DIR/tray/tray.png"
rsvg-convert -w 44 -h 32 "$OUT_DIR/tray-mac.svg" -o "$OUT_DIR/tray/tray-mac.png"

# Variant icon sets: same tile plus a band in the UI's pill colour, so the
# Termics that can run at once are told apart in the dock:
#
#   local/ blue band  (--color-info)  → `make local-beta`, bundled into Termic Beta.app
#                                        via tauri.beta.conf.json
#   beta/  blue band  (--color-info)  → the Beta update channel. Only icon.png:
#                                        updates.rs paints it onto NSApplication at
#                                        run time, the bundle keeps the normal icon
#   dev/   amber band (--color-warn)  → `make dev`, which has no .app at all, so
#                                        lib.rs paints icons/dev/icon.png onto
#                                        NSApplication at launch (debug only)
#
# Mobile sizes are dropped: these are local macOS builds, nothing more.
for variant in local beta dev; do
  VARIANT_SVG="$OUT_DIR/icon-$variant.svg"
  VARIANT_DIR="$OUT_DIR/$variant"
  [[ -f "$VARIANT_SVG" ]] || continue
  echo "→ Rendering $VARIANT_SVG → $VARIANT_DIR/"
  render "$VARIANT_SVG" 1024 "$TMP/$variant.png"
  if [[ "$variant" == beta ]]; then
    rm -rf "$VARIANT_DIR"; mkdir -p "$VARIANT_DIR"; cp "$TMP/$variant.png" "$VARIANT_DIR/icon.png"; continue
  fi
  npx --yes @tauri-apps/cli icon "$TMP/$variant.png" -o "$VARIANT_DIR" >/dev/null
  rm -rf "$VARIANT_DIR/android" "$VARIANT_DIR/ios" "$VARIANT_DIR"/Square*Logo.png "$VARIANT_DIR/StoreLogo.png"
  cp "$TMP/$variant.png" "$VARIANT_DIR/icon.png"
  pack_icns "$VARIANT_SVG" "$VARIANT_SVG" "$VARIANT_DIR/icon.icns"
  # Only local ships a Windows bundle (tauri.beta.conf.json); dev never gets an .ico.
  if [[ "$variant" == local ]]; then
    bleed "$VARIANT_SVG" "$TMP/bleed-$variant.svg"
    pack_ico "$TMP/bleed-$variant.svg" "$TMP/bleed-$variant.svg" "$VARIANT_DIR/icon.ico"
  else rm -f "$VARIANT_DIR/icon.ico"; fi
done

echo "✓ Done. Regenerated icons in $OUT_DIR/ (+ local/, beta/, dev/, ios/, android/, tray/)"
