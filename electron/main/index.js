import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));

ipcMain.handle("ping", (event) => {
  event.sender.send("job-progress", { message: "ready" });
  return "ok";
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
