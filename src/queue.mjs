/**
 * A bounded queue. Chromium with software WebGL is expensive, so the queue is
 * the thing that keeps the container alive: one browser at a time by default,
 * a hard timeout per job, and a cancel that really stops the browser.
 */
import { config } from "./config.mjs";
import { log } from "./logger.mjs";
import { cancelJob, completeJob, failJob, getJob, jobDir, removeJobDir, setProgress, setStatus } from "./jobs.mjs";

const pending = [];
const running = new Map(); // jobId -> { controller, startedAt }
let draining = false;

export function enqueue(job, runner) {
  pending.push({ jobId: job.id, runner });
  setStatus(job, "queued");
  void drain();
}

export function queueDepth() {
  return { pending: pending.length, running: running.size };
}

export function cancel(job) {
  const active = running.get(job.id);
  if (active) {
    active.controller.abort();
    return true;
  }
  const index = pending.findIndex((entry) => entry.jobId === job.id);
  if (index >= 0) {
    pending.splice(index, 1);
    cancelJob(job);
    return true;
  }
  return false;
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (running.size < config.concurrency && pending.length) {
      const entry = pending.shift();
      const job = getJob(entry.jobId);
      if (!job || job.status !== "queued") continue;
      void runJob(job, entry.runner);
    }
  } finally {
    draining = false;
  }
}

async function runJob(job, runner) {
  const controller = new AbortController();
  running.set(job.id, { controller, startedAt: Date.now() });
  job.startedAt = Date.now();
  const logCtx = log.child({ jobId: job.id, templateId: job.templateId });
  logCtx.info("job.started", { slots: job.slots, photos: job.photoCount });

  const timeout = setTimeout(() => {
    logCtx.warn("job.timeout", { ms: config.jobTimeoutMs });
    controller.abort();
  }, config.jobTimeoutMs);

  try {
    const workDir = jobDir(job.id);
    const result = await runner({
      signal: controller.signal,
      workDir,
      onStage: (stage, detail) => {
        if (controller.signal.aborted) return;
        setStatus(job, stage);
        logCtx.info("job.stage", { stage, ...detail });
      },
      onProgress: (fraction) => setProgress(job, fraction),
    });
    if (controller.signal.aborted) throw Object.assign(new Error("Pekerjaan dihentikan."), { code: "CANCELLED" });
    completeJob(job, {
      bytes: result.bytes,
      filename: result.filename,
      mimeType: "video/mp4",
      backend: result.backend,
      renderMs: result.renderMs,
      engine: result.engine,
    });
    logCtx.info("job.completed", { bytes: result.bytes, renderMs: result.renderMs, backend: result.backend });
    await removeUploads(job.id);
  } catch (error) {
    const code = error?.code ?? (controller.signal.aborted ? "TIMEOUT" : "RENDER_FAILED");
    // An Error's `message` is not enumerable, so it is copied explicitly.
    failJob(job, {
      name: error?.name ?? "Error",
      message: typeof error?.message === "string" ? error.message : String(error),
      code,
      detail: error?.detail ?? null,
    });
    logCtx.error("job.failed", { code, message: String(error?.message ?? error), detail: error?.detail ?? null });
    await removeUploads(job.id);
  } finally {
    clearTimeout(timeout);
    running.delete(job.id);
    void drain();
  }
}

/** Photos are only needed while the browser runs; they never stay on disk. */
async function removeUploads(jobId) {
  const { rm } = await import("node:fs/promises");
  const path = await import("node:path");
  await rm(path.join(jobDir(jobId), "photos"), { recursive: true, force: true }).catch(() => {});
}
