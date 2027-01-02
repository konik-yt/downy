// Cover art, artist and chapter markers for saved audio and video files.
// Pure helpers plus a safe thumbnail fetcher/converter so manager.js can tag both
// segmented downloads and files yt-dlp saves with the same rules.
const fs = require("fs");
const path = require("path");
const { AbortError } = require("./segmented");

const MAX_COVER_BYTES = 20 * 1024 * 1024;
const COVER_TIMEOUT_MS = 15000;
const COVER_EXTS = new Set([".mp3", ".m4a"]);
const CHAPTER_EXTS = new Set([".mp4", ".m4v", ".mov", ".mkv", ".webm"]);
const HTTP_URL = /^https?:\/\//i;

const text = (v) => (typeof v === "string" ? v.trim() : "");
const isHttp = (u) => HTTP_URL.test(u);
const normExt = (ext) => {
  const e = String(ext || "").toLowerCase();
  return e ? (e.startsWith(".") ? e : `.${e}`) : "";
};

const canEmbedCover = (ext) => COVER_EXTS.has(normExt(ext));
const canEmbedChapters = (ext) => CHAPTER_EXTS.has(normExt(ext));

// Uses yt-dlp's artist data when present, otherwise the channel or uploader name.
function artistOf(info) {
  if (!info || typeof info !== "object") return "";
  const artist = text(info.artist);
  if (artist) return artist;
  if (Array.isArray(info.artists)) {
    const list = info.artists.map(text).filter(Boolean);
    if (list.length) return list.join(", ");
  }
  return text(info.channel) || text(info.uploader);
}

// Best http(s) thumbnail URL from yt-dlp info.
function thumbnailUrl(info) {
  if (!info || typeof info !== "object") return "";
  const direct = text(info.thumbnail);
  if (isHttp(direct)) return direct;
  const list = Array.isArray(info.thumbnails) ? info.thumbnails : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const u = text(list[i]?.url);
    if (isHttp(u)) return u;
  }
  return "";
}

function toTime(v) {
  if (v == null || v === "" || typeof v === "boolean") return NaN;
  return Number(v);
}

// Normalizes yt-dlp chapters to sorted [{ start, end, title }] in seconds.
function chaptersOf(info) {
  const raw = Array.isArray(info?.chapters) ? info.chapters : [];
  if (!raw.length) return [];
  const duration = Number.isFinite(info?.duration) && info.duration > 0 ? info.duration : 0;
  const parsed = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const start = toTime(c.start_time);
    if (!Number.isFinite(start) || start < 0) continue;
    const hasEnd = c.end_time != null && c.end_time !== "";
    const endRaw = hasEnd ? toTime(c.end_time) : NaN;
    if (hasEnd && (!Number.isFinite(endRaw) || endRaw <= start)) continue;
    parsed.push({ start, end: endRaw, title: text(c.title) });
  }
  parsed.sort((a, b) => a.start - b.start);
  const out = [];
  for (let i = 0; i < parsed.length; i++) {
    const cur = parsed[i];
    let end = cur.end;
    if (!Number.isFinite(end) || end <= cur.start) {
      end = i + 1 < parsed.length ? parsed[i + 1].start : duration;
    }
    if (Number.isFinite(end) && end > cur.start) {
      out.push({ start: cur.start, end, title: cur.title });
    }
  }
  return out;
}

// Shifts chapter times to a trimmed clip { start, end } and drops chapters outside it.
function shiftChapters(chapters, clip) {
  const list = Array.isArray(chapters) ? chapters : [];
  if (!list.length) return [];
  if (!clip || !Number.isFinite(clip.start) || !Number.isFinite(clip.end) || clip.end <= clip.start) {
    return list.filter((c) => c && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start);
  }
  const out = [];
  for (const c of list) {
    if (!c || !Number.isFinite(c.start) || !Number.isFinite(c.end) || c.end <= c.start) continue;
    const start = Math.max(c.start, clip.start);
    const end = Math.min(c.end, clip.end);
    const startMs = Math.round((start - clip.start) * 1000);
    const endMs = Math.round((end - clip.start) * 1000);
    if (endMs <= startMs) continue;
    out.push({ start: start - clip.start, end: end - clip.start, title: text(c.title) });
  }
  return out;
}

// Escapes special characters required by ffmpeg's FFMETADATA1 format.
function escapeMeta(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/([\\=;#\n])/g, "\\$1");
}

// Serializes chapters as an FFMETADATA1 document using millisecond timestamps.
function ffmetadata(chapters) {
  const lines = [";FFMETADATA1"];
  for (const c of Array.isArray(chapters) ? chapters : []) {
    const start = Math.round(Number(c?.start) * 1000);
    const end = Math.round(Number(c?.end) * 1000);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < 0) continue;
    lines.push("[CHAPTER]", "TIMEBASE=1/1000", `START=${start}`, `END=${end}`, `title=${escapeMeta(c.title)}`);
  }
  return lines.length > 1 ? lines.join("\n") + "\n" : "";
}

// Detects image format from magic bytes rather than URL extension.
function imageFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return "";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return "png";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (buf.length >= 6 && (buf.toString("ascii", 0, 6) === "GIF87a" || buf.toString("ascii", 0, 6) === "GIF89a")) return "gif";
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "bmp";
  if (buf.length >= 12 && buf.toString("ascii", 4, 8) === "ftyp" && /^(avif|avis|mif1)$/.test(buf.toString("ascii", 8, 12))) return "avif";
  return "";
}

