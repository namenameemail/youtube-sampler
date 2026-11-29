import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sidecarPath } from "./binaries.js";
import { bindChild, isCurrentJob, jobGeneration } from "./download.js";
import { writeLog } from "./log.js";
import { detectOnsets } from "./peaks.js";
import { readAnalysis, writeAnalysis } from "./wav.js";

function send(sender, message, percent) {
  if (!sender.isDestroyed()) sender.send("job-progress", { step: "analyze", message, percent });
}

function parseSilences(stderr) {
  const regions = [];
  let pending = null;
  for (const line of stderr.split(/\n/)) {
    const start = line.match(/silence_start:\s*([0-9.]+)/);
    if (start) pending = Number(start[1]);
    const end = line.match(/silence_end:\s*([0-9.]+)/);
    if (end && pending != null) {
      regions.push([pending, Number(end[1])]);
      pending = null;
    }
  }
  return regions;
}

function invertSilences(silences, duration, minDuration) {
  const sounds = [];
  let cursor = 0;
  for (const [start, end] of silences) {
    if (start > cursor && start - cursor >= minDuration) sounds.push({ start_sec: cursor, end_sec: start });
    cursor = Math.max(cursor, end);
  }
  if (duration > cursor && duration - cursor >= minDuration) {
    sounds.push({ start_sec: cursor, end_sec: duration });
  }
  if (!sounds.length && duration >= minDuration) sounds.push({ start_sec: 0, end_sec: duration });
  return sounds;
}

function mergeMs(ranges) {
  const sorted = ranges
    .filter((range) => range.end_ms > range.start_ms)
    .sort((a, b) => a.start_ms - b.start_ms);
  if (!sorted.length) return [];
  const out = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = out[out.length - 1];
    if (cur.start_ms <= last.end_ms + 1) last.end_ms = Math.max(last.end_ms, cur.end_ms);
    else out.push({ ...cur });
  }
  return out;
}

function overlaps(bound, existing) {
  const start = bound.start_ms;
  const end = bound.end_ms;
  const length = Math.max(end - start, 1);
  return existing.some((item) => {
    const overlap = Math.min(end, item.end_ms) - Math.max(start, item.start_ms);
    if (overlap <= 0) return false;
    const other = Math.max(item.end_ms - item.start_ms, 1);
    return overlap * 100 >= Math.min(length, other) * 50;
  });
}

function silencedetect(wav, startSec, spanSec, params, gen) {
  const ffmpeg = sidecarPath("ffmpeg");
  if (!ffmpeg) return Promise.reject(new Error("ffmpeg не найден — запустите npm run fetch-binaries"));
  const filter = `silencedetect=noise=${params.silence_db}dB:d=${params.silence_min_gap}`;
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpeg, [
      "-loglevel",
      "info",
      "-ss",
      startSec.toFixed(3),
      "-t",
      spanSec.toFixed(3),
      "-i",
      wav,
      "-af",
      filter,
      "-f",
      "null",
      "-",
    ]);
    bindChild(proc);
    let err = "";
    proc.stderr.on("data", (buf) => {
      err += buf.toString();
      if (err.length > 2_000_000) err = err.slice(-2_000_000);
    });
    proc.on("close", (code) => {
      if (!isCurrentJob(gen)) {
        reject(new Error("cancelled"));
        return;
      }
      if (code !== 0) {
        reject(new Error(err.trim().split("\n").slice(-6).join("\n") || `ffmpeg ${code}`));
        return;
      }
      resolve(err);
    });
  });
}

export async function analyzeAudio(sender, payload = {}) {
  const gen = jobGeneration();
  const detection = payload.detection ?? {};
  const sourcePath = String(payload.sourcePath ?? "");
  const samplesDir = String(payload.samplesDir ?? "");
  if (!samplesDir || !fs.existsSync(samplesDir) || !fs.statSync(samplesDir).isDirectory()) {
    throw new Error("папка для сэмплов не найдена");
  }
  if (!sourcePath || !fs.existsSync(sourcePath)) throw new Error("исходный WAV не найден — сначала скачайте аудио");

  const ranges = Array.isArray(payload.analyzeRanges) ? payload.analyzeRanges : [];
  const existing = Array.isArray(payload.existingSegments) ? payload.existingSegments : [];
  send(sender, "Поиск сэмплов…", 15);
  writeLog(`[analyze] start ranges=${ranges.length} mode=${detection.mode || "silence"}`);

  const found = [];
  for (const range of ranges) {
    if (!isCurrentJob(gen)) throw new Error("cancelled");
    const startSec = Number(range.startMs ?? range.start_ms ?? 0) / 1000;
    const endSec = Number(range.endMs ?? range.end_ms ?? 0) / 1000;
    const span = endSec - startSec;
    if (span <= 0) continue;
    if (detection.mode === "onset") {
      const hits = detectOnsets(sourcePath, startSec, endSec, detection);
      for (const hit of hits) {
        found.push({
          start_ms: Math.round(hit.start_sec * 1000),
          end_ms: Math.round(hit.end_sec * 1000),
        });
      }
      continue;
    }
    const stderr = await silencedetect(sourcePath, startSec, span, detection, gen);
    const sounds = invertSilences(parseSilences(stderr), span, Number(detection.min_duration) || 0);
    for (const sound of sounds) {
      found.push({
        start_ms: Math.round((sound.start_sec + startSec) * 1000),
        end_ms: Math.round(Math.min(sound.end_sec + startSec, endSec) * 1000),
      });
    }
  }

  if (!isCurrentJob(gen)) throw new Error("cancelled");
  const fresh = found.filter((bound) => bound.end_ms > bound.start_ms && !overlaps(bound, existing));
  if (!fresh.length && !existing.length) throw new Error("сэмплы не найдены — попробуйте другой режим или параметры");

  const segments = [
    ...existing.map((item, index) => ({ ...item, index: item.index ?? index })),
    ...fresh.map((item, index) => ({ ...item, index: existing.length + index })),
  ];
  const videoId = path.basename(sourcePath).replace(/\.source\.wav$/, "");
  const dir = path.dirname(sourcePath);
  const cached = readAnalysis(dir, videoId);
  const analyzed = mergeMs([
    ...(cached?.analyzed_ranges ?? []),
    ...ranges.map((range) => ({
      start_ms: Number(range.startMs ?? range.start_ms ?? 0),
      end_ms: Number(range.endMs ?? range.end_ms ?? 0),
    })),
  ]);
  if (cached || videoId) {
    writeAnalysis({
      dir,
      videoId,
      url: payload.url || cached?.url || "",
      title: payload.title || cached?.title || videoId,
      wav: sourcePath,
      durationMs: cached?.duration_ms || 0,
      analyzedRanges: analyzed,
    });
  }
  send(sender, "Готово", 100);
  writeLog(`[analyze] segments=${segments.length}`);
  return { segments, analyzed_ranges: analyzed };
}
