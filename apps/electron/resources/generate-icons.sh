#!/bin/bash

# Simulator Icon Generation Script
# Generates all required icon formats from simulator-icon-source.png.
# Requires: sips and iconutil on macOS. ImageMagick is optional for Windows ICO.

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "Generating Simulator icons..."

# Check required tools
if ! command -v sips &> /dev/null; then
    echo "sips not found. This script currently requires macOS."
    exit 1
fi

if ! command -v iconutil &> /dev/null; then
    echo "iconutil not found (macOS only). Skipping .icns generation"
fi

# 1. Generate icon.png (1024x1024) from the supplied source image.
SOURCE_ICON="simulator-icon-source.png"
if [ ! -f "$SOURCE_ICON" ]; then
  echo "Simulator source icon not found: $SOURCE_ICON"
  exit 1
fi
echo "Generating icon.png (1024x1024)..."
sips -z 1024 1024 "$SOURCE_ICON" --out icon.png > /dev/null

# 2. Generate menubar/tray icons (multi-resolution for Retina displays)
echo "Generating tray icons..."

# macOS 托盘图标规范：
# - 标准尺寸: 22x22pt（点）
# - @2x Retina: 44x44px
# - @3x 高分辨率: 66x66px
# 使用 "Template" 命名让 macOS 自动适配深色/浅色菜单栏
# Use the supplied icon directly in the menu bar; tray.ts keeps it non-template.
for size in 22 44 66; do
  output="proma-logos/iconTemplate.png"
  [ "$size" = 44 ] && output="proma-logos/iconTemplate@2x.png"
  [ "$size" = 66 ] && output="proma-logos/iconTemplate@3x.png"
  sips -z "$size" "$size" "$SOURCE_ICON" --out "$output" > /dev/null
done

# 3. Generate .icns (macOS app icon)
if command -v iconutil &> /dev/null; then
    echo "Generating icon.icns..."

    # Create iconset directory
    mkdir -p icon.iconset

    # Generate all required sizes for macOS
    # Standard resolutions
    sips -z 16 16     icon.png --out icon.iconset/icon_16x16.png      > /dev/null 2>&1
    sips -z 32 32     icon.png --out icon.iconset/icon_16x16@2x.png   > /dev/null 2>&1
    sips -z 32 32     icon.png --out icon.iconset/icon_32x32.png      > /dev/null 2>&1
    sips -z 64 64     icon.png --out icon.iconset/icon_32x32@2x.png   > /dev/null 2>&1
    sips -z 128 128   icon.png --out icon.iconset/icon_128x128.png    > /dev/null 2>&1
    sips -z 256 256   icon.png --out icon.iconset/icon_128x128@2x.png > /dev/null 2>&1
    sips -z 256 256   icon.png --out icon.iconset/icon_256x256.png    > /dev/null 2>&1
    sips -z 512 512   icon.png --out icon.iconset/icon_256x256@2x.png > /dev/null 2>&1
    sips -z 512 512   icon.png --out icon.iconset/icon_512x512.png    > /dev/null 2>&1
    sips -z 1024 1024 icon.png --out icon.iconset/icon_512x512@2x.png > /dev/null 2>&1

    # Convert to .icns
    iconutil -c icns icon.iconset -o icon.icns

    # Clean up
    rm -rf icon.iconset

    echo "icon.icns generated"
else
    echo "Skipping .icns generation (iconutil not available)"
fi

# 4. Generate .ico (Windows app icon)
if command -v magick &> /dev/null; then
  echo "Generating icon.ico..."
  magick icon.png -define icon:auto-resize=256,128,96,64,48,32,16 icon.ico
  echo "icon.ico generated"
else
  echo "Skipping icon.ico generation (ImageMagick not available)"
fi

echo ""
echo "All icons generated successfully!"
echo ""
echo "Generated files:"
echo "  - icon.png (1024x1024) - Linux & macOS Dock"
echo "  - icon.icns - macOS app icon"
echo "  - icon.ico - Windows app icon"
echo "  - proma-logos/iconTemplate.png - macOS tray (22x22 @1x)"
echo "  - proma-logos/iconTemplate@2x.png - macOS tray (44x44 @2x Retina)"
echo "  - proma-logos/iconTemplate@3x.png - macOS tray (66x66 @3x)"
