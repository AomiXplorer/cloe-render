/**
 * One place for every tunable. Nothing here is secret by itself: the secrets
 * (RENDER_API_KEY) are read from the environment and never logged or echoed.
 */
import fs from "node:fs";
import path from "node:path";

/**
 * Reads `.env` next to the project when the host has no panel field for a
 * secret (Pterodactyl's Node egg does not). Real environment variables always
 * win, and the file is never committed.
 */
function loadDotEnv() {
  try {
    const file = path.resolve(".env");
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (!match) continue;
      const [, key, rawValue] = match;
      if (process.env[key] !== undefined) continue;
      process.env[key] = rawValue.replace(/^["']|["']$/g, "");
    }
  } catch {
    /* a broken .env must not stop the service from starting */
  }
}

loadDotEnv();

const int = (value, fallback) => {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const bool = (value, fallback = false) => {
  if (value === undefined || value === "") return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
};

const port = int(process.env.PORT ?? process.env.SERVER_PORT, 25567);

export const config = {
  port,
  host: process.env.HOST ?? "0.0.0.0",

  /** Shared secret the Vercel frontend sends. Empty means "refuse every write". */
  apiKey: process.env.RENDER_API_KEY ?? "",

  /** The site whose editor and engine we drive. Never re-implemented here. */
  templateBase: (process.env.TEMPLATE_BASE ?? "https://templateviral.web.id").replace(/\/+$/, ""),

  /** Where job state and exported files live. */
  dataDir: path.resolve(process.env.DATA_DIR ?? "./data"),

  /** Browsers at once. Software GL is CPU heavy: one job is the safe default. */
  concurrency: int(process.env.CONCURRENCY, 1),

  /** Hard ceiling for one job, from browser launch to file on disk. */
  jobTimeoutMs: int(process.env.JOB_TIMEOUT_MS, 20 * 60_000),
  /** A single Playwright action (click, file chooser, navigation). */
  actionTimeoutMs: int(process.env.ACTION_TIMEOUT_MS, 45_000),
  /** How long the finished file may be downloaded before it is deleted. */
  resultTtlMs: int(process.env.RESULT_TTL_MS, 6 * 60 * 60_000),
  /** Finished jobs kept in memory for status lookups. */
  maxFinishedJobs: int(process.env.MAX_FINISHED_JOBS, 200),

  /** Upload limits: validated before anything is written to disk. */
  maxPhotoBytes: int(process.env.MAX_PHOTO_BYTES, 12 * 1024 * 1024),
  maxPhotos: int(process.env.MAX_PHOTOS, 32),
  maxTotalBytes: int(process.env.MAX_TOTAL_BYTES, 64 * 1024 * 1024),

  /** Rate limits (token bucket, per client IP). */
  rlJobCapacity: int(process.env.RL_JOB_CAPACITY, 6),
  rlJobRefillPerSec: Number(process.env.RL_JOB_REFILL_PER_SEC ?? 0.05),
  rlReadCapacity: int(process.env.RL_READ_CAPACITY, 120),
  rlReadRefillPerSec: Number(process.env.RL_READ_REFILL_PER_SEC ?? 4),

  /** Chromium. `gl=auto` tries the backends in order and keeps the first that renders. */
  chromePath: process.env.CHROME_PATH ?? "",
  gl: (process.env.GL_BACKEND ?? "auto").toLowerCase(), // auto | angle-gl | swiftshader
  headless: bool(process.env.HEADLESS, true),
  /** Software GL needs these; harmless when a real GPU exists. */
  softwareGl: bool(process.env.SOFTWARE_GL, true),

  /** Optional: a resolution the export sheet should pick ("1080p" | "720p"). */
  exportResolution: process.env.EXPORT_RESOLUTION ?? "",
  exportFps: process.env.EXPORT_FPS ?? "",

  logLevel: (process.env.LOG_LEVEL ?? "info").toLowerCase(),
  /** Trust the first hop of X-Forwarded-For (behind a tunnel / reverse proxy). */
  trustProxy: bool(process.env.TRUST_PROXY, true),
};

export const isConfigured = () => config.apiKey.length >= 16;
