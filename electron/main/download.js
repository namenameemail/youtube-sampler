import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { jsRuntimeArgs, sidecarPath } from "./binaries.js";
import { cookiesPath, logPath, writeLog } from "./log.js";
import { getDownloadsDir } from "./settings.js";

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

export function cancelJob() {
  generation += 1;
  if (!child) return;
  child.kill("SIGTERM");
  child = null;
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

  const ytdlp = sidecarPath("yt-dlp");
  if (!ytdlp) {
    send(sender, "download-error", "yt-dlp не найден — запустите npm run fetch-binaries");
    return;
  }

  const dir = getDownloadsDir();
  fs.mkdirSync(dir, { recursive: true });
  const cached = existingDownload(dir, videoId);
  if (cached) {
    emitProgress(sender, `Аудио уже в загрузках (${videoId})`, 100);
    send(sender, "download-done", {
      title: videoId,
      video_id: videoId,
      source_path: cached,
      download_cached: true,
    });
    return;
  }

  const args = [
    ...jsRuntimeArgs(),
    "-f",
    "bestaudio/best",
    "--newline",
    "--progress",
    "--no-playlist",
    "--extract-audio",
    "--audio-format",
    "m4a",
    "-o",
    path.join(dir, "%(id)s.%(ext)s"),
  ];
  args.push(...cookieArgs(auth), url);

  emitProgress(sender, "Скачивание…", 5);
  send(sender, "job-stage", { context: "download", message: "Скачивание файла" });
  const proc = spawn(ytdlp, args);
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
    emitProgress(sender, "Скачивание завершено", 100);
    send(sender, "download-done", {
      title: videoId,
      video_id: videoId,
      source_path: file,
      download_cached: false,
    });
  });
}

