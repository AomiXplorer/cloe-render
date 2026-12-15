/**
 * Job state. Deliberately small: one worker process owns its jobs, so the
 * source of truth is memory, mirrored to disk so a restart can still serve a
 * finished file and so a stale directory can always be identified and removed.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "./config.mjs";
import { log } from "./logger.mjs";

export const STATUSES = [
  "queued",
  "opening_editor",
  "uploading_photos",
  "preparing_export",
  "rendering",
  "completed",
  "failed",
];

const jobs = new Map();
const idempotency = new Map();

const hashToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");

export function newJob({ templateId, slots, title, resolution, fps, photoCount }) {
  const id = `job_${Date.now().toString(36)}${crypto.randomBytes(6).toString("hex")}`;
  const token = crypto.randomBytes(24).toString("base64url");
  const job = {
    id,
    tokenHash: hashToken(token),
    status: "queued",
    progress: 0,
    templateId,
    slots,
    title: title || null,
    resolution: resolution || null,
    fps: fps || null,
    photoCount,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    expiresAt: null,
  };
  jobs.set(id, job);
  return { job, token };
}

export function getJob(id) {
  return jobs.get(String(id)) ?? null;
}

export function authorize(job, token) {
  if (!job || !token) return false;
  const given = Buffer.from(hashToken(token));
  const stored = Buffer.from(job.tokenHash);
  if (given.length !== stored.length) return false;
  return crypto.timingSafeEqual(given, stored);
}

export function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    status: job.status,
    progress: job.progress,
    templateId: job.templateId,
    slots: job.slots,
    resolution: job.resolution,
    fps: job.fps,
    engine: "templateviral",
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    expiresAt: job.expiresAt,
    result: job.result,
    error: job.error,
  };
}

export function setStatus(job, status, extra = {}) {
  if (!STATUSES.includes(status)) throw new Error(`Unknown status ${status}`);
  job.status = status;
  job.updatedAt = Date.now();
  Object.assign(job, extra);
  persist(job).catch((error) => log.warn("jobs.persist_failed", { id: job.id, error }));
}

export function setProgress(job, fraction) {
  const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
  // Progress only moves forward: a stalled engine must not make the bar jump back.
  if (clamped <= job.progress) return;
  job.progress = Number(clamped.toFixed(3));
  job.updatedAt = Date.now();
}

export function completeJob(job, result) {
  job.status = "completed";
  job.progress = 1;
  job.finishedAt = Date.now();
  job.updatedAt = job.finishedAt;
  job.result = result;
  job.expiresAt = job.finishedAt + config.resultTtlMs;
  persist(job).catch((error) => log.warn("jobs.persist_failed", { id: job.id, error }));
  prune();
}

export function failJob(job, error) {
  job.status = "failed";
  job.finishedAt = Date.now();
  job.updatedAt = job.finishedAt;
  job.error = {
    code: error?.code ?? "RENDER_FAILED",
    message: (typeof error?.message === "string" ? error.message : JSON.stringify(error?.message ?? error ?? "Gagal")).slice(0, 600),
    detail: error?.detail ?? null,
  };
  job.expiresAt = job.finishedAt + Math.min(config.resultTtlMs, 60 * 60_000);
  persist(job).catch((e) => log.warn("jobs.persist_failed", { id: job.id, error: e }));
  prune();
}

export function cancelJob(job) {
  job.status = "failed";
  job.finishedAt = Date.now();
  job.updatedAt = job.finishedAt;
  job.error = { code: "CANCELLED", message: "Pekerjaan dibatalkan.", detail: null };
  job.expiresAt = job.finishedAt;
}

/** Keeps the map from growing without bound on a long-running server. */
function prune() {
  const finished = [...jobs.values()]
    .filter((j) => j.status === "completed" || j.status === "failed")
    .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
  while (finished.length > config.maxFinishedJobs) {
    const oldest = finished.shift();
    jobs.delete(oldest.id);
    removeJobDir(oldest.id).catch(() => {});
  }
}

export function jobDir(id) {
  return path.join(config.dataDir, "jobs", id);
}

export async function removeJobDir(id) {
  await fs.rm(jobDir(id), { recursive: true, force: true });
}

async function persist(job) {
  const dir = jobDir(job.id);
  await fs.mkdir(dir, { recursive: true });
  const { tokenHash, ...safe } = job;
  await fs.writeFile(path.join(dir, "job.json"), JSON.stringify(safe, null, 2));
}

/** Restores metadata for finished jobs whose file still exists. */
export async function restoreFromDisk() {
  const root = path.join(config.dataDir, "jobs");
  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let restored = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const raw = await fs.readFile(path.join(root, entry.name, "job.json"), "utf8");
      const job = JSON.parse(raw);
      job.tokenHash = "";
      if (job.expiresAt && job.expiresAt < Date.now()) {
        await removeJobDir(entry.name);
        continue;
      }
      if (job.status === "completed" || job.status === "failed") {
        jobs.set(job.id, job);
        restored += 1;
      } else {
        // A job that was running when the process died cannot be resumed.
        await removeJobDir(entry.name);
      }
    } catch {
      await removeJobDir(entry.name).catch(() => {});
    }
  }
  if (restored) log.info("jobs.restored", { count: restored });
  return restored;
}

export async function sweepExpired() {
  const now = Date.now();
  let removed = 0;
  for (const job of [...jobs.values()]) {
    if (job.expiresAt && job.expiresAt < now) {
      jobs.delete(job.id);
      await removeJobDir(job.id).catch(() => {});
      removed += 1;
    }
  }
  if (removed) log.info("jobs.swept", { removed });
  return removed;
}

/** Idempotency: the same key from the same client returns the same job. */
export function rememberIdempotency(key, clientKey, jobId) {
  if (!key) return;
  idempotency.set(`${clientKey}:${key}`, { jobId, at: Date.now() });
  if (idempotency.size > 2_000) {
    const cutoff = Date.now() - 30 * 60_000;
    for (const [k, v] of idempotency) if (v.at < cutoff) idempotency.delete(k);
  }
}

export function findIdempotent(key, clientKey) {
  if (!key) return null;
  const hit = idempotency.get(`${clientKey}:${key}`);
  if (!hit) return null;
  if (Date.now() - hit.at > 30 * 60_000) {
    idempotency.delete(`${clientKey}:${key}`);
    return null;
  }
  return jobs.get(hit.jobId) ?? null;
}

export function stats() {
  const all = [...jobs.values()];
  return {
    total: all.length,
    queued: all.filter((j) => j.status === "queued").length,
    running: all.filter((j) => !["queued", "completed", "failed"].includes(j.status)).length,
    completed: all.filter((j) => j.status === "completed").length,
    failed: all.filter((j) => j.status === "failed").length,
  };
}
