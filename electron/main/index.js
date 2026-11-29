import { app, BrowserWindow, dialog, ipcMain } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeAudio } from "./analyze.js";
import { checkSidecars } from "./binaries.js";
import { cancelJob, startDownload } from "./download.js";
import { checkSavedLogin, startYoutubeLogin } from "./login.js";
import { logPath, tailLog } from "./log.js";
import { preloadPlayback, startPlayback, stopPlayback, wirePlayback } from "./playback.js";
import { computeSourcePeaks } from "./peaks.js";
import { folderFromDialog, getDownloadsDir, loadSettings, saveSettings } from "./settings.js";
import { maintainYtdlp } from "./ytdlp-update.js";

const dir = path.dirname(fileURLToPath(import.meta.url));

ipcMain.handle("ping", () => "ok");

ipcMain.handle("check_sidecars", () => checkSidecars());

ipcMain.handle("get_sampler_log_path", () => logPath());

ipcMain.handle("get_sampler_log_tail", (_event, lines) => tailLog(Number(lines) || 120));

ipcMain.handle("compute_source_peaks", (_event, payload = {}) =>
  computeSourcePeaks(payload.path, payload.buckets),
);

ipcMain.handle("preload_playback", (_event, payload = {}) => preloadPlayback(payload.path));

ipcMain.handle("start_playback", (_event, payload = {}) => startPlayback(payload.path, payload.startMs));

ipcMain.handle("stop_playback", () => stopPlayback());

ipcMain.handle("analyze_youtube_audio", (event, payload) => analyzeAudio(event.sender, payload));

ipcMain.handle("download_youtube_audio", (event, payload) => {
  startDownload(event.sender, payload);
});

ipcMain.handle("cancel_job", () => {
  cancelJob();
});

ipcMain.handle("check_youtube_login", () => checkSavedLogin());

ipcMain.handle("start_youtube_login", (event) =>
  startYoutubeLogin((message) => {
    if (!event.sender.isDestroyed()) event.sender.send("login-status", { message });
  }),
);

ipcMain.handle("get_settings", () => loadSettings());

ipcMain.handle("save_app_settings", (_event, payload = {}) => {
  saveSettings({
    downloads_dir: payload.downloads_dir ?? null,
    samples_dir: payload.samples_dir ?? null,
  });
});

ipcMain.handle("get_downloads_dir", () => getDownloadsDir());

async function pickFolder() {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
  return folderFromDialog(result);
}

ipcMain.handle("pick_downloads_folder", pickFolder);
ipcMain.handle("pick_samples_folder", pickFolder);

ipcMain.handle("close_window", (event) => {
  BrowserWindow.fromWebContents(event.sender)?.close();
});

function createWindow() {
  const win = new BrowserWindow({
    width: 960,
    height: 800,
    frame: false,
    webPreferences: {
      preload: path.join(dir, "../preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    win.loadURL(devUrl);
    return;
  }
  win.loadFile(path.join(dir, "../../renderer/dist/index.html"));
}

app.whenReady().then(() => {
  wirePlayback();
  createWindow();
  void maintainYtdlp();
});

app.on("before-quit", () => {
  cancelJob();
  stopPlayback();
});

app.on("window-all-closed", () => {
  app.quit();
});
