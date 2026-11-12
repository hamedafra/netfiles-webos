#!/bin/sh
# Renders tools/icon.svg to the PNG sizes webOS needs (uses headless Chrome).
set -e
cd "$(dirname "$0")/.."
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
TMP=$(mktemp -d)
for spec in icon.png:80 largeIcon.png:130 icon512.png:512; do
  name=${spec%%:*}; size=${spec##*:}
  printf '<html><body style="margin:0;background:transparent"><img src="file://%s/tools/icon.svg" width="%s" height="%s"></body></html>' "$PWD" "$size" "$size" > "$TMP/i.html"
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --default-background-color=00000000 \
    --window-size=$size,$size --screenshot="$TMP/$name" "file://$TMP/i.html" >/dev/null 2>&1
  mv "$TMP/$name" "app/$name"
done
rmdir "$TMP" 2>/dev/null || true
ls -la app/*.png
