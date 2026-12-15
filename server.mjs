/**
 * Cloe render worker.
 *
 * The frontend (Vercel) never renders video and never holds the site's engine.
 * It posts a job here; this process opens TemplateViral's own editor in
 * Chromium, fills the template's slots with the user's photos, presses the
 * site's Export button, and keeps the MP4 TemplateViral produced.
 */
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { config, isConfigured } from "./src/config.mjs";
import { log } from "./src/logger.mjs";
import { createBucketStore, safeEqual } from "./src/limits.mjs";
import { InputError, parseJobBody } from "./src/validate.mjs";
import {
  authorize,
  findIdempotent,
  getJob,
  jobDir,
  newJob,
  publicJob,
  rememberIdempotency,
  removeJobDir,
  restoreFromDisk,
  setStatus,
  stats,
  sweepExpired,
} from "./src/jobs.mjs";
import { cancel, enqueue, queueDepth } from "./src/queue.mjs";
import { renderWithTemplateViral } from "./src/render.mjs";
import { diagnose } from "./src/diagnostics.mjs";
import { activeBackend, resolveChrome } from "./src/browser.mjs";
import { spawn } from "node:child_process";

const jobLimiter = createBucketStore({ capacity: config.rlJobCapacity, refillPerSecond: config.rlJobRefillPerSec });
const readLimiter = createBucketStore({ capacity: config.rlReadCapacity, refillPerSecond: config.rlReadRefillPerSec });

function clientIp(req) {
  if (config.trustProxy) {
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress ?? "unknown";
}

function json(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(payload);
}

function authorized(req) {
  const header = String(req.headers.authorization ?? "");
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  const key = bearer || String(req.headers["x-api-key"] ?? "");
  return isConfigured() && safeEqual(key, config.apiKey);
}

async function readJsonBody(req, limit = config.maxTotalBytes + 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error("Body terlalu besar.");
      error.code = "PAYLOAD_TOO_LARGE";
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Body harus JSON yang valid.");
    error.code = "BAD_JSON";
    throw error;
  }
}

function routeOf(url) {
  return url.pathname.replace(/\/+$/, "") || "/";
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const route = routeOf(url);
  const ip = clientIp(req);
  const started = Date.now();

  res.on("finish", () => {
    log.debug("http", { method: req.method, route, status: res.statusCode, ms: Date.now() - started, ip });
  });

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "authorization, content-type, idempotency-key, x-job-token",
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        "access-control-max-age": "600",
      });
      res.end();
      return;
    }

    if (route === "/" || route === "/api/health") {
      const chrome = resolveChrome();
      const health = {
        ok: true,
        service: "cloe-render",
        engine: "templateviral",
        templateBase: config.templateBase,
        configured: isConfigured(),
        concurrency: config.concurrency,
        queue: queueDepth(),
        jobs: stats(),
        glBackend: activeBackend(),
        chrome: { path: chrome.path, exists: chrome.exists },
        uptimeSec: Math.round(process.uptime()),
        now: new Date().toISOString(),
      };
      json(res, isConfigured() ? 200 : 503, health);
      return;
    }

    if (route === "/api/diagnostics") {
      if (!authorized(req)) return json(res, 401, { error: "Butuh API key." });
      const deep = url.searchParams.get("deep") === "1";
      const templateId = url.searchParams.get("templateId") ?? "68";
      const report = await diagnose({ deep, templateId });
      return json(res, 200, report);
    }

    if (route === "/api/jobs" && req.method === "POST") {
      const limit = jobLimiter.take(ip);
      if (!limit.allowed) {
        return json(res, 429, { error: "Terlalu banyak permintaan pekerjaan. Coba lagi nanti." }, { "retry-after": String(limit.retryAfterSeconds) });
      }
      if (!authorized(req)) return json(res, 401, { error: "Butuh API key." });

      const body = await readJsonBody(req);
      const parsed = parseJobBody(body);

      const idempotencyKey = String(req.headers["idempotency-key"] ?? "").slice(0, 120);
      const existing = findIdempotent(idempotencyKey, ip);
      if (existing) {
        return json(res, 200, { job: publicJob(existing), reused: true });
      }

      const { job, token } = newJob({
        templateId: parsed.templateId,
        slots: parsed.slots,
        title: parsed.title,
        resolution: parsed.resolution,
        fps: parsed.fps,
        photoCount: parsed.photos.length,
      });

      enqueue(job, (hooks) => renderWithTemplateViral({ ...parsed, id: job.id }, hooks));
      rememberIdempotency(idempotencyKey, ip, job.id);
      log.info("job.created", { jobId: job.id, templateId: job.templateId, slots: job.slots, photos: job.photoCount, ip });
      return json(res, 201, { job: publicJob(job), token });
    }

    const jobMatch = route.match(/^\/api\/jobs\/([A-Za-z0-9_-]{6,64})(\/result)?$/);
    if (jobMatch) {
      const id = jobMatch[1];
      const wantsResult = Boolean(jobMatch[2]);
      const readLimit = readLimiter.take(ip);
      if (!readLimit.allowed) {
        return json(res, 429, { error: "Terlalu banyak permintaan." }, { "retry-after": String(readLimit.retryAfterSeconds) });
      }
      const job = getJob(id);
      if (!job) return json(res, 404, { error: "Pekerjaan tidak ditemukan atau sudah kedaluwarsa." });
      if (!authorize(job, String(req.headers["x-job-token"] ?? url.searchParams.get("token") ?? ""))) {
        return json(res, 403, { error: "Token pekerjaan tidak cocok." });
      }

      if (req.method === "GET" && !wantsResult) {
        return json(res, 200, { job: publicJob(job) });
      }

      if (req.method === "GET" && wantsResult) {
        if (job.status !== "completed" || !job.result) {
          return json(res, 409, { error: "Hasil belum tersedia.", status: job.status });
        }
        const file = path.join(jobDir(job.id), "result.mp4");
        let stat;
        try {
          stat = await fsp.stat(file);
        } catch {
          return json(res, 410, { error: "File hasil sudah dihapus." });
        }
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": stat.size,
          "content-disposition": `attachment; filename="${job.result.filename.replace(/[^\w.\-]+/g, "_")}"`,
          "cache-control": "private, max-age=0, no-store",
          "x-content-type-options": "nosniff",
        });
        await pipeline(fs.createReadStream(file), res);
        return;
      }

      if (req.method === "DELETE") {
        if (job.status === "completed" || job.status === "failed") {
          await removeJobDir(job.id).catch(() => {});
          return json(res, 200, { cancelled: false, status: job.status });
        }
        const stopped = cancel(job);
        return json(res, 200, { cancelled: stopped, status: job.status });
      }

      return json(res, 405, { error: "Metode tidak didukung." });
    }

    if (route === "/api/stats") {
      if (!authorized(req)) return json(res, 401, { error: "Butuh API key." });
      return json(res, 200, { queue: queueDepth(), jobs: stats(), glBackend: activeBackend(), uptimeSec: Math.round(process.uptime()) });
    }

    return json(res, 404, { error: "Tidak ada rute seperti itu." });
  } catch (error) {
    if (error instanceof InputError) return json(res, 400, { error: error.message, field: error.field });
    if (error?.code === "PAYLOAD_TOO_LARGE") return json(res, 413, { error: error.message });
    if (error?.code === "BAD_JSON") return json(res, 400, { error: error.message });
    log.error("http.unhandled", { route, message: String(error?.message ?? error) });
    if (!res.headersSent) return json(res, 500, { error: "Kesalahan internal pada worker render." });
    res.destroy();
  }
});

