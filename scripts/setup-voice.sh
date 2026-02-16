#!/usr/bin/env bash
# Setup whisper.cpp (STT) and Piper TTS for Klaw v2.
# Idempotent — skips steps that are already done.
# Usage: bash scripts/setup-voice.sh
#
# Overridable env vars:
#   WHISPER_DIR    — where to clone/build whisper.cpp (default: ~/.klaw2/whisper.cpp)
#   INSTALL_DIR    — where to install binaries (default: /usr/local/bin)
#   MODEL_DIR      — where to store models (default: ~/.klaw2/models)
#   WHISPER_MODEL  — whisper model name (default: small.en)
#   PIPER_VOICE    — piper voice name (default: en_US-lessac-medium)

set -euo pipefail

WHISPER_DIR="${WHISPER_DIR:-$HOME/.klaw2/whisper.cpp}"
INSTALL_DIR="${INSTALL_DIR:-/usr/local/bin}"
MODEL_DIR="${MODEL_DIR:-$HOME/.klaw2/models}"
WHISPER_MODEL="${WHISPER_MODEL:-small.en}"
PIPER_VOICE="${PIPER_VOICE:-en_US-lessac-medium}"

mkdir -p "$MODEL_DIR"

echo "=== Klaw v2 Voice Setup ==="
echo ""

# --- Install build dependencies ---

MISSING_DEPS=()
command -v cmake >/dev/null 2>&1 || MISSING_DEPS+=(cmake)
command -v g++ >/dev/null 2>&1  || MISSING_DEPS+=(gcc-c++)
command -v git >/dev/null 2>&1  || MISSING_DEPS+=(git)
command -v curl >/dev/null 2>&1 || MISSING_DEPS+=(curl)
command -v ffmpeg >/dev/null 2>&1 || MISSING_DEPS+=(ffmpeg)

if [ ${#MISSING_DEPS[@]} -gt 0 ]; then
  echo "Installing missing dependencies: ${MISSING_DEPS[*]}"
  if command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y "${MISSING_DEPS[@]}"
  elif command -v apt-get >/dev/null 2>&1; then
    # Map Fedora package names to Debian equivalents
    APT_DEPS=()
    for dep in "${MISSING_DEPS[@]}"; do
      case "$dep" in
        gcc-c++) APT_DEPS+=(g++) ;;
        *)       APT_DEPS+=("$dep") ;;
      esac
    done
    sudo apt-get update && sudo apt-get install -y "${APT_DEPS[@]}"
  else
    echo "Error: cannot install ${MISSING_DEPS[*]} — install them manually and re-run."
    exit 1
  fi
fi

# --- whisper.cpp (STT) ---

echo "--- whisper.cpp ---"

# 1. Clone whisper.cpp
if [ ! -d "$WHISPER_DIR" ]; then
  echo "Cloning whisper.cpp..."
  git clone https://github.com/ggml-org/whisper.cpp.git "$WHISPER_DIR"
else
  echo "whisper.cpp already cloned at $WHISPER_DIR"
fi

# 2. Build
if [ ! -f "$WHISPER_DIR/build/bin/whisper-cli" ]; then
  echo "Building whisper.cpp..."
  cmake -B "$WHISPER_DIR/build" -S "$WHISPER_DIR" -DCMAKE_BUILD_TYPE=Release
  cmake --build "$WHISPER_DIR/build" -j"$(nproc)"
else
  echo "whisper-cli already built"
fi

# 3. Install binary
if [ ! -f "$INSTALL_DIR/whisper-cli" ]; then
  echo "Installing whisper-cli to $INSTALL_DIR..."
  sudo cp "$WHISPER_DIR/build/bin/whisper-cli" "$INSTALL_DIR/"
else
  echo "whisper-cli already installed at $INSTALL_DIR/whisper-cli"
fi

# 4. Download whisper model
if [ ! -f "$MODEL_DIR/ggml-${WHISPER_MODEL}.bin" ]; then
  echo "Downloading whisper model: $WHISPER_MODEL..."
  cd "$WHISPER_DIR" && bash ./models/download-ggml-model.sh "$WHISPER_MODEL"
  cp "$WHISPER_DIR/models/ggml-${WHISPER_MODEL}.bin" "$MODEL_DIR/"
else
  echo "Whisper model already at $MODEL_DIR/ggml-${WHISPER_MODEL}.bin"
fi

echo ""

# --- Piper TTS ---

echo "--- Piper TTS ---"

PIPER_VERSION="2023.11.14-2"
PIPER_TARBALL="piper_linux_x86_64.tar.gz"
PIPER_URL="https://github.com/rhasspy/piper/releases/download/${PIPER_VERSION}/${PIPER_TARBALL}"
PIPER_INSTALL_DIR="$HOME/.klaw2/piper"

# 1. Download and extract piper (self-contained — binary + libs together)
if [ ! -f "$PIPER_INSTALL_DIR/piper" ]; then
  echo "Downloading Piper TTS..."
  PIPER_TMP="/tmp/piper-download"
  mkdir -p "$PIPER_TMP"
  curl -L -o "$PIPER_TMP/$PIPER_TARBALL" "$PIPER_URL"
  tar -xzf "$PIPER_TMP/$PIPER_TARBALL" -C "$PIPER_TMP"

  echo "Installing piper to $PIPER_INSTALL_DIR..."
  mkdir -p "$PIPER_INSTALL_DIR"
  cp -r "$PIPER_TMP/piper/"* "$PIPER_INSTALL_DIR/"

  rm -rf "$PIPER_TMP"
else
  echo "piper already installed at $PIPER_INSTALL_DIR/piper"
fi

# 2. Download voice model
# Parse voice name into path components: en_US-lessac-medium → en/en_US/lessac/medium
LANG_CODE="${PIPER_VOICE%%-*}"                    # en_US
LANG_SHORT="${LANG_CODE%%_*}"                      # en
VOICE_REST="${PIPER_VOICE#*-}"                     # lessac-medium
VOICE_NAME="${VOICE_REST%%-*}"                     # lessac
VOICE_QUALITY="${VOICE_REST##*-}"                  # medium

HF_BASE="https://huggingface.co/rhasspy/piper-voices/resolve/main"
ONNX_URL="${HF_BASE}/${LANG_SHORT}/${LANG_CODE}/${VOICE_NAME}/${VOICE_QUALITY}/${PIPER_VOICE}.onnx?download=true"
JSON_URL="${HF_BASE}/${LANG_SHORT}/${LANG_CODE}/${VOICE_NAME}/${VOICE_QUALITY}/${PIPER_VOICE}.onnx.json?download=true"

if [ ! -f "$MODEL_DIR/${PIPER_VOICE}.onnx" ]; then
  echo "Downloading voice model: $PIPER_VOICE..."
  curl -L -o "$MODEL_DIR/${PIPER_VOICE}.onnx" "$ONNX_URL"
  curl -L -o "$MODEL_DIR/${PIPER_VOICE}.onnx.json" "$JSON_URL"
else
  echo "Voice model already at $MODEL_DIR/${PIPER_VOICE}.onnx"
fi

echo ""
echo "=== Setup complete ==="
echo "whisper-cli: $(which whisper-cli 2>/dev/null || echo 'not in PATH')"
echo "piper:       $(which piper 2>/dev/null || echo 'not in PATH')"
echo "Models:      $MODEL_DIR/"
ls -lh "$MODEL_DIR/"
