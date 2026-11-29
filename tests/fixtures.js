import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, test as base } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const electronBinary = path.join(root, "node_modules/electron/dist/electron");

export const savedCookiesFile = path.join(root, "tests/.auth/youtube.cookies.txt");

export function cookieLine(name, expiresAt) {
  return `.youtube.com\tTRUE\t/\tTRUE\t${expiresAt}\t${name}\tvalue\n`;
}

export function writeCookies(dir, ...lines) {
  fs.writeFileSync(path.join(dir, "youtube.cookies.txt"), `# Netscape HTTP Cookie File\n${lines.join("")}`);
}

export const test = base.extend({
  dataDir: async ({}, use) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "youtube-sampler-test-"));
    const downloads = path.join(dir, "downloads");
    const samples = path.join(dir, "samples");
    fs.mkdirSync(downloads);
    fs.mkdirSync(samples);
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ downloads_dir: downloads, samples_dir: samples }),
    );
    await use(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  },

  launch: async ({ dataDir }, use) => {
    const apps = [];
    await use(async () => {
      const env = { ...process.env, YOUTUBE_SAMPLER_DIR: dataDir };
      delete env.VITE_DEV_SERVER_URL;
      const app = await electron.launch({
        executablePath: electronBinary,
        args: [root, "--no-sandbox", `--user-data-dir=${path.join(dataDir, "profile")}`],
        env,
      });
      apps.push(app);
      return { app, page: await app.firstWindow() };
    });
    await Promise.all(apps.map((app) => app.close().catch(() => {})));
  },
});

export { expect } from "@playwright/test";
