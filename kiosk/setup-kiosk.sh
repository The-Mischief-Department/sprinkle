#!/usr/bin/env bash
# Turn a Raspberry Pi with the 7 inch touch screen into the kitchen spice screen.
# Run ON THE KITCHEN PI (Raspberry Pi OS with desktop, Bookworm or newer), as the desktop user, not root:
#
#   bash setup-kiosk.sh "http://192.0.2.155:30110/?key=<KIOSK_KEY>"
#
# It installs Chromium if needed, starts it full screen at login pointed at the spice rack, keeps the screen awake,
# and restarts the browser if it ever closes. The Pi stores nothing: all data is in the cluster.
set -euo pipefail
URL="${1:?usage: setup-kiosk.sh <kitchen URL with ?key=...>}"
[ "$(id -u)" -ne 0 ] || { echo "Run as the desktop user (e.g. pi), not root." >&2; exit 1; }

BROWSER=$(command -v chromium-browser || command -v chromium || true)
if [ -z "$BROWSER" ]; then
  sudo apt-get update && sudo apt-get install -y chromium-browser || sudo apt-get install -y chromium
  BROWSER=$(command -v chromium-browser || command -v chromium)
fi
command -v unclutter >/dev/null || sudo apt-get install -y unclutter || true

# Keep the screen on (no blanking).
if command -v raspi-config >/dev/null; then sudo raspi-config nonint do_blanking 1 || true; fi

mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/spice-kiosk" <<EOS
#!/usr/bin/env bash
# Started at login. Opens the spice rack full screen and reopens it if it closes.
# Several autostart mechanisms may fire; only the first copy runs.
exec 9>"\${XDG_RUNTIME_DIR:-/tmp}/spice-kiosk.lock"
flock -n 9 || exit 0
PROFILE="\$HOME/.config/spice-kiosk"
mkdir -p "\$PROFILE"
command -v unclutter >/dev/null && (unclutter -idle 3 &) 2>/dev/null
command -v xset >/dev/null && { xset s off; xset -dpms; xset s noblank; } 2>/dev/null
while true; do
  # Clear the "Chromium didn't shut down correctly" bubble after a power cut.
  sed -i 's/"exited_cleanly":false/"exited_cleanly":true/; s/"exit_type":"[^"]*"/"exit_type":"Normal"/' "\$PROFILE/Default/Preferences" 2>/dev/null || true
  "$BROWSER" --kiosk --user-data-dir="\$PROFILE" --noerrdialogs --disable-infobars --no-first-run \\
    --disable-session-crashed-bubble --disable-translate --disable-features=Translate,TouchpadOverscrollHistoryNavigation \\
    --overscroll-history-navigation=0 --disable-pinch --check-for-update-interval=31536000 --password-store=basic \\
    "$URL"
  sleep 3
done
EOS
chmod +x "$HOME/.local/bin/spice-kiosk"

# Autostart for every Raspberry Pi OS desktop flavour: labwc (2024+), wayfire (2023), LXDE/X11 (older / Pi 3).
mkdir -p "$HOME/.config/labwc" "$HOME/.config/autostart" "$HOME/.config/lxsession/LXDE-pi"
grep -qs spice-kiosk "$HOME/.config/labwc/autostart" || echo "$HOME/.local/bin/spice-kiosk &" >> "$HOME/.config/labwc/autostart"
if [ -f "$HOME/.config/wayfire.ini" ] && ! grep -q spice-kiosk "$HOME/.config/wayfire.ini"; then
  grep -q '^\[autostart\]' "$HOME/.config/wayfire.ini" || printf '\n[autostart]\n' >> "$HOME/.config/wayfire.ini"
  sed -i "/^\[autostart\]/a spice = $HOME/.local/bin/spice-kiosk" "$HOME/.config/wayfire.ini"
fi
cat > "$HOME/.config/autostart/spice-kiosk.desktop" <<EOS
[Desktop Entry]
Type=Application
Name=Spice Rack kiosk
Exec=$HOME/.local/bin/spice-kiosk
X-GNOME-Autostart-enabled=true
EOS

# Boot straight to the desktop, logged in.
if command -v raspi-config >/dev/null; then sudo raspi-config nonint do_boot_behaviour B4 || true; fi

echo "Done. Plug in the USB barcode scanner and reboot: sudo reboot"
echo "To exit the kiosk later: plug in a keyboard and press Alt+F4 (it reopens after 3 s; run 'pkill -f spice-kiosk' first)."
