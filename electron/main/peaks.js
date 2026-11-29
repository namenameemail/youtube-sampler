import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDownloadsDir, loadSettings } from "./settings.js";

const require = createRequire(import.meta.url);
const addonPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../native/build/Release/peaks.node",
);

const minBuckets = 8192;
const maxBuckets = 65536;

let addon;

function native() {
  if (!addon) addon = require(addonPath);
  return addon;
}

export function peakBuckets(durationMs) {
  const seconds = Math.max(1, Math.floor(Number(durationMs) / 1000));
  return Math.min(maxBuckets, Math.max(minBuckets, seconds * 48));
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
  const file = String(wavPath ?? "");
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error("file not found");
  if (path.extname(file).toLowerCase() !== ".wav") throw new Error("only wav segments allowed");
  if (!isAllowed(file)) throw new Error("path not allowed");
  const count = Math.max(1, Math.min(maxBuckets, Math.floor(Number(buckets) || 1)));
  return native().computePeaks(fs.realpathSync(file), count);
}

export function detectOnsets(wavPath, startSec, endSec, params = {}) {
  const file = String(wavPath ?? "");
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error("file not found");
  if (path.extname(file).toLowerCase() !== ".wav") throw new Error("only wav segments allowed");
  if (!isAllowed(file)) throw new Error("path not allowed");
  return native().detectOnsets(
    fs.realpathSync(file),
    Number(startSec) || 0,
    Number(endSec) || 0,
    Number(params.min_duration) || 0,
    Number(params.max_duration) || 0,
    Number(params.sensitivity) || 0,
  );
}
