/**
 * Runs after `npm install`. Downloads Chromium only when it is not there yet,
 * and never fails the install when the download cannot happen: the worker then
 * reports the real reason through /api/diagnostics instead of dying at boot.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { chromium } from "playwright";

const skip = process.env.SKIP_BROWSER_DOWNLOAD === "1";
if (skip) {
  console.log("[cloe-render] SKIP_BROWSER_DOWNLOAD=1, melewati unduhan Chromium.");
  process.exit(0);
}

let current = "";
try {
  current = chromium.executablePath();
} catch {
  current = "";
}
if (current && fs.existsSync(current)) {
  console.log(`[cloe-render] Chromium sudah ada: ${current}`);
  process.exit(0);
}

console.log("[cloe-render] Mengunduh Chromium untuk Playwright…");
const result = spawnSync("npx", ["playwright", "install", "chromium"], { stdio: "inherit", env: process.env });
if (result.status !== 0) {
  console.warn("[cloe-render] Unduhan Chromium gagal. Server tetap bisa start; cek /api/diagnostics.");
}
