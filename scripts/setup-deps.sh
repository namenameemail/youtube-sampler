#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

log_ok() { echo -e "${GREEN}ok${NC}  $*"; }
log_skip() { echo -e "${GREEN}skip${NC}  $*"; }
log_need() { echo -e "${YELLOW}need${NC} $*"; }
log_err() { echo -e "${RED}err${NC}  $*" >&2; }

need_cmd() {
  command -v "$1" >/dev/null 2>&1
}

host_triple() {
  local arch os
  arch="$(uname -m)"
  os="$(uname -s)"
  case "$os:$arch" in
    Linux:x86_64) echo "x86_64-unknown-linux-gnu" ;;
    Linux:aarch64|Linux:arm64) echo "aarch64-unknown-linux-gnu" ;;
    Darwin:x86_64) echo "x86_64-apple-darwin" ;;
    Darwin:arm64) echo "aarch64-apple-darwin" ;;
    MINGW*:x86_64|MSYS*:x86_64|CYGWIN*:x86_64) echo "x86_64-pc-windows-msvc" ;;
    *) echo "unknown" ;;
  esac
}

deb_installed() {
  dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q "install ok installed"
}

brew_installed() {
  brew list "$1" &>/dev/null
}

ensure_node() {
  if need_cmd node && need_cmd npm; then
    log_skip "node $(node --version)"
    return
  fi
  if [[ "$(uname -s)" == "Darwin" ]] && need_cmd brew; then
    log_need "node (brew install node)"
    brew install node
  fi
  if need_cmd node && need_cmd npm; then
    log_ok "node $(node --version)"
    return
  fi
  log_err "node/npm not found. Install Node.js 18+ from https://nodejs.org (macOS: brew install node)"
  exit 1
}

ensure_npm_deps() {
  if [[ -d node_modules/electron && -d node_modules/wavesurfer.js ]]; then
    log_skip "npm dependencies"
    return
  fi
  log_need "npm install"
  npm install
  log_ok "npm dependencies"
}

ensure_sidecars() {
  local triple ytdlp ffmpeg
  triple="$(host_triple)"
  if [[ "$triple" == "unknown" ]]; then
    log_err "unsupported platform for sidecar auto-fetch"
    exit 1
  fi

  ytdlp="binaries/yt-dlp-$triple"
  ffmpeg="binaries/ffmpeg-$triple"

  if [[ -f "$ytdlp" && -x "$ytdlp" && -f "$ffmpeg" && -x "$ffmpeg" ]]; then
    log_skip "sidecars ($triple)"
    return
  fi

  log_need "sidecars ($triple)"
  ONLY_TRIPLE="$triple" bash scripts/fetch-binaries.sh
  log_ok "sidecars ($triple)"
}

ensure_linux_apt() {
  local pkgs=(
    build-essential
    curl
    wget
    pkg-config
    python3
    unzip
  )

  if ! need_cmd apt-get; then
    log_err "apt-get not found"
    exit 1
  fi

  local missing=()
  for pkg in "${pkgs[@]}"; do
    if deb_installed "$pkg"; then
      continue
    fi
    missing+=("$pkg")
  done

  if ((${#missing[@]} == 0)); then
    log_skip "apt packages"
    return
  fi

  log_need "apt: ${missing[*]}"
  if ! need_cmd sudo; then
    log_err "sudo required: sudo apt-get install -y ${missing[*]}"
    exit 1
  fi
  sudo apt-get update -qq
  sudo apt-get install -y "${missing[@]}"
  log_ok "apt packages"
}

ensure_macos_brew() {
  local pkgs=(curl wget pkg-config)
  if ! need_cmd brew; then
    log_err "Homebrew not found: https://brew.sh"
    exit 1
  fi

  local missing=()
  for pkg in "${pkgs[@]}"; do
    brew_installed "$pkg" || missing+=("$pkg")
  done

  if ((${#missing[@]})); then
    log_need "brew: ${missing[*]}"
    brew install "${missing[@]}"
  else
    log_skip "brew base tools"
  fi

  if xcode-select -p &>/dev/null; then
    log_skip "xcode command line tools"
  else
    log_need "xcode command line tools"
    xcode-select --install || true
    log_err "complete Xcode CLT install, then re-run this script"
    exit 1
  fi

}

main() {
  echo "youtube-sampler setup"
  echo "project: $ROOT"
  echo

  case "$(uname -s)" in
    Linux)
      ensure_linux_apt
      ;;
    Darwin)
      ensure_macos_brew
      ;;
    MINGW*|MSYS*|CYGWIN*)
      log_err "setup-deps.sh supports Linux and macOS"
      exit 1
      ;;
    *)
      log_err "unsupported OS: $(uname -s)"
      exit 1
      ;;
  esac

  ensure_node
  ensure_npm_deps
  ensure_sidecars

  echo
  log_ok "ready"
  echo "next: npm run dev"
}

main "$@"
