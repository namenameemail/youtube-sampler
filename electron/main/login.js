import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { sidecarPath } from "./binaries.js";
import { cookiesPath, logPath, writeLog } from "./log.js";

const loginUrl =
  "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F";
const sessionCookies = new Set(["SAPISID", "__Secure-3PSID"]);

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

function exportBrowserCookies(bin, browser, file) {
  fs.rmSync(file, { force: true });
  return new Promise((resolve) => {
    const proc = spawn(bin, ["--no-update", "--cookies-from-browser", browser, "--cookies", file]);
    let output = "";
    const take = (buf) => {
      output += buf.toString();
    };
    proc.stdout.on("data", take);
    proc.stderr.on("data", take);
    proc.on("close", () => {
      writeLog(`[youtube_login] ${output.trim().split("\n").slice(-3).join(" | ")}`);
      resolve();
    });
  });
}

function hasSession(file) {
  if (!fs.existsSync(file)) return false;
  const now = Date.now() / 1000;
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .some((line) => {
      const [domain, , , , expires, name] = line.replace(/^#HttpOnly_/, "").split("\t");
      return /(youtube|google)\.com$/.test(domain) && sessionCookies.has(name) && (Number(expires) === 0 || Number(expires) > now);
    });
}

export function checkSavedLogin() {
  const file = cookiesPath();
  if (!fs.existsSync(file)) return { status: "missing" };
  if (hasSession(file)) return { status: "ok" };
  fs.rmSync(file, { force: true });
  writeLog("[youtube_login] saved cookies expired");
  return { status: "expired" };
}

export async function exportSessionCookies(file, onBrowser) {
  const bin = sidecarPath("yt-dlp");
  if (!bin) throw new Error("yt-dlp не найден — запустите npm run fetch-binaries");

  const browser = detectBrowser();
  writeLog(`[youtube_login] browser=${browser}`);
  onBrowser?.(browser);
  await exportBrowserCookies(bin, browser, file);
  return { browser, loggedIn: hasSession(file) };
}

export async function startYoutubeLogin(onStatus) {
  const { browser, loggedIn } = await exportSessionCookies(cookiesPath(), (name) =>
    onStatus(`Чтение cookies из ${name}…`),
  );

  if (loggedIn) return { status: "ok", browser };

  onStatus("Вход не найден, открываю YouTube в браузере…");
  spawn("xdg-open", [loginUrl], { detached: true, stdio: "ignore" }).unref();
  return {
    status: "need_login",
    browser,
    message: `Войдите в YouTube в ${browser} и нажмите «YouTube login» снова\nЛог: ${logPath()}`,
  };
}
