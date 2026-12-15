/**
 * Structured, line-oriented logs. One JSON object per line so the Pterodactyl
 * console (and any log shipper) can read them without a parser.
 */
import { config } from "./config.mjs";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const floor = LEVELS[config.logLevel] ?? LEVELS.info;

function emit(level, event, fields = {}) {
  if (LEVELS[level] < floor) return;
  const line = { t: new Date().toISOString(), level, event, ...fields };
  const text = JSON.stringify(line);
  if (level === "error" || level === "warn") process.stderr.write(text + "\n");
  else process.stdout.write(text + "\n");
}

/** Long strings and unknown objects are trimmed so a log line stays readable. */
function clean(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (typeof v === "string") out[k] = v.length > 400 ? v.slice(0, 400) + "…" : v;
    else if (v instanceof Error) out[k] = { name: v.name, message: v.message };
    else out[k] = v;
  }
  return out;
}

export const log = {
  debug: (event, fields) => emit("debug", event, clean(fields)),
  info: (event, fields) => emit("info", event, clean(fields)),
  warn: (event, fields) => emit("warn", event, clean(fields)),
  error: (event, fields) => emit("error", event, clean(fields)),
  child: (base) => ({
    debug: (e, f) => emit("debug", e, clean({ ...base, ...f })),
    info: (e, f) => emit("info", e, clean({ ...base, ...f })),
    warn: (e, f) => emit("warn", e, clean({ ...base, ...f })),
    error: (e, f) => emit("error", e, clean({ ...base, ...f })),
  }),
};
