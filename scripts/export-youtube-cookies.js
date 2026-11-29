import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exportSessionCookies } from "../electron/main/login.js";

const target = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../tests/.auth/youtube.cookies.txt");

fs.mkdirSync(path.dirname(target), { recursive: true });
const { browser, loggedIn } = await exportSessionCookies(target);

if (!loggedIn) {
  fs.rmSync(target, { force: true });
  console.error(`В ${browser} нет входа в YouTube: войдите в браузере и повторите`);
  process.exit(1);
}

console.log(`Cookies из ${browser} сохранены в ${path.relative(process.cwd(), target)}`);
