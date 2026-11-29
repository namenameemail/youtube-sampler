import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserWindow } from "electron";
import { assertWav } from "./peaks.js";

const require = createRequire(import.meta.url);
const native = require(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../native/build/Release/peaks.node"),
);

function broadcast(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

let wired = false;

export function wirePlayback() {
  if (wired) return;
  wired = true;
  native.setCallbacks(
    (ms) => broadcast("playback-tick", { ms: Number(ms) || 0 }),
    () => broadcast("playback-ended"),
  );
}

export function preloadPlayback(file) {
  native.preload(assertWav(file));
}

export function startPlayback(file, startMs) {
  native.start(assertWav(file), Math.max(0, Math.floor(Number(startMs) || 0)));
}

export function stopPlayback() {
  native.stop();
}
