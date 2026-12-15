/**
 * Which GL stack can actually run TemplateViral's engine on this box?
 *
 * Each candidate is a real Chromium launch that loads the template page and
 * reports the engine's own verdict. The first candidate whose page shows no
 * "Preview failed" wins, and its flags are what the worker then uses.
 */
import fs from "node:fs";
import { chromium } from "playwright";
import { config } from "../src/config.mjs";

const TEMPLATE = process.argv[2] ?? "68";

const candidates = [
  {
    name: "local-mesa-egl",
    args: ["--use-gl=angle", "--use-angle=gl"],
    env: {
      LD_LIBRARY_PATH: "/home/container/gl/lib:/usr/lib/x86_64-linux-gnu",
      LIBGL_ALWAYS_SOFTWARE: "1",
      GALLIUM_DRIVER: "llvmpipe",
      LIBGL_DRIVERS_PATH: "/home/container/gl/lib/dri",
    },
  },
  {
    name: "local-mesa-egl-surfaceless",
    args: ["--use-gl=angle", "--use-angle=gl", "--ozone-platform=headless", "--disable-gpu-sandbox"],
    env: {
      LD_LIBRARY_PATH: "/home/container/gl/lib:/usr/lib/x86_64-linux-gnu",
      LIBGL_ALWAYS_SOFTWARE: "1",
      GALLIUM_DRIVER: "llvmpipe",
      EGL_PLATFORM: "surfaceless",
      LIBGL_DRIVERS_PATH: "/home/container/gl/lib/dri",
    },
  },
];

const baseArgs = [
  "--no-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu-sandbox",
  "--disable-gpu-watchdog",
  "--ignore-gpu-blocklist",
  "--enable-unsafe-swiftshader",
  "--window-size=1400,1000",
];

const results = [];
for (const candidate of candidates) {
  const started = Date.now();
  let browser = null;
  try {
    browser = await chromium.launch({
      headless: candidate.shell ? "shell" : true,
      executablePath: candidate.shell ? undefined : chromium.executablePath(),
      args: [...baseArgs, ...candidate.args],
      env: { ...process.env, ...(candidate.env ?? {}) },
      timeout: 60_000,
    });
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const errors = [];
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });
    const gl = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("webgl2");
      if (!ctx) return { webgl2: false };
      const info = ctx.getExtension("WEBGL_debug_renderer_info");
      return { webgl2: true, renderer: info ? ctx.getParameter(info.UNMASKED_RENDERER_WEBGL) : String(ctx.getParameter(ctx.RENDERER)) };
    });
    await page.goto(`${config.templateBase}/t/${TEMPLATE}`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(14_000);
    const editor = await page.evaluate(() => {
      const text = document.body.innerText;
      const at = text.indexOf("Preview failed");
      const slots = [...document.querySelectorAll("button[aria-label]")].filter((b) => /^Choose photo \d+$/.test(b.getAttribute("aria-label") || "")).length;
      return {
        previewError: at >= 0 ? text.slice(at, at + 90).replace(/\s+/g, " ") : null,
        slots,
        exportDisabled: document.querySelector("#export")?.disabled ?? null,
      };
    });
    results.push({ ...candidate, env: candidate.env ?? {}, ok: !editor.previewError, ms: Date.now() - started, gl, ...editor, errors: errors.slice(0, 3) });
  } catch (error) {
    results.push({ ...candidate, env: candidate.env ?? {}, ok: false, ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 300) });
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

const winner = results.find((r) => r.ok);
const report = { now: new Date().toISOString(), template: TEMPLATE, winner: winner ? { name: winner.name, args: winner.args, env: winner.env } : null, results };
fs.mkdirSync("data", { recursive: true });
fs.writeFileSync("data/glprobe.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify({ winner: report.winner, summary: results.map((r) => ({ name: r.name, ok: r.ok, err: r.previewError ?? r.error ?? null })) }, null, 2));
