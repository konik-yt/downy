// Free disk space: which drives a download still writes to, how many bytes go to each, and the
// error a full drive gives.
//
// The count is a lower bound. A size nobody knows, or that a site only estimated, counts as 0, so
// a download that would have fit is never refused. One that turns out too big stops with ENOSPC
// and shows the same message then.
const fs = require("fs");
const path = require("path");
const { promisify } = require("util");
const { estimate } = require("./clip");
const { streamDone } = require("./segmented");

// Joining copies the streams into one file. MP4 describes the same frames in a little less room
// than the pieces a site sends, so the result can come out slightly smaller than their sum.
const JOINED = 0.98;
// Not fs.promises.realpath, which turns the letter of a mapped network drive into its share.
const realpath = promisify(fs.realpath);
const UNITS = ["B", "KB", "MB", "GB", "TB"];
const FULL_RE = /no space left on device|\[Errno 28\]|\[WinError 112\]/i;

// What ffmpeg and yt-dlp print when the drive is full.
const saysFull = (text) => FULL_RE.test(text);
// The error of a tool that failed. output is all it printed, since the last line often leaves out the cause.
const toolError = (message, output) => Object.assign(new Error(message), saysFull(output) ? { code: "ENOSPC" } : {});
const isFull = (err) => err?.code === "ENOSPC" || err?.cause?.code === "ENOSPC";

const unitOf = (n) => {
  let i = 0;
  while (n >= 1024 && i < UNITS.length - 1) {
    n /= 1024;
    i++;
  }
  return i;
};
const format = (n, i) => `${(n / 1024 ** i).toFixed(i < 2 ? 0 : 1)} ${UNITS[i]}`;

// Both numbers as text. When they round to the same text, smaller units show the difference.
function sizes(need, free) {
  let a = unitOf(need);
  while (a > 0 && format(need, a) === format(free, a)) a--;
  return [format(need, a), format(free, Math.min(a, unitOf(free)))];
}

// "drive D", or the share or folder when there is no drive letter.
function driveName(dir) {
  const root = path.parse(path.resolve(dir)).root;
  const letter = /^(?:\\\\\?\\)?([a-z]):/i.exec(root);
  if (letter) return `drive ${letter[1].toUpperCase()}`;
  return root.length > 1 ? root.replace(/[\\/]+$/, "") : `the drive of ${dir}`;
}

// The free bytes on the drive of a folder, or null when the drive doesn't say.
async function freeBytes(dir) {
  try {
    const s = await fs.promises.statfs(dir);
    const free = s.bavail * s.bsize;
    return s.blocks > 0 && Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

// The folder a link leads to, so the message names the drive that is full. A drive mounted in a
// folder has no letter, only an id nobody knows, and keeps the path it was reached by.
async function follow(dir) {
  const real = await realpath(dir).catch(() => dir);
  return /^\\\\\?\\Volume/i.test(real) ? dir : real;
}

// The folder itself, or the closest one above it that exists, with the id of its drive.
async function volumeOf(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    try {
      const { dev } = await fs.promises.stat(at);
      return { dir: await follow(at), dev };
    } catch {
      if (path.dirname(at) === at) return null;
    }
  }
}

// The bytes a stream still adds to its drive. Downy gives a part file its full size before the
// first byte arrives, and NTFS takes that space at once, so what counts is the space the file
// holds on disk and not how far the download got.
async function streamNeed(st, size) {
  if (!st.path) return size;
  try {
    const stat = await fs.promises.stat(st.path);
    return streamDone(st) ? 0 : Math.max(0, size - stat.blocks * 512);
  } catch {
    return size;
  }
}

// The bytes of the finished file. A file on the same drive is renamed and takes no extra room.
function resultSize(j, sizeOf, sameDrive, estimates) {
  if (j.zip) return j.zip.entries.reduce((n, e) => n + (e.size || 0), 0);
  if (j.kind === "file") return sameDrive ? 0 : sizeOf(j.streams[0]);
  // MP3, and M4A made from other audio, are encoded again, so nobody knows their size yet.
  if (j.kind === "mp3" || (j.kind === "audio" && j.streams[0]?.ext !== "m4a")) return 0;
  // ffmpeg cuts a clip out of streams that hold more than the clip, so its size is only a guess.
  if (j.clip && !estimates) return 0;
  const kept = (st) => (j.clip && !st.part ? estimate(sizeOf(st), j.clip, j.duration) : sizeOf(st));
  return Math.floor(j.streams.reduce((n, st) => n + kept(st), 0) * JOINED);
}

// What a download still writes, per drive: [{ dir, bytes, unfinished }]. `unfinished` marks a drive
// that only gets the part files. partsDir and targetDir are where part files and the result go.
// With estimates, sizes that are only estimated count too.
async function spaceNeeds(j, { partsDir, targetDir, estimates = false }) {
  const volumes = new Map();
  const add = async (dir, bytes, unfinished) => {
    const v = await volumeOf(dir);
    if (!v) return;
    const known = volumes.get(v.dev);
    if (!known) volumes.set(v.dev, { dir: v.dir, bytes, unfinished });
    else {
      known.bytes += bytes;
      known.unfinished &&= unfinished;
    }
  };
  const sizeOf = (st) => (st && (estimates || !st.approx) && st.size) || 0;
  const target = await volumeOf(targetDir);

  if (j.mode === "ytdlp") {
    // yt-dlp's sizes are estimates, and it keeps its own part files.
    const total = estimates ? j.expected || 0 : 0;
    // It joins separate video and audio next to the parts, then moves the result.
    const joined = /\+/.test(j.selector || "") ? Math.floor(total * JOINED) : 0;
    await add(partsDir, Math.max(0, total - (j.downloaded || 0)) + joined, true);
    const sameDrive = target && volumes.has(target.dev);
    await add(targetDir, sameDrive ? 0 : total, false);
    return [...volumes.values()];
  }
  if (!j.streams.length) await add(partsDir, 0, true); // a playlist video whose formats are not read yet
  for (const st of j.streams) await add(st.path ? path.dirname(st.path) : partsDir, await streamNeed(st, sizeOf(st)), true);
  await add(targetDir, resultSize(j, sizeOf, !!target && volumes.has(target.dev), estimates), false);
  return [...volumes.values()];
}

// The first drive with too little room, as { dir, bytes, unfinished, free }, or null.
async function findShort(needs, free = freeBytes) {
  for (const n of needs) {
    if (!n.bytes) continue;
    const left = await free(n.dir);
    if (left !== null && n.bytes > left) return { ...n, free: left };
  }
  return null;
}

function shortMessage({ dir, bytes, unfinished, free }) {
  const [need, left] = sizes(bytes, free);
  const why = unfinished ? " Downy keeps unfinished files there." : ""; // it isn't the drive of the download folder
  return `Not enough space on ${driveName(dir)}. This file needs ${need} and ${left} is free.${why}`;
}

// For a drive that filled up although the numbers don't show it, because room came back since or can't be read.
function fullMessage(needs) {
  const names = [...new Set(needs.map((n) => driveName(n.dir)))];
  return `Not enough space on ${names.join(" or ") || "the drive"}. Free some space, then try again.`;
}

module.exports = { spaceNeeds, findShort, shortMessage, fullMessage, freeBytes, isFull, toolError, sizes, driveName };
