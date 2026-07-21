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
  if need_cmd rustc; then
    rustc -vV | sed -n 's/^host: //p'
    return
  fi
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

ensure_rust() {
  if need_cmd rustc && need_cmd cargo; then
    log_skip "rust $(rustc --version | cut -d' ' -f2)"
    return
  fi
  log_need "rust"
  if ! need_cmd curl; then
    log_err "curl required to install rustup"
    exit 1
  fi
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
  log_ok "rust $(rustc --version | cut -d' ' -f2)"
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

ensure_vendor_wavesurfer() {
  local dest="src/vendor/wavesurfer"
  local plugins="$dest/plugins"
  if [[ -f "$dest/wavesurfer.esm.js" && -f "$plugins/regions.esm.js" ]]; then
    log_skip "wavesurfer vendor"
    return
  fi
  if [[ ! -d node_modules/wavesurfer.js/dist ]]; then
    log_need "npm install (wavesurfer.js)"
    npm install
  fi
  log_need "vendor wavesurfer.js"
  mkdir -p "$plugins"
  cp node_modules/wavesurfer.js/dist/wavesurfer.esm.js "$dest/"
  cp node_modules/wavesurfer.js/dist/plugins/regions.esm.js \
     node_modules/wavesurfer.js/dist/plugins/hover.esm.js \
     node_modules/wavesurfer.js/dist/plugins/zoom.esm.js \
     "$plugins/"
  log_ok "wavesurfer vendor"
}

ensure_npm_deps() {
  if [[ -d node_modules/@tauri-apps/cli && -d node_modules/wavesurfer.js ]]; then
    log_skip "npm dependencies"
    ensure_vendor_wavesurfer
    return
  fi
  log_need "npm install"
  npm install
  log_ok "npm dependencies"
  ensure_vendor_wavesurfer
}

ensure_sidecars() {
  local triple ytdlp ffmpeg
  triple="$(host_triple)"
  if [[ "$triple" == "unknown" ]]; then
    log_err "unsupported platform for sidecar auto-fetch"
    exit 1
  fi

  ytdlp="src-tauri/binaries/yt-dlp-$triple"
  ffmpeg="src-tauri/binaries/ffmpeg-$triple"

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
    file
    libssl-dev
    pkg-config
    patchelf
    unzip
    libwebkit2gtk-4.1-dev
    libjavascriptcoregtk-4.1-dev
    librsvg2-dev
    python3-secretstorage
  )

  if deb_installed libayatana-appindicator3-dev; then
    :
  elif deb_installed libappindicator3-dev; then
    :
  else
    pkgs+=(libayatana-appindicator3-dev)
  fi

  if ! need_cmd apt-get; then
    log_err "apt-get not found; install Tauri Linux deps manually: https://tauri.app/start/prerequisites/"
    exit 1
  fi

  local missing=()
  for pkg in "${pkgs[@]}"; do
    if deb_installed "$pkg"; then
      continue
    fi
    if [[ "$pkg" == "libayatana-appindicator3-dev" ]] && deb_installed libappindicator3-dev; then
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
  if ! sudo apt-get install -y "${missing[@]}"; then
    if [[ " ${missing[*]} " == *" libayatana-appindicator3-dev "* ]]; then
      log_need "retry with libappindicator3-dev"
      local alt=()
      for pkg in "${missing[@]}"; do
        [[ "$pkg" == "libayatana-appindicator3-dev" ]] && alt+=(libappindicator3-dev) || alt+=("$pkg")
      done
      sudo apt-get install -y "${alt[@]}"
    else
      exit 1
    fi
  fi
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

  echo "Tauri macOS deps (webkit etc.) are usually resolved on first 'npm run tauri build'."
  echo "If build fails, see https://tauri.app/start/prerequisites/"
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
      log_err "On Windows run build-windows.cmd instead of setup-deps.sh"
      exit 1
      ;;
    *)
      log_err "unsupported OS: $(uname -s)"
      exit 1
      ;;
  esac

  ensure_rust
  ensure_node
  ensure_npm_deps
  ensure_sidecars

  echo
  log_ok "ready"
  echo "next: npm run tauri dev"
}

main "$@"
