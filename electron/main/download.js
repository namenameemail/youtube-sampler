import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { jsRuntimeArgs, sidecarPath } from "./binaries.js";
import { cookiesPath, logPath, writeLog } from "./log.js";
import { proxyArgs } from "./proxy.js";
import { getDownloadsDir } from "./settings.js";
import { isReloadError, updateYtdlp } from "./ytdlp-update.js";
import { readAnalysis, sourceWavPath, wavDurationMs, wavStale, writeAnalysis } from "./wav.js";

const exts = ["m4a", "mp3", "opus", "aac", "webm", "mkv", "mp4", "wav"];
const idRe = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{6,})/;
const percentRe = /(\d+(?:\.\d+)?)%/;

let child = null;
let generation = 0;

export function extractVideoId(url) {
  return url.trim().match(idRe)?.[1] ?? null;
}

function existingDownload(dir, videoId) {
  for (const ext of exts) {
    const file = path.join(dir, `${videoId}.${ext}`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function send(sender, channel, payload) {
  if (!sender.isDestroyed()) sender.send(channel, payload);
}

function emitProgress(sender, message, percent) {
  send(sender, "job-progress", { step: "download", message, percent });
}

function emitLog(sender, message) {
  writeLog(message);
  send(sender, "job-log", { message });
}

function authError(text) {
  const line = text.toLowerCase();
  return (
    line.includes("sign in to confirm your age") ||
    line.includes("sign in to confirm you're not a bot") ||
    line.includes("use --cookies-from-browser") ||
    line.includes("inappropriate for some users")
  );
}

function cookieArgs(auth) {
  if (!auth.use_browser_auth) return [];
  const file = cookiesPath();
  if (fs.existsSync(file)) return ["--cookies", file];
  return ["--cookies-from-browser", auth.browser || "chrome", "--cookies", file];
}

function spawnDownload(sender, args) {
  return new Promise((resolve) => {
    const proc = spawn(sidecarPath("yt-dlp"), args);
    child = proc;
    let stderr = "";

    const onLine = (line) => {
      const text = line.trim();
      if (!text) return;
      emitLog(sender, `[download] ${text}`);
      const match = text.match(percentRe);
      if (match && (text.includes("[download]") || text.includes("%"))) {
        const pct = Number(match[1]);
        emitProgress(sender, pct >= 100 ? "Обработка аудио…" : `Скачивание: ${Math.round(pct)}%`, 5 + pct * 0.85);
      }
    };

    const take = (buf) => {
      for (const line of buf.toString().split(/\r?\n/)) onLine(line);
    };
    proc.stdout.on("data", take);
    proc.stderr.on("data", (buf) => {
      stderr = (stderr + buf.toString()).slice(-8000);
      take(buf);
    });
    proc.on("close", (code) => {
      if (child === proc) child = null;
      resolve({ code, stderr });
    });
  });
}

async function downloadWithRecovery(sender, args, gen) {
  let result = await spawnDownload(sender, args);
  const recoveries = [
    () => true,
    () => updateYtdlp({ force: true, onStatus: (message) => emitProgress(sender, message, 5) }),
  ];
  for (const recover of recoveries) {
    if (gen !== generation || result.code === 0 || !isReloadError(result.stderr)) break;
    if (!(await recover()) || gen !== generation) break;
    emitProgress(sender, "Повторная попытка…", 5);
    result = await spawnDownload(sender, args);
  }
  return result;
}

export function cancelJob() {
  generation += 1;
  if (!child) return;
  child.kill("SIGTERM");
  child = null;
}

export function jobGeneration() {
  return generation;
}

export function bindChild(proc) {
  child = proc;
}

export function isCurrentJob(gen) {
  return gen === generation;
}

export function startDownload(sender, payload = {}) {
  if (child) {
    child.kill("SIGTERM");
    child = null;
  }
  const gen = ++generation;
  const url = String(payload.url ?? "").trim();
  const auth = payload.download ?? {};
  emitProgress(sender, "Запуск…", 0);
  writeLog(`[download] queued url=${url}`);

  const videoId = extractVideoId(url);
  if (!videoId) {
    send(sender, "download-error", "не удалось определить ID видео из ссылки");
    return;
  }

  const dir = getDownloadsDir();
  fs.mkdirSync(dir, { recursive: true });
  const wav = sourceWavPath(dir, videoId);
  const audio = existingDownload(dir, videoId);
  if (fs.existsSync(wav) && !wavStale(audio, wav)) {
    writeLog(`[download] wav cache hit ${wav}`);
    emitReady(sender, gen, { url, videoId, dir, wav, downloadCached: true });
    return;
  }

  if (audio) {
    writeLog(`[download] audio cache hit ${audio}`);
    void convertAndFinish(sender, gen, { url, videoId, dir, audio, downloadCached: true, title: videoId });
    return;
  }

  if (!sidecarPath("yt-dlp")) {
    send(sender, "download-error", "yt-dlp не найден — запустите npm run fetch-binaries");
    return;
  }

  const args = [
    ...jsRuntimeArgs(),
    ...proxyArgs(),
    "-f",
    "bestaudio/best",
    "--newline",
    "--progress",
    "--no-playlist",
    "--no-simulate",
    "--print-to-file",
    "after_move:title",
    path.join(dir, `.${videoId}.title.txt`),
    "--extract-audio",
    "--audio-format",
    "m4a",
    "-o",
    path.join(dir, "%(id)s.%(ext)s"),
  ];
  args.push(...cookieArgs(auth), url);

  emitProgress(sender, "Скачивание…", 5);
  send(sender, "job-stage", { context: "download", message: "Скачивание файла" });
  void downloadWithRecovery(sender, args, gen).then(({ code, stderr }) => {
    const title = readPrintedTitle(dir, videoId);
    if (gen !== generation) return;
    if (code !== 0) {
      const tail = stderr.trim().split("\n").slice(-8).join("\n");
      const message = authError(tail)
        ? "нужен вход в YouTube — нажмите «YouTube login»"
        : `скачивание не удалось\n${tail}\n\nЛог: ${logPath()}`;
      send(sender, "download-error", message);
      return;
    }
    const file = existingDownload(dir, videoId);
    if (!file) {
      send(sender, "download-error", `файл ${videoId} не найден после скачивания`);
      return;
    }
    void convertAndFinish(sender, gen, { url, videoId, dir, audio: file, downloadCached: false, title });
  });
}

function readPrintedTitle(dir, videoId) {
  const file = path.join(dir, `.${videoId}.title.txt`);
  try {
    const title = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).at(-1);
    return title || videoId;
  } catch {
    return videoId;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function emitReady(sender, gen, { url, videoId, dir, wav, downloadCached, title }) {
  if (gen !== generation) return;
  let durationMs = 0;
  try {
    durationMs = wavDurationMs(wav);
  } catch (err) {
    send(sender, "download-error", String(err.message || err));
    return;
  }
  const cached = readAnalysis(dir, videoId);
  const resolvedTitle = title && title !== videoId ? title : cached?.title || videoId;
  const saved = writeAnalysis({ dir, videoId, url, title: resolvedTitle, wav, durationMs });
  const segments = (saved.segments ?? []).filter((segment) => segment?.file_path && fs.existsSync(segment.file_path));
  emitProgress(sender, "Скачивание завершено", 100);
  send(sender, "download-done", {
    title: resolvedTitle,
    video_id: videoId,
    source_path: wav,
    duration_ms: durationMs,
    download_cached: downloadCached,
    segments,
    analyzed_ranges: saved.analyzed_ranges ?? [],
    samples_output_dir: saved.samples_output_dir ?? "",
  });
}

function convertAndFinish(sender, gen, { url, videoId, dir, audio, downloadCached, title }) {
  if (gen !== generation) return;
  const ffmpeg = sidecarPath("ffmpeg");
  if (!ffmpeg) {
    send(sender, "download-error", "ffmpeg не найден — запустите npm run fetch-binaries");
    return Promise.resolve();
  }
  const wav = sourceWavPath(dir, videoId);
  emitProgress(sender, "Конвертация в WAV…", 88);
  send(sender, "job-stage", { context: "download", message: "Конвертация в WAV" });
  return new Promise((resolve) => {
    const proc = spawn(ffmpeg, [
      "-y",
      "-loglevel",
      "error",
      "-i",
      audio,
      "-ac",
      "1",
      "-ar",
      "44100",
      "-sample_fmt",
      "s16",
      wav,
    ]);
    child = proc;
    let err = "";
    proc.stderr.on("data", (buf) => {
      err = (err + buf.toString()).slice(-2000);
    });
    proc.on("close", (code) => {
      if (child === proc) child = null;
      if (gen !== generation) {
        resolve();
        return;
      }
      if (code !== 0) {
        fs.rmSync(wav, { force: true });
        send(sender, "download-error", err.trim() || `ffmpeg завершился с кодом ${code}`);
        resolve();
        return;
      }
      emitReady(sender, gen, { url, videoId, dir, wav, downloadCached, title });
      resolve();
    });
  });
}

