#!/usr/bin/env bash
set -euo pipefail

UUID="dock-media-preview@mikeg.local"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$UUID"

mkdir -p "$DEST_DIR/icons"

install -m 644 \
  "$SRC_DIR/extension.js" \
  "$SRC_DIR/metadata.json" \
  "$SRC_DIR/mpris.js" \
  "$SRC_DIR/prefs.js" \
  "$SRC_DIR/previewPopup.js" \
  "$SRC_DIR/spotifyApi.js" \
  "$SRC_DIR/stylesheet.css" \
  "$DEST_DIR/"

install -m 755 "$SRC_DIR/spotify-auth.py" "$DEST_DIR/"
install -m 644 "$SRC_DIR/icons/spotify-save-symbolic.svg" "$DEST_DIR/icons/"
install -m 644 "$SRC_DIR/icons/spotify-saved.svg" "$DEST_DIR/icons/"

if command -v gnome-extensions >/dev/null 2>&1; then
  gnome-extensions enable "$UUID" || true
fi

echo "Installed $UUID to $DEST_DIR"
echo "On Wayland, log out and log back in for GNOME Shell to load updated files."
