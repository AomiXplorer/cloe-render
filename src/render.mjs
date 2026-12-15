/**
 * The whole point of this service: drive the real TemplateViral editor and let
 * TemplateViral's own engine produce the MP4.
 *
 * Nothing here renders video. It opens the site's editor, puts the user's
 * photos into the template's own slots, presses the site's own Export button,
 * waits for the site's engine to finish, and keeps the file the site produced.
 * If the site cannot export here, the job fails with the site's own error text.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.mjs";
import { launchBestBrowser, activeBackend } from "./browser.mjs";

export class RenderError extends Error {
  constructor(message, { code = "RENDER_FAILED", detail = null } = {}) {
    super(message);
    this.name = "RenderError";
    this.code = code;
    this.detail = detail;
  }
}

const SLOT_LABEL = (i) => `button[aria-label="Choose photo ${i}"]`;

function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), ms);
    }),
  ]);
}

/** Reads the editor's own progress text without blocking on a busy main thread. */
async function readProgress(page) {
  try {
    return await withTimeout(
      page.evaluate(() => {
        const text = document.body.innerText;
        const pct = text.match(/(\d{1,3})\s*%/);
        const failed = /export failed|could not export|export gagal/i.test(text);
        const done = /export ready|video ready|download video|saved/i.test(text);
        return { pct: pct ? Number(pct[1]) : null, failed, done };
      }),
      4_000,
      () => new Error("progress read timed out"),
    );
  } catch {
    return { pct: null, failed: false, done: false };
  }
}

/**
 * @param {object} job  { id, templateId, slots, photos: [{slot,name,mime,buffer}], resolution, fps }
 * @param {object} hooks { onStage(stage, detail), onProgress(fraction), signal, workDir }
 */
