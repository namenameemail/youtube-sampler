import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { jsRuntimeArgs, sidecarPath } from "./binaries.js";
import { cookiesPath, writeLog } from "./log.js";

const loginUrl =
  "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F";
const publicUrl = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const minCookies = 25;

function detectBrowser() {
  for (const [cmd, args] of [
    ["xdg-settings", ["get", "default-web-browser"]],
    ["xdg-mime", ["query", "default", "x-scheme-handler/https"]],
  ]) {
    const result = spawnSync(cmd, args, { encoding: "utf8", timeout: 4000 });
    const name = (result.stdout ?? "").toLowerCase();
    if (result.status !== 0 || !name.trim()) continue;
    if (name.includes("firefox")) return "firefox";
    if (name.includes("chromium")) return "chromium";
    if (name.includes("brave")) return "brave";
    if (name.includes("edge")) return "edge";
    if (name.includes("chrome")) return "chrome";
  }
  return "chrome";
}

function extractedCount(text) {
  const match = text.match(/Extracted (\d+)/);
  return match ? Number(match[1]) : null;
}

function runYtdlp(args) {
  const bin = sidecarPath("yt-dlp");
  if (!bin) return Promise.reject(new Error("yt-dlp не найден — запустите npm run fetch-binaries"));
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, [...jsRuntimeArgs(), ...args]);
    let text = "";
    const take = (buf) => {
      text += buf.toString();
    };
    proc.stdout.on("data", take);
    proc.stderr.on("data", take);
    proc.on("close", (code) => {
      writeLog(`[youtube_login] code=${code}`);
      const count = extractedCount(text);
      if (count != null && count < minCookies) {
        reject(new Error(`cookies=${count} — войдите в YouTube в Chrome`));
        return;
      }
      if (code === 0) resolve(text);
      else reject(new Error(text.trim().split("\n").slice(-6).join("\n") || "login failed"));
    });
  });
}

export async function startYoutubeLogin(verifyUrls = []) {
  const bin = sidecarPath("yt-dlp");
  if (!bin) throw new Error("yt-dlp не найден — запустите npm run fetch-binaries");

  const browser = detectBrowser();
  const url = verifyUrls.map((item) => String(item).trim()).find(Boolean) || publicUrl;
  const probe = ["-j", "--no-playlist", "--no-warnings", url];
  writeLog(`[youtube_login] browser=${browser}`);

  const file = cookiesPath();
  if (fs.existsSync(file)) {
    try {
      await runYtdlp(["--cookies", file, ...probe]);
      return { status: "ok", browser };
    } catch {
      fs.rmSync(file, { force: true });
      writeLog("[youtube_login] stale cookie cache, retry from browser");
    }
  }

  try {
    await runYtdlp(["--cookies-from-browser", browser, "--cookies", file, ...probe]);
    return { status: "ok", browser };
  } catch (err) {
    writeLog(`[youtube_login] ${err.message}`);
    spawn("xdg-open", [loginUrl], { detached: true, stdio: "ignore" }).unref();
    return {
      status: "need_login",
      browser,
      message: `Войдите в YouTube в Chrome (${browser}) и нажмите «Войти в YouTube» снова`,
    };
  }
}