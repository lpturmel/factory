#!/usr/bin/env bash
# Sets up dictation for the factory app (ui/server/dictation): installs whisper.cpp (whisper-cli, Metal on Apple
# silicon) with Homebrew and downloads the Whisper model into $FACTORY_HOME/models. Safe to run again.
# Model: large-v3-turbo, 5-bit quantized: ~574 MB on disk, ~850 MB of memory while it transcribes, multilingual.
# Override with FACTORY_WHISPER_MODEL_NAME (any ggml-*.bin from huggingface.co/ggerganov/whisper.cpp) and point
# the server at it with FACTORY_WHISPER_MODEL.
set -euo pipefail

home="${FACTORY_HOME:-$HOME/.factory}"
name="${FACTORY_WHISPER_MODEL_NAME:-ggml-large-v3-turbo-q5_0.bin}"
dest="$home/models/$name"
url="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$name"

if ! command -v whisper-cli >/dev/null 2>&1; then
  command -v brew >/dev/null 2>&1 || { echo "Homebrew is needed: https://brew.sh" >&2; exit 1; }
  echo "Installing whisper.cpp…"
  brew install whisper-cpp
fi
echo "whisper-cli: $(command -v whisper-cli)"

if [ -s "$dest" ]; then
  echo "Model already there: $dest ($(du -h "$dest" | cut -f1))"
else
  mkdir -p "$home/models"
  echo "Downloading $name…"
  curl -fL --retry 3 -C - --progress-bar -o "$dest.part" "$url"
  mv "$dest.part" "$dest"
  echo "Model: $dest ($(du -h "$dest" | cut -f1))"
fi

# A one-second silent clip proves the binary loads the model (GPU init included).
probe="$(mktemp -d)"
trap 'rm -rf "$probe"' EXIT
python3 - "$probe/silence.wav" <<'PY'
import sys, wave
with wave.open(sys.argv[1], "wb") as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(b"\0\0" * 16000)
PY
if whisper-cli -m "$dest" -f "$probe/silence.wav" -l auto -nt -np >/dev/null 2>&1; then
  echo "Dictation is ready. Restart the factory app, then use the mic beside any job text field."
else
  echo "whisper-cli could not load $dest. Delete it and run this script again." >&2
  exit 1
fi
