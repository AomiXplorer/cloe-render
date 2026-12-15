/**
 * The honest checks the project needs before it promises anything.
 *
 * Nothing here guesses. Each probe reports what the browser actually did:
 * whether a WebGL2 context exists, whether a shader links, whether the pixel
 * came back, whether the context survived, and whether TemplateViral's own
 * engine boots on the template page. A missing GPU is reported as a missing
 * GPU, not hidden behind a fake render.
 */
import fs from "node:fs";
import os from "node:os";
import { config } from "./config.mjs";
import { log } from "./logger.mjs";
import { browserArgs, launchBrowser, resolveChrome, GL_BACKENDS } from "./browser.mjs";

const PROBE = () => {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const result = { webgl2: false, linked: false, pixel: null, lost: false, renderer: null, vendor: null, error: null };
  let gl = null;
  try {
    gl = canvas.getContext("webgl2", { antialias: false, powerPreference: "high-performance" });
  } catch (error) {
    result.error = String(error && error.message ? error.message : error);
  }
  if (!gl) {
    result.error = result.error || "getContext('webgl2') returned null";
    return result;
  }
  result.webgl2 = true;
  const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
  result.vendor = debugInfo ? gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
  result.renderer = debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  canvas.addEventListener("webglcontextlost", () => { result.lost = true; });
  try {
    const vs = "#version 300 es\nin vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }";
    const fsSrc = "#version 300 es\nprecision highp float; out vec4 o; void main(){ o = vec4(0.0, 1.0, 0.0, 1.0); }";
    const make = (type, src) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      return shader;
    };
    const program = gl.createProgram();
    gl.attachShader(program, make(gl.VERTEX_SHADER, vs));
    gl.attachShader(program, make(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(program);
    result.linked = !!gl.getProgramParameter(program, gl.LINK_STATUS);
    if (!result.linked) result.error = gl.getProgramInfoLog(program) || "link failed";
    gl.clearColor(0, 0, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const px = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    result.pixel = Array.from(px);
    result.lost = gl.isContextLost();
  } catch (error) {
    result.error = String(error && error.message ? error.message : error);
  }
  return result;
};

const LIBS = [
  "libnss3.so",
  "libnspr4.so",
  "libatk-1.0.so.0",
  "libatk-bridge-2.0.so.0",
  "libcups.so.2",
  "libdrm.so.2",
  "libgbm.so.1",
  "libasound.so.2",
  "libxkbcommon.so.0",
  "libatspi.so.0",
  "libXcomposite.so.1",
  "libXdamage.so.1",
  "libXfixes.so.3",
  "libXrandr.so.2",
  "libpango-1.0.so.0",
  "libcairo.so.2",
  "libGL.so.1",
  "libEGL.so.1",
  "libGLX.so.0",
];

function findLibs() {
  const dirs = [
    "/usr/lib/x86_64-linux-gnu",
    "/usr/lib/aarch64-linux-gnu",
    "/usr/lib64",
    "/usr/lib",
    "/lib/x86_64-linux-gnu",
    "/lib64",
  ];
  const found = {};
  for (const name of LIBS) {
    found[name] = dirs.some((dir) => {
      try {
        return fs.existsSync(`${dir}/${name}`);
      } catch {
        return false;
      }
    });
  }
  // Mesa's software rasteriser is what makes WebGL2 work without a GPU.
  found["swrast_dri.so"] = dirs.some((dir) => fs.existsSync(`${dir}/dri/swrast_dri.so`));
  found["libGLX_mesa.so.0"] = dirs.some((dir) => fs.existsSync(`${dir}/libGLX_mesa.so.0`));
  return found;
}

/** Probe one GL backend in a throwaway browser. */
export async function probeBackend(backend) {
  const started = Date.now();
  let browser = null;
  try {
    browser = await launchBrowser({ backend, headless: true });
    const page = await browser.newPage();
    await page.goto("about:blank");
    const probe = await page.evaluate(PROBE);
    return { backend, ok: probe.webgl2 && probe.linked && !probe.lost, ms: Date.now() - started, ...probe };
  } catch (error) {
    return {
      backend,
      ok: false,
      ms: Date.now() - started,
      webgl2: false,
      error: String(error && error.message ? error.message : error).slice(0, 600),
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

/** Does TemplateViral's own engine boot on a template page here? */
export async function probeEditor(templateId = "68", backend) {
  let browser = null;
  const started = Date.now();
  try {
    browser = await launchBrowser({ backend, headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text().slice(0, 300));
    });
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
    await page.goto(`${config.templateBase}/t/${templateId}`, { waitUntil: "domcontentloaded", timeout: config.actionTimeoutMs });
    await page.waitForTimeout(12_000);
    const state = await page.evaluate(() => {
      const text = document.body.innerText;
      const at = text.indexOf("Preview failed");
      const slotButtons = [...document.querySelectorAll("button[aria-label]")].filter((b) =>
        /^Choose photo \d+$/.test(b.getAttribute("aria-label") || ""),
      ).length;
      return {
        previewError: at >= 0 ? text.slice(at, at + 180).replace(/\s+/g, " ") : null,
        slots: slotButtons,
        exportDisabled: document.querySelector("#export") ? document.querySelector("#export").disabled : null,
        crossOriginIsolated: self.crossOriginIsolated,
        sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
      };
    });
    return { ok: !state.previewError, backend, ms: Date.now() - started, ...state, errors: errors.slice(0, 4) };
  } catch (error) {
    return { ok: false, backend, ms: Date.now() - started, error: String(error && error.message ? error.message : error).slice(0, 600) };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

/** Full report for GET /api/diagnostics. */
export async function diagnose({ deep = false, templateId = "68" } = {}) {
  const chrome = resolveChrome();
  const report = {
    service: "cloe-render",
    now: new Date().toISOString(),
    runtime: {
      node: process.version,
      platform: `${os.type()} ${os.release()}`,
      arch: os.arch(),
      cpus: os.cpus().length,
      memoryTotalMb: Math.round(os.totalmem() / 1024 / 1024),
      memoryFreeMb: Math.round(os.freemem() / 1024 / 1024),
      uptimeSec: Math.round(process.uptime()),
    },
    chrome: {
      path: chrome.path,
      exists: chrome.exists,
      source: chrome.source,
      version: null,
    },
    libs: findLibs(),
    gl: { configured: config.gl, backends: GL_BACKENDS, working: null, probes: [] },
  };

  if (chrome.exists) {
    try {
      const { execFileSync } = await import("node:child_process");
      report.chrome.version = execFileSync(chrome.path, ["--version"], { encoding: "utf8" }).trim();
    } catch (error) {
      report.chrome.version = `unavailable: ${String(error && error.message ? error.message : error).slice(0, 120)}`;
    }
  }

  if (deep && chrome.exists) {
    for (const backend of GL_BACKENDS) {
      const probe = await probeBackend(backend);
      report.gl.probes.push(probe);
      if (probe.ok && !report.gl.working) report.gl.working = backend;
      log.info("diagnostics.gl_probe", { backend, ok: probe.ok, renderer: probe.renderer, error: probe.error });
    }
    if (report.gl.working) {
      report.editor = await probeEditor(templateId, report.gl.working);
    }
  }

  report.verdict = verdictOf(report);
  return report;
}

function verdictOf(report) {
  if (!report.chrome.exists) {
    return {
      automaticExport: false,
      reason: "Chromium belum terpasang di server ini.",
      next: "Jalankan `npm install` lalu `npx playwright install chromium` di server, atau set CHROME_PATH.",
    };
  }
  const missing = Object.entries(report.libs).filter(([, ok]) => !ok).map(([name]) => name);
  if (report.gl.working === null && report.gl.probes.length) {
    return {
      automaticExport: false,
      reason: "Tidak ada backend WebGL2 yang bisa menjalankan engine TemplateViral di server ini.",
      missingLibs: missing,
      next: "Gunakan Browser Bridge: export dijalankan di browser pengguna, mesin TemplateViral tetap yang asli.",
    };
  }
  if (report.gl.working) {
    return {
      automaticExport: true,
      reason: `WebGL2 berjalan lewat backend ${report.gl.working}.`,
      missingLibs: missing,
    };
  }
  return { automaticExport: null, reason: "Diagnostik mendalam belum dijalankan.", missingLibs: missing };
}
