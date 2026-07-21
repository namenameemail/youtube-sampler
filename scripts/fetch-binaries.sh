#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$ROOT/src-tauri/binaries"
mkdir -p "$BIN"

fetch_ytdlp() {
  local triple="$1" out="$2"
  case "$triple" in
    x86_64-unknown-linux-gnu)
      curl -fsSL --retry 3 "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp" -o "$out"
      chmod +x "$out"
      ;;
    x86_64-pc-windows-msvc)
      curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe" -o "$out"
      ;;
    x86_64-apple-darwin|aarch64-apple-darwin)
      curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos" -o "$out"
      chmod +x "$out"
      ;;
    *)
      echo "skip yt-dlp for $triple"
      ;;
  esac
}

fetch_ffmpeg() {
  local triple="$1" out="$2"
  local tmp dir url
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN

  case "$triple" in
    x86_64-unknown-linux-gnu)
      url="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz"
      curl -fsSL --retry 3 "$url" | tar -xJ -C "$tmp"
      cp "$tmp/ffmpeg-master-latest-linux64-gpl/bin/ffmpeg" "$out"
      chmod +x "$out"
      ;;
    x86_64-pc-windows-msvc)
      url="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"
      curl -fsSL "$url" -o "$tmp/ffmpeg.zip"
      unzip -q "$tmp/ffmpeg.zip" -d "$tmp"
      cp "$tmp"/ffmpeg-master-latest-win64-gpl/bin/ffmpeg.exe "$out"
      ;;
    x86_64-apple-darwin)
      url="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-macos64-gpl.zip"
      curl -fsSL "$url" -o "$tmp/ffmpeg.zip"
      unzip -q "$tmp/ffmpeg.zip" -d "$tmp"
      cp "$tmp"/ffmpeg-master-latest-macos64-gpl/bin/ffmpeg "$out"
      chmod +x "$out"
      ;;
    aarch64-apple-darwin)
      url="https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-macosarm64-gpl.zip"
      curl -fsSL "$url" -o "$tmp/ffmpeg.zip"
      unzip -q "$tmp/ffmpeg.zip" -d "$tmp"
      cp "$tmp"/ffmpeg-master-latest-macosarm64-gpl/bin/ffmpeg "$out"
      chmod +x "$out"
      ;;
    *)
      echo "skip ffmpeg for $triple"
      ;;
  esac
}

triples=(
  x86_64-unknown-linux-gnu
  x86_64-pc-windows-msvc
  x86_64-apple-darwin
  aarch64-apple-darwin
)

if [[ -n "${ONLY_TRIPLE:-}" ]]; then
  triples=("$ONLY_TRIPLE")
fi

for triple in "${triples[@]}"; do
  if [[ "$triple" == *windows* ]]; then
    fetch_ytdlp "$triple" "$BIN/yt-dlp-$triple.exe"
    fetch_ffmpeg "$triple" "$BIN/ffmpeg-$triple.exe"
  else
    fetch_ytdlp "$triple" "$BIN/yt-dlp-$triple"
    fetch_ffmpeg "$triple" "$BIN/ffmpeg-$triple"
  fi
done

echo "binaries in $BIN"
