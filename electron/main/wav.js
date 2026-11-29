import fs from "node:fs";
import path from "node:path";

const detection = {
  mode: "silence",
  silence_db: -35,
  silence_min_gap: 0.25,
  min_duration: 0.1,
  max_duration: 3,
  sensitivity: 0.5,
};

export function sourceWavPath(dir, videoId) {
  return path.join(dir, `${videoId}.source.wav`);
}

export function analysisPath(dir, videoId) {
  return path.join(dir, `${videoId}.analysis.json`);
}

export function sanitizeDirName(title) {
  let out = String(title ?? "")
    .replace(/[^A-Za-z0-9 \-_]/g, "_")
    .split(/\s+/)
    .join(" ")
    .replace(/^_+|_+$/g, "")
    .trim();
  if (!out) out = "untitled";
  if (out.length > 80) out = out.slice(0, 80).trimEnd();
  return out;
}

export function wavStale(audioPath, wavPath) {
  if (!fs.existsSync(wavPath)) return true;
  if (!audioPath || !fs.existsSync(audioPath)) return false;
  return fs.statSync(audioPath).mtimeMs > fs.statSync(wavPath).mtimeMs;
}

export function wavDurationMs(file) {
  const header = Buffer.alloc(65536);
  const fd = fs.openSync(file, "r");
  const n = fs.readSync(fd, header, 0, header.length, 0);
  fs.closeSync(fd);
  if (header.toString("ascii", 0, 4) !== "RIFF") throw new Error("not a wav file");
  let offset = 12;
  let rate = 0;
  let channels = 0;
  let bits = 0;
  let dataSize = 0;
  while (offset + 8 <= n) {
    const id = header.toString("ascii", offset, offset + 4);
    const size = header.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      channels = header.readUInt16LE(offset + 10);
      rate = header.readUInt32LE(offset + 12);
      bits = header.readUInt16LE(offset + 22);
    } else if (id === "data") {
      dataSize = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (!rate || !channels || !bits || !dataSize) throw new Error("wav header incomplete");
  const samples = dataSize / (channels * (bits / 8));
  return Math.round((samples / rate) * 1000);
}

export function readAnalysis(dir, videoId) {
  const file = analysisPath(dir, videoId);
  try {
    const cache = JSON.parse(fs.readFileSync(file, "utf8"));
    if (cache.version !== 2 || cache.video_id !== videoId) return null;
    return cache;
  } catch {
    return null;
  }
}

export function writeAnalysis({
  dir,
  videoId,
  url,
  title,
  wav,
  durationMs,
  analyzedRanges,
  samplesDir,
  samplesOutputDir,
  segments,
  sourcePeaks,
  detection: detectionParams,
}) {
  const prev = readAnalysis(dir, videoId);
  const cache = {
    version: 2,
    video_id: videoId,
    url: url || prev?.url || "",
    title: title || prev?.title || videoId,
    samples_dir: samplesDir ?? prev?.samples_dir ?? "",
    samples_output_dir: samplesOutputDir ?? prev?.samples_output_dir ?? "",
    analyzed_ranges: analyzedRanges ?? prev?.analyzed_ranges ?? [],
    detection: detectionParams ?? prev?.detection ?? detection,
    segments: segments ?? prev?.segments ?? [],
    source_wav_path: wav,
    source_peaks: sourcePeaks ?? prev?.source_peaks ?? [],
    duration_ms: durationMs || prev?.duration_ms || 0,
  };
  const file = analysisPath(dir, videoId);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cache, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return cache;
}
