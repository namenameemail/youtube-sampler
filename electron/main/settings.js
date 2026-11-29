import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function configDir() {
  if (process.env.YOUTUBE_SAMPLER_DIR) return process.env.YOUTUBE_SAMPLER_DIR;
  const home = process.env.HOME;
  if (home) return path.join(home, ".config", "youtube-sampler");
  return path.join(os.tmpdir(), "youtube-sampler");
}

function settingsPath() {
  return path.join(configDir(), "settings.json");
}

export function defaultDownloadsDir() {
  const home = process.env.HOME;
  if (home) {
    const downloads = path.join(home, "Downloads");
    if (isDir(downloads)) return downloads;
  }
  const xdg = process.env.XDG_DOWNLOAD_DIR;
  if (xdg && isDir(xdg)) return xdg;
  if (home) return path.join(home, "Downloads");
  return os.tmpdir();
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function emptySettings() {
  return { downloads_dir: null, samples_dir: null };
}

export function loadSettings() {
  let settings = emptySettings();
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
    settings = {
      downloads_dir: parsed.downloads_dir ?? null,
      samples_dir: parsed.samples_dir ?? null,
    };
  } catch {
    return settings;
  }

  if (settings.samples_dir && !settings.downloads_dir) {
    settings.downloads_dir = defaultDownloadsDir();
    saveSettings(settings);
  }
  return settings;
}

export function saveSettings(settings) {
  const next = {
    downloads_dir: settings.downloads_dir ?? null,
    samples_dir: settings.samples_dir ?? null,
  };
  fs.mkdirSync(configDir(), { recursive: true });
  fs.writeFileSync(settingsPath(), `${JSON.stringify(next, null, 2)}\n`);
}

export function getDownloadsDir() {
  const dir = loadSettings().downloads_dir;
  if (dir && isDir(dir)) return dir;
  return defaultDownloadsDir();
}

export function folderFromDialog(result) {
  if (!result || result.canceled || !result.filePaths?.[0]) return null;
  return result.filePaths[0];
}
