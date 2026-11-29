import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configDir } from "./settings.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function triple() {
  if (process.platform === "linux" && process.arch === "x64") return "x86_64-unknown-linux-gnu";
  if (process.platform === "win32" && process.arch === "x64") return "x86_64-pc-windows-msvc";
  if (process.platform === "darwin" && process.arch === "arm64") return "aarch64-apple-darwin";
  if (process.platform === "darwin") return "x86_64-apple-darwin";
  return null;
}

function which(name) {
  const result = spawnSync("which", [name], { encoding: "utf8" });
  const found = (result.stdout ?? "").trim().split("\n")[0];
  return found && fs.existsSync(found) ? found : null;
}

export function jsRuntimeArgs() {
  const node = which("node");
  if (node) return ["--js-runtimes", `node:${node}`];
  const deno = which("deno");
  if (deno) return ["--js-runtimes", `deno:${deno}`];
  return [];
}

function binariesDir() {
  const packaged = path.join(process.resourcesPath || "", "binaries");
  if (process.resourcesPath && fs.existsSync(packaged)) return packaged;
  return path.join(root, "binaries");
}

const exe = process.platform === "win32" ? ".exe" : "";

export function userYtdlpPath() {
  return path.join(configDir(), "bin", `yt-dlp${exe}`);
}

export function bundledSidecarPath(name) {
  const id = triple();
  if (!id) return null;
  const file = path.join(binariesDir(), `${name}-${id}${exe}`);
  return fs.existsSync(file) ? file : null;
}

export function sidecarPath(name) {
  if (name === "yt-dlp" && fs.existsSync(userYtdlpPath())) return userYtdlpPath();
  return bundledSidecarPath(name);
}

function runs(file, args) {
  if (!file) return false;
  const result = spawnSync(file, args, { timeout: 8000 });
  return result.status === 0;
}

export function checkSidecars() {
  return {
    ytdlp: runs(sidecarPath("yt-dlp"), ["--version"]),
    ffmpeg: runs(sidecarPath("ffmpeg"), ["-version"]),
  };
}