export async function renderWithTemplateViral(job, hooks) {
  const { onStage, onProgress, signal } = hooks;
  const workDir = hooks.workDir;
  const uploadDir = path.join(workDir, "photos");
  await fs.mkdir(uploadDir, { recursive: true });

  // Photos are written once, then handed to the browser as real files.
  const files = [];
  for (const photo of job.photos) {
    const target = path.join(uploadDir, `${String(photo.slot + 1).padStart(2, "0")}-${photo.name}`);
    await fs.writeFile(target, photo.buffer);
    files.push({ slot: photo.slot, path: target, name: photo.name });
  }

  onStage("opening_editor", { templateId: job.templateId });
  const { browser, backend } = await launchBestBrowser();
  const abort = () => browser.close().catch(() => {});
  if (signal) signal.addEventListener("abort", abort, { once: true });

  const context = await browser.newContext({
    viewport: { width: 1400, height: 1000 },
    acceptDownloads: true,
    locale: "id-ID",
    timezoneId: "Asia/Jakarta",
  });
  const page = await context.newPage();
  const siteErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") siteErrors.push(m.text().slice(0, 300));
  });
  page.on("pageerror", (e) => siteErrors.push(String(e).slice(0, 300)));

  let download = null;
  const downloadPromise = new Promise((resolve) => {
    page.on("download", (d) => {
      download = d;
      resolve(d);
    });
  });

  try {
    const editorUrl = `${config.templateBase}/t/${encodeURIComponent(job.templateId)}`;
    await page.goto(editorUrl, { waitUntil: "domcontentloaded", timeout: config.actionTimeoutMs });

    // The editor is ready when the template's own slot buttons exist.
    await page.waitForSelector(SLOT_LABEL(1), { timeout: config.actionTimeoutMs, state: "attached" });
    const siteSlots = await page.locator('button[aria-label^="Choose photo"]').count();
    if (siteSlots !== job.slots) {
      throw new RenderError(
        `Template ini punya ${siteSlots} slot foto, bukan ${job.slots}. Muat ulang halaman template lalu coba lagi.`,
        { code: "SLOT_MISMATCH", detail: { siteSlots, expected: job.slots } },
      );
    }

    // The engine must be alive before we spend a minute filling slots.
    const engineError = await page.evaluate(() => {
      const text = document.body.innerText;
      const at = text.indexOf("Preview failed");
      return at >= 0 ? text.slice(at, at + 200).replace(/\s+/g, " ") : null;
    });
    if (engineError) {
      throw new RenderError(engineError, { code: "ENGINE_UNAVAILABLE", detail: { backend } });
    }

    onStage("uploading_photos", { slots: job.slots });
    for (const file of files) {
      if (signal?.aborted) throw new RenderError("Pekerjaan dibatalkan.", { code: "CANCELLED" });
      const button = page.locator(SLOT_LABEL(file.slot + 1));
      await button.waitFor({ state: "attached", timeout: config.actionTimeoutMs });
      const chooserPromise = page.waitForEvent("filechooser", { timeout: config.actionTimeoutMs });
      await button.click({ force: true });
      const chooser = await chooserPromise;
      await chooser.setFiles(file.path);
      // The slot is filled when the site turns its button into "Replace photo N".
      await page
        .locator(`button[aria-label="Replace photo ${file.slot + 1}"]`)
        .first()
        .waitFor({ state: "attached", timeout: config.actionTimeoutMs });
      onProgress(((file.slot + 1) / job.slots) * 0.25);
    }

    const filled = await page.evaluate(() => {
      const text = document.body.innerText;
      const match = text.match(/MEDIA\s*\n?\s*(\d+)\s*of\s*(\d+)/i);
      return match ? { filled: Number(match[1]), total: Number(match[2]) } : null;
    });
    if (filled && filled.filled < filled.total) {
      throw new RenderError(`Baru ${filled.filled} dari ${filled.total} slot foto yang terisi di editor.`, {
        code: "SLOTS_NOT_FILLED",
        detail: filled,
      });
    }

    onStage("preparing_export", { resolution: job.resolution ?? "default" });
    const exportButton = page.locator("#export").first();
    if (await exportButton.isDisabled()) {
      throw new RenderError("Tombol Export TemplateViral masih nonaktif setelah semua foto terisi.", {
        code: "EXPORT_DISABLED",
      });
    }
    await exportButton.click({ force: true });

    // The site opens an export sheet; the real render starts from its own button.
    const sheetButton = page.getByRole("button", { name: /^Export MP4$/i }).first();
    await sheetButton.waitFor({ state: "visible", timeout: config.actionTimeoutMs });
    if (job.resolution) {
      const label = job.resolution === "720p" ? /720p/i : /1080p/i;
      const option = page.getByRole("button", { name: label }).first();
      if (await option.count()) await option.click({ force: true }).catch(() => {});
    }
    await sheetButton.click({ force: true });

    onStage("rendering", { backend });
    const started = Date.now();
    let lastPct = 0;
    const deadline = started + config.jobTimeoutMs;

    while (Date.now() < deadline) {
      if (signal?.aborted) throw new RenderError("Pekerjaan dibatalkan.", { code: "CANCELLED" });
      const settled = await Promise.race([
        downloadPromise.then(() => "download"),
        new Promise((resolve) => setTimeout(() => resolve("tick"), 4_000)),
      ]);
      if (settled === "download") break;
      const progress = await readProgress(page);
      if (progress.pct !== null && progress.pct > lastPct) {
        lastPct = progress.pct;
        onProgress(0.25 + Math.min(progress.pct / 100, 1) * 0.7);
      }
      if (progress.failed) {
        throw new RenderError("Engine TemplateViral melaporkan export gagal.", {
          code: "EXPORT_FAILED",
          detail: { siteErrors: siteErrors.slice(0, 5) },
        });
      }
    }

    if (!download) {
      throw new RenderError("Export tidak menghasilkan file dalam batas waktu.", {
        code: "EXPORT_TIMEOUT",
        detail: { ms: Date.now() - started, siteErrors: siteErrors.slice(0, 5) },
      });
    }

    const resultPath = path.join(workDir, "result.mp4");
    await download.saveAs(resultPath);
    const stat = await fs.stat(resultPath);
    if (stat.size < 1024) {
      throw new RenderError("File hasil export terlalu kecil untuk video.", { code: "EMPTY_RESULT", detail: { bytes: stat.size } });
    }
    const head = Buffer.alloc(12);
    const handle = await fs.open(resultPath, "r");
    try {
      await handle.read(head, 0, 12, 0);
    } finally {
      await handle.close();
    }
    if (head.subarray(4, 8).toString("latin1") !== "ftyp") {
      throw new RenderError("File hasil bukan MP4 (header ftyp tidak ada).", { code: "NOT_MP4", detail: { head: head.toString("hex") } });
    }

    onProgress(1);
    return {
      path: resultPath,
      bytes: stat.size,
      filename: download.suggestedFilename() || `templateviral-${job.templateId}.mp4`,
      backend,
      renderMs: Date.now() - started,
      engine: "templateviral",
    };
  } finally {
    if (signal) signal.removeEventListener("abort", abort);
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

export function backendInUse() {
  return activeBackend();
}
