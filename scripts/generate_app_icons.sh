#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LANDING_DIR="$ROOT_DIR/internal/landing"
case "${1:-}" in
  '') ;;
  --landing)
    if [[ ! -d "$LANDING_DIR" ]]; then
      echo "The --landing option requires an internal checkout at $ROOT_DIR/internal" >&2
      exit 1
    fi
    ;;
  *) echo "Usage: $0 [--landing]" >&2; exit 2 ;;
esac
if (($# > 1)); then
  echo "Usage: $0 [--landing]" >&2
  exit 2
fi
SOURCE_SVG="$ROOT_DIR/assets/brand/app_icon.svg"
BRAND_MARK_SVG="$ROOT_DIR/assets/brand/brand_mark.svg"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/blackhole-icons.XXXXXX")"

trap 'rm -rf "$TMP_DIR"' EXIT

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "$1 is required to generate app icons" >&2
    exit 1
  fi
}

require_command node
require_command rsvg-convert
require_command magick

render_flat_png() {
  local output="$1"
  local pixels="$2"
  local tmp_file="$TMP_DIR/flat-${pixels}.png"

  mkdir -p "$(dirname "$output")"
  rsvg-convert --width "$pixels" --height "$pixels" "$SOURCE_SVG" --output "$tmp_file"
  magick "$tmp_file" -background white -alpha remove -alpha off "$output"
}

render_desktop_png() {
  local output="$1"
  local pixels="$2"
  local flat_file="$TMP_DIR/desktop-flat-${pixels}.png"
  local mask_file="$TMP_DIR/desktop-mask-${pixels}.png"
  local radius=$((pixels * 224 / 1024))

  mkdir -p "$(dirname "$output")"
  rsvg-convert --width "$pixels" --height "$pixels" "$SOURCE_SVG" --output "$flat_file"
  magick -size "${pixels}x${pixels}" xc:none \
    -fill white \
    -draw "roundrectangle 0,0,$((pixels - 1)),$((pixels - 1)),$radius,$radius" \
    "$mask_file"
  magick "$flat_file" "$mask_file" -alpha off -compose CopyOpacity -composite "$output"
}

write_landing_brand_mark() {
  cp "$BRAND_MARK_SVG" "$LANDING_DIR/brand-mark.svg"
}

write_landing_macos_svg() {
  cat >"$LANDING_DIR/app_icon_macos.svg" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" role="img" aria-label="Blackhole app icon">
  <defs>
    <clipPath id="upper-half">
      <rect x="0" y="0" width="1024" height="614.4"/>
    </clipPath>
    <clipPath id="desktop-mask">
      <rect x="0" y="0" width="1024" height="1024" rx="224" ry="224"/>
    </clipPath>
  </defs>
  <g clip-path="url(#desktop-mask)">
    <rect width="1024" height="1024" fill="#ffffff"/>
    <circle cx="512" cy="512" r="358" fill="none" stroke="#0a0a0a" stroke-width="48"/>
    <line x1="169" y1="614.4" x2="855" y2="614.4" stroke="#0a0a0a" stroke-width="48"/>
    <circle cx="512" cy="512" r="128" fill="#0a0a0a" clip-path="url(#upper-half)"/>
  </g>
</svg>
SVG
}

generate_voyager_ios() {
  local icon_dir="$ROOT_DIR/apps/shell/src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset"
  node -e '
    const catalog = require(process.argv[1]);
    for (const icon of catalog.images) {
      if (icon.filename) console.log(icon.filename, parseFloat(icon.size) * parseInt(icon.scale, 10));
    }
  ' "$icon_dir/Contents.json" | while read -r file pixels; do
    render_flat_png "$icon_dir/$file" "$pixels"
  done
}

generate_voyager_android() {
  local res="$ROOT_DIR/apps/shell/src-tauri/gen/android/app/src/main/res"
  local density pixels dir center

  while read -r density pixels; do
    dir="$res/mipmap-$density"
    center=$((pixels / 2))
    render_flat_png "$dir/ic_launcher.png" "$pixels"
    magick "$dir/ic_launcher.png" -alpha set \
      \( -size "${pixels}x${pixels}" xc:black -fill white -draw "circle $center,$center $center,0" -alpha off \) \
      -compose CopyAlpha -composite "$dir/ic_launcher_round.png"
  done <<'DENSITIES'
mdpi 48
hdpi 72
xhdpi 96
xxhdpi 144
xxxhdpi 192
DENSITIES
}

generate_horizon_macos_status_bar() {
  local icon_dir="$ROOT_DIR/apps/shell/src-tauri/icons/horizon-macos/StatusBarIcon.imageset"

  rsvg-convert --width 18 --height 18 "$BRAND_MARK_SVG" --output "$icon_dir/statusbar_18.png"
  rsvg-convert --width 36 --height 36 "$BRAND_MARK_SVG" --output "$icon_dir/statusbar_36.png"
}

generate_voyager_windows() {
  local icon_path="$ROOT_DIR/apps/shell/src-tauri/icons/voyager.ico"
  local size
  local ico_inputs=()

  for size in 16 32 48 256; do
    local png="$TMP_DIR/windows-${size}.png"
    render_desktop_png "$png" "$size"
    ico_inputs+=("$png")
  done

  magick "${ico_inputs[@]}" "$icon_path"
}

generate_desktop_icons() {
  render_desktop_png "$ROOT_DIR/apps/shell/src-tauri/icons/voyager.png" 256
  render_desktop_png "$ROOT_DIR/apps/shell/src-tauri/icons/horizon-macos/AppIcon.appiconset/app_icon_256.png" 256
}

generate_landing() {
  cp "$SOURCE_SVG" "$LANDING_DIR/app_icon.svg"
  cp "$SOURCE_SVG" "$LANDING_DIR/favicon.svg"
  write_landing_macos_svg
  write_landing_brand_mark

  render_flat_png "$LANDING_DIR/favicon.png" 32

  local ico_16="$TMP_DIR/landing-favicon-16.png"
  local ico_32="$TMP_DIR/landing-favicon-32.png"
  local ico_48="$TMP_DIR/landing-favicon-48.png"
  render_flat_png "$ico_16" 16
  render_flat_png "$ico_32" 32
  render_flat_png "$ico_48" 48
  magick "$ico_16" "$ico_32" "$ico_48" "$LANDING_DIR/favicon.ico"
}

generate_voyager_ios
generate_voyager_android
generate_horizon_macos_status_bar
generate_voyager_windows
generate_desktop_icons
if [[ "${1:-}" == --landing ]]; then
  generate_landing
fi

echo "Generated app icons from $SOURCE_SVG"
