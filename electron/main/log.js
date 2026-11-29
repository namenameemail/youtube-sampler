import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function logFile() {
  const dir = process.env.YOUTUBE_SAMPLER_DIR || path.join(os.tmpdir(), "youtube-sampler");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "sampler.log");
}

export function logPath() {
  return logFile();
}

export function writeLog(message) {
  const ts = new Date().toISOString().replace("T", " ").replace("Z", "");
  fs.appendFileSync(logFile(), `[${ts}] ${message}\n`);
}

export function tailLog(lines = 120) {
  try {
    const all = fs.readFileSync(logFile(), "utf8").split("\n");
    return all.slice(-lines).join("\n").trim();
  } catch {
    return "";
  }
}

export function cookiesPath() {
  return path.join(path.dirname(logFile()), "youtube.cookies.txt");
}
