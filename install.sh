#!/usr/bin/env bash
# meetRec installer for Ubuntu (22.04 / 24.04, GNOME). Run as your normal user, from the meetRec folder:
#   ./install.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
USER_NAME="$(id -un)"
say() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }

[ "$(id -u)" -ne 0 ] || { echo "Run as your normal user (not root); it uses sudo where needed."; exit 1; }

say "Installing ffmpeg and PulseAudio tools"
sudo apt-get update -y
sudo apt-get install -y ffmpeg pulseaudio-utils curl ca-certificates

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  say "Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

if ! command -v google-chrome >/dev/null; then
  say "Installing Google Chrome"
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/chrome.deb" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
  sudo apt-get install -y "$tmp/chrome.deb"
  rm -rf "$tmp"
fi

say "Switching the login screen to Xorg and enabling auto-login for $USER_NAME"
# x11grab cannot capture a Wayland desktop. Auto-login brings the desktop up after a reboot / power cut.
GDM=/etc/gdm3/custom.conf
if [ -f "$GDM" ]; then
  sudo cp -n "$GDM" "$GDM.meetrec-backup" || true
  sudo sed -i -E '/^\s*#?\s*(WaylandEnable|AutomaticLoginEnable|AutomaticLogin)\s*=/d' "$GDM"
  grep -q '^\[daemon\]' "$GDM" || echo '[daemon]' | sudo tee -a "$GDM" >/dev/null
  sudo sed -i "/^\[daemon\]/a WaylandEnable=false\nAutomaticLoginEnable=true\nAutomaticLogin=$USER_NAME" "$GDM"
else
  echo "  $GDM not found — set up Xorg + auto-login for your display manager by hand."
fi

say "Turning off sleep, screen lock and screen blanking"
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
gsettings set org.gnome.desktop.screensaver lock-enabled false || true
gsettings set org.gnome.desktop.screensaver ubuntu-lock-on-suspend false || true
gsettings set org.gnome.desktop.session idle-delay 0 || true
gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type 'nothing' || true
gsettings set org.gnome.settings-daemon.plugins.power idle-dim false || true
gsettings set org.gnome.desktop.notifications show-banners false || true   # no pop-ups in the recording

say "Creating config.json"
if [ ! -f "$DIR/config.json" ]; then
  PASS="$(tr -dc 'a-zA-Z0-9' </dev/urandom | head -c 16)"
  node -e '
    const fs=require("fs"); const c=JSON.parse(fs.readFileSync(process.argv[1]+"/config.example.json","utf8"));
    c.panelPassword=process.argv[2]; fs.writeFileSync(process.argv[1]+"/config.json", JSON.stringify(c,null,2)+"\n");' "$DIR" "$PASS"
  echo "  Control panel password: $PASS   (also in config.json)"
else
  echo "  config.json already exists — left as is."
fi
mkdir -p "$HOME/MeetRecordings"

say "Installing the meetrec background service"
mkdir -p "$HOME/.config/systemd/user"
sed -e "s|@DIR@|$DIR|g" -e "s|@NODE@|$(command -v node)|g" "$DIR/systemd/meetrec.service" > "$HOME/.config/systemd/user/meetrec.service"
systemctl --user daemon-reload
systemctl --user enable meetrec.service

cat <<MSG

==========================================================================
 Installed. Next steps (one time only):

 1. Reboot:                         sudo reboot
    You should be logged in automatically, on Xorg.
    (Check: echo \$XDG_SESSION_TYPE  → x11)

 2. Open the meetRec Chrome profile:  $DIR/open-profile.sh
    a. Sign in to Google (the account you use for class) at accounts.google.com.
    b. On chrome://extensions turn on "Developer mode", click "Load unpacked",
       and choose:  $DIR/extension
    c. Open your class link once, allow microphone/camera when asked, then close Chrome.

 3. Install Tailscale on this PC and on your phone (https://tailscale.com/download),
    sign in to both with the same account, then open on your phone:
        http://<this-PC's-tailscale-name>:8787
    Never port-forward 8787 on your router.

 4. Do a test: from your phone, start a Meet with another account, paste its link
    under "Today's link", press "Start now", and check the recording afterwards.

 Service logs:  journalctl --user -u meetrec -f
==========================================================================
MSG