function removeQuietly(file) {
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {}
}

// ffmpeg arguments for attaching cover art to an MP3 or M4A output stream.
function coverArgs(ext) {
  const e = normExt(ext);
  if (!canEmbedCover(e)) return [];
  const base = ["-c:v", "copy", `-disposition:v:0`, "attached_pic"];
  if (e === ".mp3") {
    return [
      ...base,
      "-id3v2_version", "3",
      `-metadata:s:v:0`, "title=Album cover",
      `-metadata:s:v:0`, "comment=Cover (front)",
    ];
  }
  return base;
}

// ffmpeg arguments for writing title, comment and optional artist metadata.
function mediaMetaArgs({ title, url, artist, includeArtist }) {
  const args = ["-metadata", `title=${title}`, "-metadata", `comment=${url}`];
  if (includeArtist && artist) args.push("-metadata", `artist=${artist}`);
  return args;
}

// ffmpeg arguments for tagging an already-saved audio file (yt-dlp path).
function tagAudioArgs(src, out, { cover = "", artist = "", ext = "" } = {}) {
  const e = normExt(ext || path.extname(out));
  const useCover = !!(cover && canEmbedCover(e));
  const args = ["-i", src];
  if (useCover) args.push("-i", cover, "-map", "0:a:0", "-map", "1:v:0");
  else args.push("-map", "0");
  args.push("-map_metadata", "0", "-c", "copy");
  if (useCover) args.push(...coverArgs(e));
  else if (e === ".mp3") args.push("-id3v2_version", "3");
  if (artist) args.push("-metadata", `artist=${artist}`);
  args.push(out);
  return args;
}

// ffmpeg arguments for adding chapters to an already-saved video file (yt-dlp path).
function tagVideoArgs(src, out, { chaptersFile, ext = "" } = {}) {
  const e = normExt(ext || path.extname(out));
  const args = ["-i", src, "-i", chaptersFile, "-map", "0", "-map_metadata", "0", "-map_chapters", "1", "-c", "copy"];
  if (e === ".mp4" || e === ".m4v" || e === ".mov") args.push("-movflags", "+faststart");
  args.push(out);
  return args;
}

async function readCapped(res, limit) {
  if (!res.body) return null;
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > limit) {
      res.body.cancel?.().catch(() => {});
      return null;
    }
    chunks.push(chunk);
  }
  return total ? Buffer.concat(chunks, total) : null;
}

// Downloads a thumbnail and converts it to JPEG when the image is not already JPEG or PNG.
// Never throws for thumbnail errors; only propagates AbortError when `signal` aborts.
async function fetchCover(url, partsDir, id, { signal, runFfmpeg } = {}) {
  if (!isHttp(text(url))) return "";
  const timeout = AbortSignal.timeout(COVER_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let buf;
  try {
    const res = await fetch(url, { signal: combined });
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      return "";
    }
    const len = Number(res.headers.get("content-length") || 0);
    if (len > MAX_COVER_BYTES) {
      res.body?.cancel().catch(() => {});
      return "";
    }
    buf = await readCapped(res, MAX_COVER_BYTES);
  } catch (e) {
    if (signal?.aborted) throw new AbortError();
    return "";
  }
  if (!buf || !buf.length) return "";
  const fmt = imageFormat(buf);
  if (!fmt) return "";
  if (fmt === "jpg" || fmt === "png") {
    const file = path.join(partsDir, `${id}.cover.${fmt}`);
    try {
      await fs.promises.writeFile(file, buf);
      return file;
    } catch {
      removeQuietly(file);
      return "";
    }
  }
  if (typeof runFfmpeg !== "function") return "";
  const raw = path.join(partsDir, `${id}.cover.${fmt}`);
  const jpg = path.join(partsDir, `${id}.cover.jpg`);
  try {
    await fs.promises.writeFile(raw, buf);
    await runFfmpeg(["-protocol_whitelist", "file", "-i", raw, "-frames:v", "1", "-q:v", "2", jpg]);
    const st = await fs.promises.stat(jpg);
    if (st.size > 0) return jpg;
    removeQuietly(jpg);
    return "";
  } catch (e) {
    removeQuietly(jpg);
    if (signal?.aborted || e instanceof AbortError) throw new AbortError();
    return "";
  } finally {
    removeQuietly(raw);
  }
}

module.exports = {
  canEmbedCover,
  canEmbedChapters,
  artistOf,
  thumbnailUrl,
  chaptersOf,
  shiftChapters,
  escapeMeta,
  ffmetadata,
  imageFormat,
  coverArgs,
  mediaMetaArgs,
  tagAudioArgs,
  tagVideoArgs,
  fetchCover,
};
