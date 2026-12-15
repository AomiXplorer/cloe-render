/**
 * Runs after `npm install`. Only checks, never blocks the install: on a panel
 * that restarts the process mid-download, a failing postinstall would take the
 * whole server down. The real download happens at boot, where it is logged.
 */
import fs from "node:fs";
import { chromium } from "playwright";

try {
  const path = chromium.executablePath();
  if (path && fs.existsSync(path)) console.log(`[cloe-render] Chromium sudah ada: ${path}`);
  else console.log("[cloe-render] Chromium belum ada; akan diunduh saat server start.");
} catch (error) {
  console.log(`[cloe-render] Tidak bisa memeriksa Chromium: ${error?.message ?? error}`);
}
