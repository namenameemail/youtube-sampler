import fs from "node:fs";
import path from "node:path";
import { cookieLine, expect, savedCookiesFile, test, writeCookies } from "./fixtures.js";

const hour = 3600;
const nowSeconds = () => Math.floor(Date.now() / 1000);

test.describe("saved cookies on startup", () => {
  test("no cookies file asks to log in", async ({ launch }) => {
    const { page } = await launch();
    await expect(page.locator(".login-status")).toHaveText(/Нет сохранённого входа/);
    await expect(page.locator(".youtube-login-check")).not.toHaveClass(/visible/);
  });

  test("expired session is dropped", async ({ launch, dataDir }) => {
    writeCookies(dataDir, cookieLine("SAPISID", nowSeconds() - hour));
    const { page } = await launch();
    await expect(page.locator(".login-status")).toHaveText(/устарел/);
    await expect(page.locator(".youtube-login-check")).not.toHaveClass(/visible/);
    expect(fs.existsSync(path.join(dataDir, "youtube.cookies.txt"))).toBe(false);
  });

  test("valid session is accepted", async ({ launch, dataDir }) => {
    writeCookies(dataDir, cookieLine("__Secure-3PSID", nowSeconds() + hour));
    const { page } = await launch();
    await expect(page.locator(".login-status")).toHaveText("Вход выполнен");
    await expect(page.locator(".youtube-login-check")).toHaveClass(/visible/);
  });

  test("cookies exported from the browser by the script", async ({ launch, dataDir }) => {
    test.skip(!fs.existsSync(savedCookiesFile), "run npm run test:cookies first");
    fs.copyFileSync(savedCookiesFile, path.join(dataDir, "youtube.cookies.txt"));
    const { page } = await launch();
    await expect(page.locator(".login-status")).toHaveText("Вход выполнен");
    await expect(page.locator(".youtube-login-check")).toHaveClass(/visible/);
  });
});

test.describe("login button reads cookies from the browser", () => {
  test("session is picked up without opening a page", async ({ launch, dataDir }) => {
    const { page } = await launch();
    await expect(page.locator(".login-status")).toHaveText(/Нет сохранённого входа/);

    await page.locator(".youtube-login-btn").click();

    await expect(page.locator(".login-status")).toHaveText(/Вход выполнен \(\w+\)/, { timeout: 30_000 });
    await expect(page.locator(".youtube-login-check")).toHaveClass(/visible/);
    await expect(page.locator(".youtube-login-btn")).toBeEnabled();
    expect(fs.existsSync(path.join(dataDir, "youtube.cookies.txt"))).toBe(true);
  });

  test("saved login survives a restart", async ({ launch, dataDir }) => {
    const first = await launch();
    await first.page.locator(".youtube-login-btn").click();
    await expect(first.page.locator(".login-status")).toHaveText(/Вход выполнен \(\w+\)/, { timeout: 30_000 });
    await first.app.close();

    const second = await launch();
    await expect(second.page.locator(".login-status")).toHaveText("Вход выполнен");
    await expect(second.page.locator(".youtube-login-check")).toHaveClass(/visible/);
    expect(fs.existsSync(path.join(dataDir, "youtube.cookies.txt"))).toBe(true);
  });
});
