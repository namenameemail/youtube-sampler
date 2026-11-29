import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { bundledSidecarPath, sidecarPath, userYtdlpPath } from "./binaries.js";
import { writeLog } from "./log.js";

const execFileAsync = promisify(execFile);
const staleDays = 30;
const recentUpdateMs = 60 * 60 * 1000;
const reloadErrorRe = /page needs to be reloaded/i;

let running = null;
let updatedAt = 0;

export function isReloadError(text) {
  return reloadErrorRe.test(text);
}

function assetName() {
  if (process.platform === "win32") return "yt-dlp.exe";
  if (process.platform === "darwin") return "yt-dlp_macos";
  return process.arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
}

async function versionOf(file) {
  if (!file) return null;
  try {
    const { stdout } = await execFileAsync(file, ["--version"], { timeout: 20000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function parts(version) {
  return version.split(".").map(Number);
}

function compareVersions(a, b) {
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

function isStale(version) {
  const [year, month, day] = parts(version);
  return Date.now() - Date.UTC(year, month - 1, day) > staleDays * 24 * 60 * 60 * 1000;
}

async function download(target) {
  const { net } = await import("electron");
  const response = await net.fetch(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${assetName()}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.from(await response.arrayBuffer()), { mode: 0o755 });
}

async function install(onStatus) {
  const current = await versionOf(sidecarPath("yt-dlp"));
  onStatus?.("Обновление yt-dlp…");
  const staged = `${userYtdlpPath()}.new`;
  try {
    await download(staged);
    const latest = await versionOf(staged);
    if (!latest || (current && compareVersions(latest, current) <= 0)) return false;
    fs.renameSync(staged, userYtdlpPath());
    writeLog(`[ytdlp] updated ${current ?? "none"} -> ${latest}`);
    return true;
  } catch (err) {
    writeLog(`[ytdlp] update failed: ${err.message}`);
    return false;
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

export function updateYtdlp({ force = false, onStatus } = {}) {
  if (running) return running;
  if (force && Date.now() - updatedAt < recentUpdateMs) return Promise.resolve(false);
  running = (async () => {
    if (!force) {
      const current = await versionOf(sidecarPath("yt-dlp"));
      if (current && !isStale(current)) return false;
    }
    const updated = await install(onStatus);
    if (updated) updatedAt = Date.now();
    return updated;
  })().finally(() => {
    running = null;
  });
  return running;
}

async function dropOutdatedUserCopy() {
  const user = await versionOf(fs.existsSync(userYtdlpPath()) ? userYtdlpPath() : null);
  const bundled = await versionOf(bundledSidecarPath("yt-dlp"));
  if (user && bundled && compareVersions(bundled, user) >= 0) fs.rmSync(userYtdlpPath(), { force: true });
}

export async function maintainYtdlp() {
  await dropOutdatedUserCopy();
  await updateYtdlp();
}
