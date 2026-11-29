import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDownloadsDir, loadSettings } from "./settings.js";

const require = createRequire(import.meta.url);

function addonFile() {
  const built = path.join(path.dirname(fileURLToPath(import.meta.url)), "../native/build/Release/peaks.node");
  const unpacked = built.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  return fs.existsSync(unpacked) ? unpacked : built;
}

const minBuckets = 8192;
const maxBuckets = 65536;

let loaded;

export function addon() {
  if (!loaded) loaded = require(addonFile());
  return loaded;
}

function native() {
  return addon();
}

export function peakBuckets(durationMs) {
  const seconds = Math.max(1, Math.floor(Number(durationMs) / 1000));
  return Math.min(maxBuckets, Math.max(minBuckets, seconds * 48));
}

export function assertWav(file) {
  const target = String(file ?? "");
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new Error("file not found");
  if (path.extname(target).toLowerCase() !== ".wav") throw new Error("only wav segments allowed");
  if (!isAllowed(target)) throw new Error("path not allowed");
  return fs.realpathSync(target);
}

function isAllowed(file) {
  const canonical = fs.realpathSync(file);
  const roots = [path.join(os.tmpdir(), "youtube-sampler"), getDownloadsDir()];
  const samples = loadSettings().samples_dir;
  if (samples) roots.push(samples);
  return roots.some((root) => {
    let base = root;
    try {
      base = fs.realpathSync(root);
    } catch {
      base = path.resolve(root);
    }
    return canonical === base || canonical.startsWith(base + path.sep);
  });
}

export function computeSourcePeaks(wavPath, buckets) {
  const file = assertWav(wavPath);
  const count = Math.max(1, Math.min(maxBuckets, Math.floor(Number(buckets) || 1)));
  return native().computePeaks(file, count);
}

export function detectOnsets(wavPath, startSec, endSec, params = {}) {
  const file = assertWav(wavPath);
  return native().detectOnsets(
    file,
    Number(startSec) || 0,
    Number(endSec) || 0,
    Number(params.min_duration) || 0,
    Number(params.max_duration) || 0,
    Number(params.sensitivity) || 0,
  );
}
