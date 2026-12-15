/**
 * One place that knows how to start Chromium for TemplateViral's engine.
 *
 * Why the flags: the site's Alight Motion engine needs WebGL2 and keeps a live
 * GL context while it compiles shaders. In a container without a GPU the two
 * software backends behave very differently. SwiftShader (ANGLE's Vulkan path)
 * crashes its GPU process on that workload, which the page reports as
 * "WebGL2 context lost". Mesa's llvmpipe (ANGLE's GL path) runs the same
 * shaders fine. So `auto` probes the backends once and keeps the first that
 * renders a pixel, instead of trusting a flag that happens to be in a guide.
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { config } from "./config.mjs";
import { log } from "./logger.mjs";

export const GL_BACKENDS = ["angle-gl", "swiftshader"];

const BACKEND_ARGS = {
  "angle-gl": ["--use-gl=angle", "--use-angle=gl"],
  swiftshader: ["--use-gl=angle", "--use-angle=swiftshader"],
};

/**
 * Mesa's EGL is unpacked into ./gl by scripts/setup-gl.mjs on hosts that ship
 * Mesa without it (the Pterodactyl Node egg). When it is there, ANGLE-GL uses
 * llvmpipe instead of silently falling back to SwiftShader, which is what the
 * TemplateViral engine crashes on.
 */
const LOCAL_GL = path.resolve("gl/lib");
const hasLocalGl = fs.existsSync(path.join(LOCAL_GL, "libEGL.so.1"));

const BACKEND_ENV = {
  "angle-gl": {
    LIBGL_ALWAYS_SOFTWARE: "1",
    GALLIUM_DRIVER: "llvmpipe",
    ...(hasLocalGl ? { LD_LIBRARY_PATH: `${LOCAL_GL}:/usr/lib/x86_64-linux-gnu`, LIBGL_DRIVERS_PATH: path.join(LOCAL_GL, "dri") } : {}),
  },
  swiftshader: {},
};

/** The Chromium we will actually run: an explicit CHROME_PATH, else Playwright's. */
export function resolveChrome() {
  if (config.chromePath) {
    const exists = fs.existsSync(config.chromePath);
    return { path: config.chromePath, exists, source: "CHROME_PATH" };
  }
  try {
    const bundled = chromium.executablePath();
    return { path: bundled, exists: !!bundled && fs.existsSync(bundled), source: "playwright" };
  } catch (error) {
    return { path: "", exists: false, source: `playwright: ${String(error && error.message ? error.message : error).slice(0, 80)}` };
  }
}

export function browserArgs(backend) {
  const args = [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu-sandbox",
    "--disable-gpu-watchdog",
    "--ignore-gpu-blocklist",
    "--enable-unsafe-swiftshader",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--autoplay-policy=no-user-gesture-required",
    "--mute-audio",
    "--no-first-run",
    "--no-default-browser-check",
    ...(BACKEND_ARGS[backend] ?? []),
  ];
  // A container without /dev/shm and without a display still needs a stable
  // window size, otherwise the editor's responsive layout picks the phone view.
  args.push("--window-size=1400,1000");
  return args;
}

export function browserEnv(backend) {
  return { ...process.env, ...(BACKEND_ENV[backend] ?? {}) };
}

let cachedBackend = null;

export async function launchBrowser({ backend = cachedBackend ?? (config.gl === "auto" ? "angle-gl" : config.gl), headless = config.headless } = {}) {
  const chrome = resolveChrome();
  const options = {
    headless,
    args: browserArgs(backend),
    env: browserEnv(backend),
    timeout: 60_000,
  };
  if (chrome.path && chrome.exists && chrome.source === "CHROME_PATH") options.executablePath = chrome.path;
  else if (chrome.exists) options.executablePath = chrome.path;
  const browser = await chromium.launch(options);
  log.debug("browser.launched", { backend, headless, path: chrome.path });
  return browser;
}

/**
 * Launch once with each candidate backend and keep the first whose WebGL2
 * survives a real shader compile. The result is cached for the process life.
 */
export async function launchBestBrowser({ force = false } = {}) {
  if (cachedBackend && !force) return { browser: await launchBrowser({ backend: cachedBackend }), backend: cachedBackend };
  const order = config.gl === "auto" ? GL_BACKENDS : [config.gl, ...GL_BACKENDS.filter((b) => b !== config.gl)];
  const failures = [];
  for (const backend of order) {
    let browser = null;
    try {
      browser = await launchBrowser({ backend });
      const page = await browser.newPage();
      await page.goto("about:blank");
      const ok = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        const gl = canvas.getContext("webgl2");
        if (!gl) return false;
        const make = (type, src) => {
          const shader = gl.createShader(type);
          gl.shaderSource(shader, src);
          gl.compileShader(shader);
          return shader;
        };
        const program = gl.createProgram();
        gl.attachShader(program, make(gl.VERTEX_SHADER, "#version 300 es\nin vec2 p; void main(){ gl_Position = vec4(p,0.0,1.0); }"));
        gl.attachShader(program, make(gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float; out vec4 o; void main(){ o=vec4(1.0); }"));
        gl.linkProgram(program);
        const linked = !!gl.getProgramParameter(program, gl.LINK_STATUS);
        const px = new Uint8Array(4);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        return linked && !gl.isContextLost();
      });
      await page.close();
      if (ok) {
        cachedBackend = backend;
        log.info("browser.backend_selected", { backend });
        return { browser, backend };
      }
      failures.push({ backend, reason: "WebGL2 probe failed" });
      await browser.close().catch(() => {});
    } catch (error) {
      failures.push({ backend, reason: String(error && error.message ? error.message : error).slice(0, 200) });
      if (browser) await browser.close().catch(() => {});
    }
  }
  const detail = failures.map((f) => `${f.backend}: ${f.reason}`).join("; ");
  const error = new Error(`Tidak ada Chromium yang bisa menjalankan WebGL2 (${detail})`);
  error.code = "NO_WEBGL2";
  throw error;
}

export function localGlAvailable() {
  return hasLocalGl;
}

export function activeBackend() {
  return cachedBackend;
}

/** Temp upload directory for one job, removed by the job itself. */
export function jobUploadDir(jobId) {
  return path.join(config.dataDir, "jobs", jobId, "photos");
}
