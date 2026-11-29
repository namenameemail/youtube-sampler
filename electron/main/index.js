import { app, BrowserWindow, dialog, ipcMain } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { folderFromDialog, getDownloadsDir, loadSettings, saveSettings } from "./settings.js";

const dir = path.dirname(fileURLToPath(import.meta.url));

ipcMain.handle("ping", (event) => {
  event.sender.send("job-progress", { message: "ready" });
  return "ok";
});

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

app.whenReady().then(createWindow);

app.on("window-all-closed", () => {
  app.quit();
});
