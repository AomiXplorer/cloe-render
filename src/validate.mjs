/**
 * Every input that reaches the browser automation passes through here first.
 * Nothing is guessed: a value that is not exactly what the worker can use is
 * rejected with a reason the frontend can show.
 */
import { config } from "./config.mjs";

export class InputError extends Error {
  constructor(message, field) {
    super(message);
    this.name = "InputError";
    this.field = field;
  }
}

const TEMPLATE_ID = /^[A-Za-z0-9_-]{1,32}$/;
const PHOTO_TYPES = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
]);

export function parseTemplateId(value) {
  const id = String(value ?? "").trim();
  if (!TEMPLATE_ID.test(id)) throw new InputError("Id template tidak valid.", "templateId");
  return id;
}

/**
 * Photos arrive as base64. The magic bytes are checked as well as the declared
 * type, because a declared type is only a claim from the caller.
 */
export function parsePhoto(entry, index) {
  if (!entry || typeof entry !== "object") throw new InputError(`Foto ${index + 1} tidak terbaca.`, "photos");
  const slot = Number(entry.slot);
  if (!Number.isInteger(slot) || slot < 0 || slot > 63) {
    throw new InputError(`Nomor slot foto ${index + 1} tidak valid.`, "photos");
  }
  const declared = String(entry.type ?? "").toLowerCase();
  const ext = PHOTO_TYPES.get(declared);
  if (!ext) throw new InputError(`Foto ${index + 1}: hanya JPG, PNG atau WebP.`, "photos");

  const data = typeof entry.data === "string" ? entry.data : "";
  if (!data) throw new InputError(`Foto ${index + 1} kosong.`, "photos");
  // base64 of maxPhotoBytes plus a little slack for padding.
  if (data.length > Math.ceil((config.maxPhotoBytes * 4) / 3) + 16) {
    throw new InputError(`Foto ${index + 1} lebih dari ${Math.round(config.maxPhotoBytes / 1024 / 1024)} MB.`, "photos");
  }

  let buffer;
  try {
    buffer = Buffer.from(data, "base64");
  } catch {
    throw new InputError(`Foto ${index + 1} bukan base64 yang valid.`, "photos");
  }
  if (buffer.length === 0) throw new InputError(`Foto ${index + 1} kosong.`, "photos");
  if (buffer.length > config.maxPhotoBytes) {
    throw new InputError(`Foto ${index + 1} lebih dari ${Math.round(config.maxPhotoBytes / 1024 / 1024)} MB.`, "photos");
  }

  const magic =
    buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
      ? "image/jpeg"
      : buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        ? "image/png"
        : buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP"
          ? "image/webp"
          : null;
  if (!magic) throw new InputError(`Foto ${index + 1} bukan gambar JPG/PNG/WebP yang asli.`, "photos");
  if (magic !== declared) throw new InputError(`Foto ${index + 1}: isi file tidak cocok dengan tipe yang dikirim.`, "photos");

  const name = String(entry.name ?? `foto-${slot + 1}.${ext}`).replace(/[^\w.\- ]+/g, "_").slice(0, 80) || `foto-${slot + 1}.${ext}`;
  return { slot, name, mime: magic, ext, buffer };
}

export function parseJobBody(body) {
  if (!body || typeof body !== "object") throw new InputError("Body harus JSON.", "body");
  const templateId = parseTemplateId(body.templateId);

  const expectedSlots = Number(body.slots);
  if (!Number.isInteger(expectedSlots) || expectedSlots < 1 || expectedSlots > 64) {
    throw new InputError("Jumlah slot template tidak valid.", "slots");
  }
  if (!Array.isArray(body.photos) || body.photos.length === 0) {
    throw new InputError("Belum ada foto yang dikirim.", "photos");
  }
  if (body.photos.length > config.maxPhotos) {
    throw new InputError(`Maksimal ${config.maxPhotos} foto per pekerjaan.`, "photos");
  }

  const photos = body.photos.map(parsePhoto);
  const total = photos.reduce((sum, p) => sum + p.buffer.length, 0);
  if (total > config.maxTotalBytes) {
    throw new InputError(`Total foto lebih dari ${Math.round(config.maxTotalBytes / 1024 / 1024)} MB.`, "photos");
  }

  // One photo per slot, ordered by the template's own slot order.
  const bySlot = new Map();
  for (const photo of photos) {
    if (bySlot.has(photo.slot)) throw new InputError(`Slot ${photo.slot + 1} diisi dua kali.`, "photos");
    bySlot.set(photo.slot, photo);
  }
  for (const slot of bySlot.keys()) {
    if (slot >= expectedSlots) throw new InputError(`Slot ${slot + 1} di luar jumlah slot template (${expectedSlots}).`, "photos");
  }
  if (bySlot.size !== expectedSlots) {
    throw new InputError(`Template ini butuh ${expectedSlots} foto, yang terisi ${bySlot.size}.`, "photos");
  }

  const ordered = [...bySlot.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p);

  const resolution = body.resolution === "720p" || body.resolution === "1080p" ? body.resolution : null;
  const fps = body.fps === 30 || body.fps === 60 ? body.fps : null;

  return { templateId, slots: expectedSlots, photos: ordered, resolution, fps, title: String(body.title ?? "").slice(0, 120) };
}
