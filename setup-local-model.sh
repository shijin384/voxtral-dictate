#!/usr/bin/env bash
# Optional: installs the local transcription engine (Parakeet through
# sherpa-onnx) so voxtral-dictate can work offline. About 500 MB to download.
# Then pick the engine in the settings window.
set -euo pipefail

LOCAL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/voxtral-dictate"
VENV_DIR="$LOCAL_DIR/venv"
MODELS_DIR="$LOCAL_DIR/models"
PARAKEET_NAME="sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"
PARAKEET_URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/$PARAKEET_NAME.tar.bz2"

echo "==> Creating the Python environment ($VENV_DIR)"
mkdir -p "$LOCAL_DIR"
PACKAGES=(sherpa-onnx numpy)
if command -v uv >/dev/null 2>&1; then
  uv venv --allow-existing --python /usr/bin/python3 "$VENV_DIR"
  uv pip install --python "$VENV_DIR" "${PACKAGES[@]}"
else
  if ! python3 -m venv "$VENV_DIR"; then
    echo "    Could not create the environment, install python3-venv and retry:"
    echo "    sudo apt install python3-venv"
    exit 1
  fi
  "$VENV_DIR/bin/pip" install --upgrade "${PACKAGES[@]}"
fi

echo "==> Downloading the Parakeet model"
if [ -f "$MODELS_DIR/$PARAKEET_NAME/tokens.txt" ]; then
  echo "    Already installed, keeping it"
else
  mkdir -p "$MODELS_DIR"
  curl -fL --progress-bar "$PARAKEET_URL" | tar -xj -C "$MODELS_DIR"
fi

echo ""
echo "Parakeet installed. Pick it as the engine in the settings window:"
echo "gnome-extensions prefs voxtral-dictate@iles"