server.headersTimeout = 65_000;
server.requestTimeout = 120_000;
server.keepAliveTimeout = 30_000;

async function main() {
  await fsp.mkdir(config.dataDir, { recursive: true });
  await restoreFromDisk();

  if (!isConfigured()) {
    log.warn("config.missing_api_key", { hint: "Set RENDER_API_KEY (min 16 karakter) lalu restart." });
  }

  server.listen(config.port, config.host, () => {
    log.info("server.listening", { port: config.port, host: config.host, concurrency: config.concurrency, templateBase: config.templateBase });
  });

  // Expired results and stray directories are cleaned on a timer, not on request.
  const sweeper = setInterval(() => {
    sweepExpired().catch((error) => log.warn("sweep.failed", { error }));
  }, 10 * 60_000);
  sweeper.unref?.();

  void ensureChromium();

  // Touch the jobs root once so a permission problem is reported at boot.
  try {
    await fsp.mkdir(path.join(config.dataDir, "jobs"), { recursive: true });
  } catch (error) {
    log.error("data_dir.unwritable", { message: String(error?.message ?? error) });
  }
}

/**
 * Chromium is installed at boot, not at install time: a panel restart during a
 * 150 MB download must not leave the service dead. Progress lands in
 * data/browser.log so the panel console (or the file manager) can show it.
 */
async function ensureChromium() {
  const chrome = resolveChrome();
  if (chrome.exists) {
    log.info("browser.present", { path: chrome.path, source: chrome.source });
    return;
  }
  log.warn("browser.missing", { hint: "Mengunduh Chromium untuk Playwright di latar belakang." });
  const out = fs.createWriteStream(path.join(config.dataDir, "browser.log"), { flags: "a" });
  const child = spawn("npx", ["playwright", "install", "chromium"], { env: process.env });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  child.on("exit", (code) => {
    const after = resolveChrome();
    log.info("browser.install_finished", { code, exists: after.exists, path: after.path });
  });
  child.on("error", (error) => log.error("browser.install_failed", { message: String(error?.message ?? error) }));
}

const shutdown = async (signal) => {
  log.info("server.shutdown", { signal });
  server.close(() => log.info("server.closed"));
  setTimeout(() => process.exit(0), 3_000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (reason) => log.error("process.unhandled_rejection", { message: String(reason).slice(0, 300) }));
process.on("uncaughtException", (error) => log.error("process.uncaught", { message: String(error?.message ?? error).slice(0, 300) }));

main().catch((error) => {
  log.error("server.boot_failed", { message: String(error?.message ?? error) });
  process.exit(1);
});

export { server };
