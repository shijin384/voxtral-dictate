#!/usr/bin/env bash
# One-time setup for voxtral-dictate on Ubuntu (GNOME + Wayland)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DICTATE_SCRIPT="$SCRIPT_DIR/voxtral_dictate.py"
CONFIG_DIR="$HOME/.config/voxtral-dictate"
CONFIG_FILE="$CONFIG_DIR/config"
SHORTCUT_BINDING="${1:-<Alt>t}"
SHOULD_RELOGIN=false

echo "==> Installing packages"
sudo apt-get update
sudo apt-get install -y ydotool wl-clipboard alsa-utils libnotify-bin curl libsecret-tools
# Older Ubuntu releases ship the daemon in a separate package, newer ones bundle it in ydotool
if apt-cache show ydotoold >/dev/null 2>&1; then
  sudo apt-get install -y ydotoold
fi

echo "==> Granting access to /dev/uinput (required by ydotool)"
sudo tee /etc/udev/rules.d/99-uinput.rules >/dev/null <<'EOF'
KERNEL=="uinput", MODE="0660", GROUP="input", OPTIONS+="static_node=uinput"
EOF
echo uinput | sudo tee /etc/modules-load.d/uinput.conf >/dev/null
sudo modprobe uinput
sudo udevadm control --reload-rules
sudo udevadm trigger --name-match=uinput

if ! id -nG "$USER" | grep -qw input; then
  sudo usermod -aG input "$USER"
  SHOULD_RELOGIN=true
fi

echo "==> Installing the ydotoold user service"
PACKAGED_UNIT="/usr/lib/systemd/user/ydotool.service"
if [ -f "$PACKAGED_UNIT" ]; then
  # ydotool 1.0+ packages ship their own user unit. Running ours too would
  # start a second daemon that fails on the already taken socket
  if [ -f "$HOME/.config/systemd/user/ydotoold.service" ]; then
    systemctl --user disable --now ydotoold.service || true
    rm -f "$HOME/.config/systemd/user/ydotoold.service"
  fi
  systemctl --user daemon-reload
  if ! systemctl --user enable --now ydotool.service; then
    echo "    (ydotoold will start after you log out and back in)"
  fi
else
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/ydotoold.service" <<'UNIT'
[Unit]
Description=ydotool daemon (uinput virtual keyboard)

# No flags: ydotoold 0.1.x ignores them (socket hardcoded to /tmp/.ydotool_socket)
# and ydotoold 1.0+ defaults to $XDG_RUNTIME_DIR/.ydotool_socket. Each version's
# client looks at its own default path, so both pairs align without arguments
[Service]
ExecStart=/usr/bin/ydotoold
Restart=on-failure

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  if ! systemctl --user enable --now ydotoold.service; then
    echo "    (ydotoold will start after you log out and back in)"
  fi
fi

echo "==> Storing the Mistral API key in the GNOME keyring"
if secret-tool lookup service voxtral-dictate >/dev/null 2>&1; then
  echo "    A key is already stored in the keyring, keeping it"
elif [ -t 0 ]; then
  API_KEY=""
  read -r -s -p "Enter your Mistral API key (input hidden, empty to skip): " API_KEY || API_KEY=""
  echo ""
  if [ -n "$API_KEY" ]; then
    printf '%s' "$API_KEY" | secret-tool store --label "Voxtral API key" service voxtral-dictate
  else
    echo "    Skipped, store it later with:"
    echo "    secret-tool store --label 'Voxtral API key' service voxtral-dictate"
  fi
else
  echo "    No terminal available, store it later with:"
  echo "    secret-tool store --label 'Voxtral API key' service voxtral-dictate"
fi

echo "==> Writing the config file"
mkdir -p "$CONFIG_DIR"
if [ -f "$CONFIG_FILE" ]; then
  echo "    $CONFIG_FILE already exists, keeping it"
else
  cat > "$CONFIG_FILE" <<EOF
# The API key normally lives in the GNOME keyring (see the README).
# Setting MISTRAL_API_KEY here works too, as a plaintext fallback
MISTRAL_API_KEY=
MODEL=voxtral-mini-latest
# Optional: force a language with an ISO code (ex: fr). Empty = auto-detect
LANGUAGE=
MAX_DURATION_SECONDS=300
RESTORE_CLIPBOARD=true
# Keystroke used to paste, shift+insert works in terminals too. Use ctrl+v if an app misbehaves
PASTE_COMBO=shift+insert
# Recordings with no audio louder than this level are not sent to the API.
# Raise it if background noise gets sent, lower it if quiet speech is skipped. 0 disables
SPEECH_THRESHOLD=300
EOF
  chmod 600 "$CONFIG_FILE"
fi

echo "==> Installing the GNOME Shell recording indicator"
EXTENSION_UUID="voxtral-dictate@iles"
EXTENSION_DIR="$HOME/.local/share/gnome-shell/extensions/$EXTENSION_UUID"
mkdir -p "$EXTENSION_DIR"
cp -r "$SCRIPT_DIR/extension/"* "$EXTENSION_DIR/"
glib-compile-schemas "$EXTENSION_DIR/schemas"
if ! gnome-extensions enable "$EXTENSION_UUID" 2>/dev/null; then
  echo "    GNOME Shell has not scanned the new extension yet."
  echo "    After your next login, run: gnome-extensions enable $EXTENSION_UUID"
  SHOULD_RELOGIN=true
fi

echo "==> Registering the GNOME shortcut ($SHORTCUT_BINDING)"
chmod +x "$DICTATE_SCRIPT"
python3 - "$DICTATE_SCRIPT" "$SHORTCUT_BINDING" <<'EOF'
import ast
import subprocess
import sys

script, binding = sys.argv[1], sys.argv[2]
base = "org.gnome.settings-daemon.plugins.media-keys"
path = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/voxtral-dictate/"

current = subprocess.run(
    ["gsettings", "get", base, "custom-keybindings"],
    capture_output=True, text=True, check=True,
).stdout.strip()
paths = [] if current in ("@as []", "[]") else ast.literal_eval(current)
if path not in paths:
    paths.append(path)
subprocess.run(["gsettings", "set", base, "custom-keybindings", str(paths)], check=True)

key = f"{base}.custom-keybinding:{path}"
subprocess.run(["gsettings", "set", key, "name", "Voxtral Dictate"], check=True)
subprocess.run(["gsettings", "set", key, "command", f'python3 "{script}"'], check=True)
subprocess.run(["gsettings", "set", key, "binding", binding], check=True)
EOF

echo ""
echo "Setup complete."
if [ "$SHOULD_RELOGIN" = true ]; then
  echo "IMPORTANT: log out and back in so the 'input' group membership takes effect,"
  echo "otherwise ydotool cannot type into your apps."
fi
echo "Then press $SHORTCUT_BINDING to start recording, and again to transcribe."
