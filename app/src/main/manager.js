// Download queue: runs a few downloads at once, saves their state so they can
// be paused and resumed (also across restarts), and sorts finished files into
// one folder per format (MP3, M4A, 720p, 1080p and so on).
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");
const { EventEmitter } = require("events");
const tools = require("./tools");
const { buildOptions, isYoutubeUrl, singleVideoId, quality, pickOption, TTL: INFO_TTL, CHILD_ENV } = require("./formats");
const { downloadStream, streamDone, streamBytes, probe, AbortError } = require("./segmented");
const { Limiter, tightest } = require("./limiter");
const { LIMITS } = require("./settings");
const { detectRoutes } = require("./routes");
const { parseClip, label: clipLabel, estimate: clipEstimate, planStream, split: splitStream } = require("./clip");
const zip = require("./zip");
const subtitles = require("./subtitles");
const metadata = require("./metadata");
const space = require("./space");
const { eachLimited } = require("./grab");
const { ruleDir } = require("./rules");
const network = require("./network");

const ACTIVE = new Set(["downloading", "merging", "converting"]);
const FINISHED = new Set(["done", "error", "cancelled"]);
// Files that can join a batch: waiting, paused and failed ones.
const BATCHABLE = new Set(["queued", "paused", "error"]);
const EMPTY_SEGMENTS = Object.freeze([]);
const NET_POLL_MS = 3000;
const NET_POLL_MAX_MS = 10000;
// The queue runs by order: lowest first. Files from older versions use their created time.
const byOrder = (a, b) => a.order - b.order || a.created - b.created;
const PROGRESS_RE = /^DOWNY\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|(.*)$/;

// Writes the Mark of the Web that browsers put on downloads, so Windows treats the
// file as coming from the internet: SmartScreen checks programs, and Office opens
// documents in Protected View. Drives without NTFS streams (FAT32, exFAT) can't hold it.
function markFromInternet(file, url, referrer) {
  if (process.platform !== "win32" || !file) return;
  const clean = (u) => {
    try {
      const x = new URL(u);
      if (!/^https?:$/.test(x.protocol)) return "";
      x.username = "";
      x.password = "";
      return x.href; // the URL parser already dropped any line breaks
    } catch {
      return "";
    }
  };
  const lines = ["[ZoneTransfer]", "ZoneId=3"];
  if (clean(referrer)) lines.push(`ReferrerUrl=${clean(referrer)}`);
  if (clean(url)) lines.push(`HostUrl=${clean(url)}`);
  try {
    fs.writeFileSync(`${file}:Zone.Identifier`, lines.join("\r\n") + "\r\n");
  } catch {}
}

function cleanName(name) {
  return String(name || "")
    // Windows forbids control characters in file names.
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
}

function safeName(name) {
  return (cleanName(name) || "video").slice(0, 150);
}

// Like safeName, but a long file name is cut before its extension so the extension stays.
function safeFileName(name) {
  const clean = cleanName(name) || "download";
  if (clean.length <= 150) return clean;
  const ext = path.extname(clean).slice(0, 20);
  return cleanName(clean.slice(0, 150 - ext.length)) + ext;
}

// Folder layout inside the download folder:
//   Downloads\          files caught from the browser or pasted links
//   YouTube\<format>\   YouTube files, one folder per format (MP3, M4A, 720p, 1080p ...)
//   Videos\<format>\    videos from every other site yt-dlp knows
const FILES_DIR = "Downloads";
const LEGACY_PARTS = ".downy-parts";
const YOUTUBE_DIR = "YouTube";
const VIDEOS_DIR = "Videos";

function nameFromUrl(url) {
  try {
    const last = new URL(url).pathname.split("/").filter(Boolean).pop() || "";
    return decodeURIComponent(last);
  } catch {
    return "";
  }
}

// What two links to the same download share: the id of a YouTube video, so youtu.be and watch?v= links match,
// or else the link without its #part and without a slash at the end.
function linkKey(url) {
  if (typeof url !== "string" || !url) return "";
  let u;
  try {
    u = new URL(url);
  } catch {
    return "";
  }
  const videoId = singleVideoId(u.href);
  if (videoId) return `youtube:${videoId}`;
  u.hash = "";
  const href = u.href;
  return href.endsWith("/") ? href.slice(0, -1) : href;
}

const jobKey = (j) => (j.source === "youtube" && j.videoId ? `youtube:${j.videoId}` : linkKey(j.url));
const fileDupKey = (j) => (j.kind === "file" && j.filename && j.expected > 0 ? `${String(j.filename).toLowerCase()}\0${j.expected}` : "");
const videoDupKey = (j) => (j.source === "youtube" && j.videoId ? j.videoId : "");

function addIndex(map, key, job) {
  if (!key) return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(job);
}

function delIndex(map, key, job) {
  if (!key) return;
  const set = map.get(key);
  if (!set) return;
  set.delete(job);
  if (!set.size) map.delete(key);
}

const pathKey = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

function uniquePath(file, reserved) {
  const taken = (p) => reserved.has(pathKey(p)) || fs.existsSync(p);
  if (!taken(file)) return file;
  const { dir, name, ext } = path.parse(file);
  for (let i = 2; ; i++) {
    const next = path.join(dir, `${name} (${i})${ext}`);
    if (!taken(next)) return next;
  }
}

const LOCKED_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

async function unlinkWithRetry(file) {
  let lastErr;
  for (const wait of [0, 50, 150, 300]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      await fs.promises.unlink(file);
      return;
    } catch (e) {
      if (e.code === "ENOENT") return;
      lastErr = e;
      if (!LOCKED_CODES.has(e.code)) throw e;
    }
  }
  throw lastErr;
}

async function renameWithRetry(from, to) {
  let lastErr;
  for (const wait of [0, 50, 150, 300]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (e) {
      lastErr = e;
      if (!LOCKED_CODES.has(e.code)) throw e;
    }
  }
  throw lastErr;
}

// Strips huge base64 payloads from data: URLs and caps stored URL length.
function cleanImportUrl(url, mime) {
  const s = String(url || "");
  if (/^data:/i.test(s)) {
    const head = s.slice(5).split(/[;,]/)[0].trim();
    return `data:${head || String(mime || "").trim()}`.slice(0, 200);
  }
  return s.slice(0, 2048);
}

// googlevideo links carry their expiry time (seconds) in the "expire" parameter.
function linkExpired(url) {
  try {
    const expire = Number(new URL(url).searchParams.get("expire"));
    return expire > 0 && Date.now() / 1000 > expire - 10 * 60;
  } catch {
    return false;
  }
}

function hasCookieHeader(headers) {
  if (!headers) return false;
  for (const k in headers) {
    if (k.toLowerCase() === "cookie") return true;
  }
  return false;
}

// Headers as written to downloads.json. Cookies stay in memory only.
function withoutCookie(headers) {
  if (!headers || !hasCookieHeader(headers)) return headers;
  const out = {};
  for (const k in headers) {
    if (k.toLowerCase() !== "cookie") out[k] = headers[k];
  }
  return out;
}

function removeQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {}
}

// Renames a file, or copies it when the folders are on different drives. The original stays after a copy.
async function moveFile(from, to) {
  try {
    await fs.promises.rename(from, to);
  } catch {
    try {
      await fs.promises.copyFile(from, to);
    } catch (e) {
      removeQuietly(to);
      throw e;
    }
  }
}

// Fetches a small file. A refusal carries the status, so the caller can tell an expired link from a network error.
async function fetchFile(url, file, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw Object.assign(new Error(`The server answered ${res.status}`), { status: res.status });
  await fs.promises.writeFile(file, Buffer.from(await res.arrayBuffer()));
}

// A subtitle link that answers with these has expired or was not ready. Asking yt-dlp again gives a fresh one.
const STALE_LINK = new Set([403, 404, 410, 429]);

// "Saved without the German and French subtitles"
function missedNote(tracks) {
  const names = tracks.map(subtitles.label);
  const list = names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `Saved without the ${list} subtitles`;
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === "win32") execFile("taskkill", ["/T", "/F", "/PID", String(proc.pid)], { windowsHide: true }, () => {});
  else proc.kill("SIGKILL");
}

// The link that newly read info has for a stream's format.
function freshLink(info, st) {
  const f = (info.formats || []).find((x) => String(x.format_id) === st.formatId);
  if (!f) throw new Error("YouTube no longer offers this format. Remove the download and start it again.");
  return { url: f.url, headers: f.http_headers || {} };
}

// The fields a job takes from a video's info and the format chosen for it.
function videoFields(url, entry, option, clip) {
  const info = entry.info;
  const http = option.streams.length > 0 && option.streams.every((s) => /^https?$/.test(s.protocol));
  const meta = {};
  if (option.kind === "video") {
    const chapters = metadata.chaptersOf(info);
    if (chapters.length) meta.chapters = chapters;
  } else {
    const artist = metadata.artistOf(info);
    if (artist) meta.artist = artist;
  }
  return {
    videoId: info.id, title: info.title || url, thumbnail: metadata.thumbnailUrl(info), duration: info.duration || 0,
    height: option.height || null, label: option.label,
    selector: option.selector || option.streams.map((s) => s.formatId).join("+"),
    mode: http ? "segmented" : "ytdlp",
    streams: option.streams.map((s, i) => ({ ...s, path: "", segments: null, index: i })),
    expected: clipEstimate(option.size || 0, clip, info.duration || 0), infoFile: entry.file,
    ...meta,
  };
}

class Manager extends EventEmitter {
  constructor({ dataDir, cache, settings, freeBytes, checkOnline, netPollMs }) {
    super();
    this.dataDir = dataDir;
    this.cache = cache;
    this.settings = settings;
    this.freeBytes = freeBytes; // only the tests set it, to fake the free space of a drive
    this.checkOnline = checkOnline || network.checkOnline; // tests inject it to fake outages
    this.netPollMs = netPollMs ?? NET_POLL_MS;
    this.netPollMaxMs = netPollMs != null ? netPollMs : NET_POLL_MAX_MS;
    this.offline = false;
    this.netTimer = null;
    this._netTries = 0;
    this.file = path.join(dataDir, "downloads.json");
    this.jobs = new Map();
    this.runtime = new Map(); // id -> { ctrl, proc, bytes, samples }
    this._pubCache = new Map();
    this._jsonCache = new Map();
    this._sortedJobs = [];
    this._orderDirty = true;
    this._byLink = new Map();
    this._byFile = new Map();
    this._byVideo = new Map();
    this._jobMeta = new Map();
    // id -> the browser's Cookie header for a file download. Never saved, so after a
    // restart the download goes on without it.
    this.cookies = new Map();
    // Keys of the file paths that imports and finishing downloads have picked and may not have written yet.
    this.reservedPaths = new Set();
    // Caps all downloads together. A download with a limit of its own also has a Limiter of its own, in its runtime.
    this.limit = new Limiter(this.globalRate());
    settings.on?.("change", () => { this._pubCache.clear(); this.limitsChanged(); });
    this.load();
    this.sweepParts();
    if (this.hasOffline()) {
      this.offline = true;
      this._startNetWatch();
    }
    this.ticker = setInterval(() => this.tick(), 500);
  }

  _touch(j) {
    if (!j) return;
    this._pubCache.delete(j.id);
    this._jsonCache.delete(j.id);
  }

  _indexJob(j) {
    const prev = this._jobMeta.get(j.id);
    const link = jobKey(j);
    const file = fileDupKey(j);
    const video = videoDupKey(j);
    if (prev) {
      if (prev.link === link && prev.file === file && prev.video === video) return;
      delIndex(this._byLink, prev.link, j);
      delIndex(this._byFile, prev.file, j);
      delIndex(this._byVideo, prev.video, j);
    }
    addIndex(this._byLink, link, j);
    addIndex(this._byFile, file, j);
    addIndex(this._byVideo, video, j);
    this._jobMeta.set(j.id, { link, file, video });
  }

  _unindexJob(j) {
    const prev = this._jobMeta.get(j.id);
    if (prev) {
      delIndex(this._byLink, prev.link, j);
      delIndex(this._byFile, prev.file, j);
      delIndex(this._byVideo, prev.video, j);
      this._jobMeta.delete(j.id);
    }
    this._pubCache.delete(j.id);
    this._jsonCache.delete(j.id);
  }

  // ------------------------------------------------------------ persistence

  load() {
    let rows = [];
    try {
      rows = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {}
    if (!Array.isArray(rows)) rows = [];
    let hadCookies = false;
    for (const j of rows) {
      if (!j || typeof j !== "object" || !j.id) continue;
      // A hand-edited or damaged file can hold anything here, and every later step reads each stream.
      j.streams = Array.isArray(j.streams) ? j.streams.filter((st) => st && typeof st === "object") : [];
      // Older versions saved the browser's cookies here.
      for (const st of j.streams) {
        if (hasCookieHeader(st.headers)) {
          st.headers = withoutCookie(st.headers);
          hadCookies = true;
        }
      }
      // Anything that was running when Downy closed comes back paused. Files on the schedule wait for
      // the next start instead, so a restart outside the schedule's hours never starts them.
      if (ACTIVE.has(j.status) || j.status === "queued") j.status = j.onSchedule ? "scheduled" : j.status === "queued" ? "queued" : "paused";
      // The lists sort by these times, and subtracting an object that can't become a number throws.
      if (!Number.isFinite(j.created)) j.created = 0;
      if (!Number.isFinite(j.finished)) delete j.finished;
      // Older versions had no queue order and started files by when they were added.
      if (!Number.isFinite(j.order)) j.order = j.created;
      j.speed = 0;
      j.eta = null;
      this.jobs.set(j.id, j);
      this._indexJob(j);
    }
    this._orderDirty = true;
    if (hadCookies) this.save();
  }

  _serializeJob(j) {
    const live = this.runtime.has(j.id);
    if (!live) {
      const cached = this._jsonCache.get(j.id);
      if (cached !== undefined) return cached;
    }
    const streams = j.streams;
    let out = j;
    if (streams && streams.length) {
      let needClone = false;
      for (let i = 0; i < streams.length; i++) {
        const s = streams[i];
        if (hasCookieHeader(s.headers) || s.segments) {
          needClone = true;
          break;
        }
      }
      if (needClone) {
        const cleanStreams = new Array(streams.length);
        for (let i = 0; i < streams.length; i++) {
          const s = streams[i];
          const headers = withoutCookie(s.headers);
          let segs = s.segments;
          if (segs) {
            segs = new Array(s.segments.length);
            for (let k = 0; k < s.segments.length; k++) {
              const seg = s.segments[k];
              segs[k] = { start: seg.start, end: seg.end, pos: seg.pos };
            }
          }
          cleanStreams[i] = { ...s, headers, segments: segs };
        }
        out = { ...j, streams: cleanStreams };
      }
    }
    const json = JSON.stringify(out);
    if (!live) this._jsonCache.set(j.id, json);
    return json;
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const parts = [];
    for (const j of this.jobs.values()) {
      if (!j.incognito) parts.push(this._serializeJob(j));
    }
    const data = `[${parts.join(",")}]`;
    const tmp = this.file + ".tmp";
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error("Could not save downloads", e);
    }
  }

  saveSoon() {
    if (!this.saveTimer) this.saveTimer = setTimeout(() => this.save(), 1000);
  }

  // ------------------------------------------------------------------ views

  public(j) {
    const streams = j.streams;
    let expected = j.expected || 0;
    let current = null;
    let currentIdx = 0;
    let shownCount = 0;
    let lastShown = null;
    if (streams && streams.length) {
      const needExpected = !expected;
      for (let i = 0; i < streams.length; i++) {
        const s = streams[i];
        if (needExpected) expected += s.size || 0;
        if (s.part !== "init") {
          shownCount++;
          lastShown = s;
          if (!current && !streamDone(s)) {
            current = s;
            currentIdx = shownCount;
          }
        }
      }
      if (!current && lastShown) {
        current = lastShown;
        currentIdx = shownCount;
      }
    }
    let progress = 0;
    if (j.status === "done") progress = 1;
    else if (expected) progress = Math.min(j.downloaded / expected, 0.999);
    const rt = this.runtime.get(j.id);
    let segments = EMPTY_SEGMENTS;
    let liveConns = 0;
    if (current?.segments && current.size) {
      const segs = current.segments;
      const sz = current.size;
      segments = new Array(segs.length);
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const live = !!s.busy;
        if (live) liveConns++;
        segments[i] = {
          s: s.start / sz,
          e: (s.end + 1) / sz,
          p: Math.min(s.pos, s.end + 1) / sz,
          live,
        };
      }
    }
    return {
      id: j.id, url: j.url, title: j.title, thumbnail: j.thumbnail, label: j.label, folder: j.folder,
      source: j.source || "youtube", dir: j.dir || j.folder, ext: j.ext || "",
      kind: j.kind, status: j.status, error: j.error, downloaded: j.downloaded, expected, progress,
      speed: j.speed || 0, eta: j.eta, filepath: j.filepath, filename: j.filepath ? path.basename(j.filepath) : "",
      created: j.created, finished: j.finished, order: j.order, mode: j.mode, phase: j.phase || "",
      stream: current ? { role: current.role, index: currentIdx, count: shownCount } : null,
      clip: j.clip || null,
      limit: j.limit || 0,
      // yt-dlp cuts a clip out with ffmpeg and prints one progress line at the very end, so the bar has nothing to show until then.
      indeterminate: j.mode === "ytdlp" && !!j.clip && j.status === "downloading" && !j.downloaded,
      segments, connections: liveConns || (rt?.proc ? (j.connections || this.settings.get().connections) : 0),
      maxConnections: j.connections || null,
      targetPath: j.filepath || path.join(this.dirFor(j).abs, this.targetName(j)),
      postProgress: j.postProgress || 0, resumable: j.resumable, note: j.note || "",
      batch: j.batch || null, batchIndex: j.batchIndex || 0, batchAt: j.batchAt || 0, batchMode: j.batch ? j.batchMode || "one" : null,
      scheduled: !!j.onSchedule,
    };
  }

  _publicCached(j) {
    if (!this.runtime.has(j.id)) {
      const cached = this._pubCache.get(j.id);
      if (cached) return cached;
      const pub = this.public(j);
      this._pubCache.set(j.id, pub);
      return pub;
    }
    return this.public(j);
  }

  list() {
    return this.listRecent(this.jobs.size);
  }

  listRecent(limit) {
    if (this._orderDirty) {
      this._sortedJobs = [...this.jobs.values()].sort((a, b) => b.created - a.created);
      this._orderDirty = false;
    }
    const jobs = this._sortedJobs;
    const n = Math.min(jobs.length, Math.max(0, limit));
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = this._publicCached(jobs[i]);
    return out;
  }

  get(id) {
    return this.jobs.get(id);
  }

  changed() {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      // Quitting destroys the tray, and an update that arrives after that makes main.js throw.
      if (!this.stopping) this.emit("update", this.list());
    }, 150);
  }

  // Info files that yt-dlp may still need to resume a download.
  infoFiles() {
    const keep = new Set();
    for (const j of this.jobs.values()) {
      if (j.infoFile && j.status !== "done" && j.status !== "cancelled") keep.add(path.resolve(j.infoFile));
    }
    return keep;
  }

  // Downloads that already have, or are getting, the same thing: the same link or YouTube video, or for a
  // file the same name and size, which catches signed links that differ on every click. A finished
  // download counts only while its file is still on disk. Failed and cancelled downloads don't count.
  // Newest first, at most `max`.
  duplicates({ url = "", filename = "", size = 0 } = {}, max = 5) {
    const key = linkKey(url);
    const fkey = filename && size > 0 ? `${String(filename).toLowerCase()}\0${size}` : "";
    const byLink = key ? this._byLink.get(key) : null;
    const byFile = fkey ? this._byFile.get(fkey) : null;
    if (!byLink && !byFile) return [];
    const found = [];
    const seen = byLink && byFile ? new Set() : null;
    const check = (set) => {
      if (!set) return;
      for (const j of set) {
        if (seen) {
          if (seen.has(j)) continue;
          seen.add(j);
        }
        if (j.status === "error" || j.status === "cancelled") continue;
        if (j.status === "done" && !(j.filepath && fs.existsSync(j.filepath))) continue;
        found.push(j);
      }
    };
    check(byLink);
    check(byFile);
    if (!found.length) return [];
    if (found.length > 1) found.sort((a, b) => (b.finished || b.created) - (a.finished || a.created));
    const n = Math.min(found.length, max);
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const d = this._publicCached(found[i]);
      out[i] = { id: d.id, title: d.title, label: d.label, kind: d.kind, status: d.status, progress: d.progress, filename: d.filename, finished: d.finished, created: d.created, clip: d.clip };
    }
    return out;
  }

  // Returns a Set of urls from `urls` that Downy already has or is getting.
  haveUrls(urls) {
    const have = new Set();
    const existsCache = new Map();
    const fileExists = (fp) => {
      if (!fp) return false;
      let ok = existsCache.get(fp);
      if (ok === undefined) {
        ok = fs.existsSync(fp);
        existsCache.set(fp, ok);
      }
      return ok;
    };
    for (const u of urls) {
      const key = linkKey(u);
      const set = key ? this._byLink.get(key) : null;
      if (!set) continue;
      for (const j of set) {
        if (j.status === "error" || j.status === "cancelled") continue;
        if (j.status === "done" && !fileExists(j.filepath)) continue;
        have.add(u);
        break;
      }
    }
    return have;
  }

  // The YouTube videos Downy has, or is getting, out of `ids`, for the playlist picker.
  haveVideos(ids) {
    const have = new Set();
    for (const id of ids) {
      if (have.has(id)) continue;
      const set = this._byVideo.get(id);
      if (!set) continue;
      for (const j of set) {
        if (j.status === "error" || j.status === "cancelled") continue;
        if (j.status === "done" && !(j.filepath && fs.existsSync(j.filepath))) continue;
        have.add(id);
        break;
      }
    }
    return [...have];
  }

  // ----------------------------------------------------------------- control

  // A download is built as a draft first, so the confirm window can show its
  // default folder and name, then added with commit() once the user agrees.
  // clip is { start, end } in seconds, or empty for the whole video.
  // subs lists the ids of the subtitle tracks picked for a video. Without it, the languages
  // remembered from earlier downloads are used.
  async add(url, optionId, custom, clip, subs) {
    const job = await this.draftVideo(url, optionId, clip, subs);
    const added = this.commit(job, custom);
    if (Array.isArray(subs) && job.kind === "video") await this.rememberSubtitles(url, subs);
    return added;
  }

  // The languages picked for this video are ticked again on the next one. A failure here must not undo the download.
  async rememberSubtitles(url, picked) {
    try {
      const list = subtitles.tracks((await this.cache.get(url)).info);
      if (list.length) this.settings.set({ subtitleLangs: subtitles.remember(this.settings.get().subtitleLangs, list, picked) });
    } catch {}
  }

  async addFile(spec, custom) {
    return this.commit(await this.draftFile(spec), custom);
  }

  // custom: { dir, name, schedule } from the confirm window. dir is an absolute folder; name has no folder in it.
  // With schedule the file waits for the schedule's start time instead of joining the line.
  commit(job, custom = {}) {
    this.prepare(job, custom);
    job.order = this.lastOrder() + 1;
    this.jobs.set(job.id, job);
    this._indexJob(job);
    this._orderDirty = true;
    this.save();
    this.changed();
    this.schedule();
    return this._publicCached(job);
  }

  prepare(job, custom) {
    if (job.cookies) this.cookies.set(job.id, job.cookies);
    delete job.cookies;
    if (custom.dir && path.isAbsolute(String(custom.dir))) job.customDir = path.resolve(String(custom.dir));
    if (custom.name && cleanName(custom.name)) job.customName = cleanName(custom.name);
    if (job.customName && job.kind === "file" && !job.zip) job.title = job.filename = this.targetName(job);
    if (custom.connections !== undefined && custom.connections !== null) {
      const [lo, hi] = LIMITS.connections;
      const n = Math.round(Number(custom.connections));
      if (Number.isFinite(n)) job.connections = Math.min(hi, Math.max(lo, n));
    }
    if (custom.limit !== undefined && custom.limit !== null) {
      const [lo, hi] = LIMITS.speedLimit;
      const n = Math.round(Number(custom.limit));
      if (Number.isFinite(n) && n > 0) job.limit = Math.min(hi, Math.max(lo, n));
    }
    if (custom.schedule) Object.assign(job, { status: "scheduled", onSchedule: true });
  }

  // Adds drafts from the confirm window as one batch, in the order given, before any of them starts.
  // mode "one" runs them one at a time, "all" as many at once as maxActive allows.
  commitBatch(jobs, custom = {}, mode = "one") {
    if (!jobs.length) throw new Error("There is nothing to download");
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const at = Date.now();
    let order = this.lastOrder();
    jobs.forEach((job, k) => {
      this.prepare(job, { dir: custom.dir, schedule: custom.schedule });
      Object.assign(job, { batch: id, batchIndex: k + 1, batchAt: at, batchMode: mode === "all" ? "all" : "one", order: ++order });
      this.jobs.set(job.id, job);
      this._indexJob(job);
    });
    this._orderDirty = true;
    this.save();
    this.changed();
    this.schedule();
    return { batch: id, downloads: jobs.map((j) => this._publicCached(j)) };
  }

  // Where a draft would be saved, without creating anything.
  target(job) {
    return { dir: this.dirFor(job).abs, name: this.targetName(job) };
  }

  // rawClip comes from outside, so it is checked here against the length of the video.
  // subs is the ids of the subtitle tracks to keep, or undefined for the remembered languages.
  async draftVideo(url, optionId, rawClip, subs) {
    const entry = await this.cache.get(url);
    const option = buildOptions(entry.info).find((o) => o.id === optionId);
    if (!option) throw new Error("That format is not available for this video");
    const clip = parseClip(rawClip, entry.info.duration || 0);
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const job = {
      id, url, source: isYoutubeUrl(url) ? "youtube" : "video", optionId, kind: option.kind, folder: option.folder,
      ...videoFields(url, entry, option, clip),
      downloaded: 0, speed: 0, eta: null, status: "queued", error: "", filepath: "", created: Date.now(), finished: null,
    };
    if (clip) job.clip = clip;
    if (job.kind === "video") {
      // The links expire, so a job keeps what identifies a track and looks the link up again when it needs it.
      const list = subtitles.tracks(entry.info);
      const ids = Array.isArray(subs) ? subs : subtitles.preselect(list, this.settings.get().subtitleLangs);
      const picked = list.filter((t) => ids.includes(t.id)).map(({ id, key, lang, name, auto }) => ({ id, key, lang, name, auto }));
      if (picked.length) job.subtitles = picked;
    }
    return job;
  }

  // A video of a playlist, before Downy has read its formats. `pick` is the quality chosen for the whole
  // list, and run() turns it into streams once the file's turn comes, so adding 200 videos asks YouTube nothing.
  // `sub` is the folder named after the playlist. `subtitleLangs` holds the languages to look for on its turn.
  draftEntry(entry, qualityId, listTitle, subtitleLangs) {
    const q = quality(qualityId);
    if (!q) throw new Error("That quality is not available");
    const job = {
      id: crypto.randomUUID().replace(/-/g, "").slice(0, 12), url: entry.url, source: "youtube", videoId: entry.id,
      title: entry.title, thumbnail: entry.thumbnail, duration: entry.duration || 0,
      pick: q.id, sub: listTitle ? safeName(listTitle) : "", kind: q.kind, height: q.height || null, label: q.label, folder: q.folder,
      selector: "", mode: "segmented", streams: [], expected: 0, downloaded: 0, speed: 0, eta: null,
      status: "queued", error: "", filepath: "", created: Date.now(), finished: null,
    };
    if (q.kind === "video" && Array.isArray(subtitleLangs)) {
      const langs = subtitles.normalizeLangs(subtitleLangs);
      if (langs.length) job.subtitleLangs = langs;
    }
    return job;
  }

  // The videos of a listing whose ids are picked, as one batch that runs one file at a time in the playlist's order.
  // opts: { schedule, subtitleLangs }. Without subtitleLangs, the remembered languages from settings are used.
  addPlaylist(listing, ids, qualityId, opts = {}) {
    const q = quality(qualityId);
    if (!q) throw new Error("That quality is not available");
    const wanted = new Set(ids);
    const hasSubs = Array.isArray(opts.subtitleLangs);
    const cur = this.settings.get();
    const langs = hasSubs ? opts.subtitleLangs : cur.subtitleLangs;
    const drafts = listing.entries.filter((e) => wanted.has(e.id)).map((e) => this.draftEntry(e, qualityId, listing.title, langs));
    if (!drafts.length) throw new Error("Pick at least one video");
    const res = this.commitBatch(drafts, { schedule: !!opts.schedule }, "one");
    const patch = {};
    if (cur.lastQuality !== q.id) patch.lastQuality = q.id;
    if (hasSubs && q.kind === "video") {
      const nextLangs = subtitles.normalizeLangs(opts.subtitleLangs);
      const prevLangs = Array.isArray(cur.subtitleLangs) ? cur.subtitleLangs : [];
      if (nextLangs.length !== prevLangs.length || nextLangs.some((l, i) => l !== prevLangs[i])) {
        patch.subtitleLangs = nextLangs;
      }
    }
    if (Object.keys(patch).length) {
      try {
        this.settings.set?.(patch);
      } catch {}
    }
    return res;
  }

  // Reads the video's formats and fills in what draftVideo() would have. The folder, kind and sub stay as
  // drafted, so a video that lacks the height still lands with the others.
  async resolvePick(j, rt) {
    const entry = await this.cache.get(j.url);
    if (rt.ctrl.signal.aborted) throw new AbortError();
    const option = pickOption(buildOptions(entry.info), j.pick);
    if (!option) throw new Error("This video has no format for the quality picked");
    Object.assign(j, videoFields(j.url, entry, option, null));
    if (j.kind === "video" && j.subtitleLangs?.length) {
      const list = subtitles.tracks(entry.info);
      const ids = subtitles.preselect(list, j.subtitleLangs);
      const picked = list.filter((t) => ids.includes(t.id)).map(({ id, key, lang, name, auto }) => ({ id, key, lang, name, auto }));
      if (picked.length) j.subtitles = picked;
      else delete j.subtitles;
    }
    this._touch(j);
    this._indexJob(j);
    this.saveSoon();
  }

  // A normal file download, from the browser extension or a pasted link.
  async draftFile({ url, filename, referrer, cookies, userAgent, mime, fallbackUrl, fallbackCookies, acceptLanguage, incognito }) {
    // One shared deadline across both tries so a redirected download stays within Chrome's SW timeout.
    const signal = AbortSignal.timeout(20000);
    const attempt = async (targetUrl, targetCookies) => {
      let parsed;
      try {
        parsed = new URL(targetUrl);
      } catch {
        throw new Error("That is not a valid link");
      }
      if (!/^https?:$/.test(parsed.protocol)) throw new Error("Downy can only download http and https links");
      const headers = {
        "User-Agent": userAgent || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
        Accept: "*/*",
      };
      if (referrer) headers.Referer = referrer;
      if (acceptLanguage) headers["Accept-Language"] = acceptLanguage;
      const st = { role: "file", formatId: "", ext: "", protocol: parsed.protocol.slice(0, -1), url: targetUrl, headers, size: 0, path: "", segments: null, index: 0 };

      // Check the link before taking the download from the browser, so a link that
      // only works inside the browser can go back to it.
      const info = await probe(targetCookies ? { ...st, headers: { ...headers, Cookie: targetCookies } } : st, signal);
      const name = safeFileName(filename || info.filename || nameFromUrl(info.finalUrl) || nameFromUrl(targetUrl) || "download");
      const wantsPage = info.attachment || /html/.test(mime || "") || /\.html?$/i.test(name);
      if (info.type === "text/html" && !wantsPage) throw new Error("This link opens a web page, not a file");
      st.size = info.size;
      st.ranges = info.ranges;
      st.ext = path.extname(name).slice(1).toLowerCase();
      return { url: targetUrl, cookies: targetCookies || "", st, info, name };
    };

    let got;
    try {
      got = await attempt(url, cookies);
    } catch (err) {
      if (fallbackUrl && fallbackUrl !== url && /^https?:/i.test(fallbackUrl)) {
        try {
          got = await attempt(fallbackUrl, fallbackCookies || "");
        } catch {
          throw err;
        }
      } else {
        throw err;
      }
    }

    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const job = {
      id, url: got.url, source: "web", title: got.name, filename: got.name, thumbnail: null, duration: 0,
      kind: "file", ext: got.st.ext, label: got.st.ext ? got.st.ext.toUpperCase() : "File", folder: FILES_DIR,
      mode: "segmented", streams: [got.st], expected: got.st.size || 0, downloaded: 0, speed: 0, eta: null,
      status: "queued", error: "", filepath: "", created: Date.now(), finished: null, resumable: got.info.ranges, mime: got.info.type,
      cookies: got.cookies, // commit() moves this into this.cookies
    };
    if (incognito) job.incognito = true;
    await this.applyRules(job, [url, fallbackUrl, got.info.finalUrl, referrer]);
    return job;
  }

  // Runs save with a claim(file) that returns a free path for the file. Until save ends, no other import or
  // finishing download gets that path, even while nothing is on disk there.
  async claimPaths(save) {
    const claimed = [];
    try {
      return await save((file) => {
        const free = uniquePath(file, this.reservedPaths);
        claimed.push(pathKey(free));
        this.reservedPaths.add(pathKey(free));
        return free;
      });
    } finally {
      for (const key of claimed) this.reservedPaths.delete(key);
    }
  }

  // Gives a file the folder of the first folder rule that fits it. It is settled here, before the confirm
  // window shows the folder, so changing a rule later doesn't move a file that is already on its way.
  async applyRules(job, urls) {
    const dir = await ruleDir(this.settings.get().folderRules, { name: job.filename, urls });
    if (dir) job.customDir = dir;
  }

  // Imports a download that only the browser could fetch (such as blob:, data:, POST or bot-gated files)
  // once Chrome finishes saving it, moving it into Downy's Downloads folder or the one a folder rule names.
  async importFile({ filepath, url = "", fallbackUrl = "", referrer = "", filename = "", mime = "", incognito = false }) {
    if (typeof filepath !== "string" || !filepath.trim() || !path.isAbsolute(filepath)) {
      throw new Error("That file path is not valid");
    }
    // Reject UNC paths (prevents SMB connections) and Windows extended/device prefixes before touching disk.
    if (/^(\\\\|\/\/)/.test(filepath)) {
      throw new Error("That file path is not valid");
    }
    const src = path.resolve(filepath);
    let stat;
    try {
      stat = await fs.promises.lstat(src);
    } catch {
      throw new Error("The downloaded file is no longer on disk");
    }
    // Resolve symlinks, parent junctions, and 8.3 short names (e.g. PROGRA~1) to their canonical path.
    let realSrc;
    try {
      realSrc = await fs.promises.realpath(src);
    } catch {
      throw new Error("The downloaded file is no longer on disk");
    }
    const realPath = async (p) => {
      try {
        return await fs.promises.realpath(p);
      } catch {
        return path.resolve(p);
      }
    };
    const norm = (p) => p.replace(/^\\\\\?\\/, "").toLowerCase();
    const blocked = (await Promise.all(
      [process.env.WINDIR, process.env.SystemRoot, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData]
        .filter(Boolean)
        .map((d) => realPath(d)),
    )).map(norm);
    const srcNorm = norm(realSrc);
    if (blocked.some((d) => srcNorm === d || srcNorm.startsWith(d + path.sep))) {
      throw new Error("Downy cannot import system files");
    }
    if (!stat.isFile()) throw new Error("Downy can only import regular files");

    const name = safeFileName(filename || path.basename(src) || "download");
    const ext = path.extname(name).slice(1).toLowerCase();
    const now = Date.now();
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const job = {
      id, url: cleanImportUrl(url, mime), source: "web", title: name, filename: name, thumbnail: null, duration: 0,
      kind: "file", ext, label: ext ? ext.toUpperCase() : "File", folder: FILES_DIR,
      mode: "segmented", streams: [], expected: stat.size, downloaded: stat.size, speed: 0, eta: null,
      status: "done", error: "", filepath: "", created: now, finished: now, resumable: false, mime: String(mime || ""),
    };
    if (incognito) job.incognito = true;
    await this.applyRules(job, [url, fallbackUrl, referrer]);
    const destDir = this.targetDir(job);
    const sameDir = norm(path.dirname(realSrc)) === norm(await realPath(destDir));
    let dest;
    if (sameDir && path.basename(src).toLowerCase() === name.toLowerCase()) {
      dest = src;
    } else {
      dest = await this.claimPaths(async (claim) => {
        let to;
        for (;;) {
          to = claim(path.join(destDir, name));
          try {
            await fs.promises.link(src, to);
            break;
          } catch (e) {
            if (e.code === "EEXIST") continue;
            if (e.code === "EXDEV" || e.code === "ENOSYS" || e.code === "EPERM" || e.code === "EACCES") {
              try {
                await fs.promises.copyFile(src, to, fs.constants.COPYFILE_EXCL);
                break;
              } catch (ce) {
                if (ce.code === "EEXIST") continue;
                throw ce;
              }
            }
            throw e;
          }
        }
        try {
          await unlinkWithRetry(src);
        } catch (e) {
          removeQuietly(to);
          throw e;
        }
        return to;
      });
    }
    job.filepath = dest;
    job.filename = path.basename(dest);
    job.title = job.filename;
    job.order = this.lastOrder() + 1;
    this.jobs.set(job.id, job);
    this._indexJob(job);
    this._orderDirty = true;
    this.save();
    this.changed();
    const pub = this._publicCached(job);
    this.emit("finished", pub);
    return pub;
  }

  // Files picked in the link grabber: [{ url, name }]. Each link is checked, 6 at a time, then the ones that
  // work are added as one batch that runs as many at once as maxActive allows. Links that fail the check
  // are left out and listed with the reason. cookies maps a link's origin to the browser's Cookie header.
  async addLinks(links, { referrer = "", userAgent = "", cookies = {}, schedule = false } = {}) {
    const cookieFor = (url) => {
      try {
        return String(cookies[new URL(url).origin] || "");
      } catch {
        return "";
      }
    };
    const checked = await eachLimited(links, 6, (l) => this.draftFile({ url: l.url, referrer, userAgent, cookies: cookieFor(l.url) }));
    const drafts = checked.filter((r) => r.ok).map((r) => r.value);
    const failed = checked.flatMap((r, i) => (r.ok ? [] : [{ name: links[i].name || links[i].url, error: r.error }]));
    return this._commitChecked(drafts, failed, schedule);
  }

  // Links picked in the paste picker: [{ url, name, kind, videoId, thumbnail }]. A YouTube video is drafted
  // like a playlist video, at qualityId, into YouTube/<format> with no playlist folder, so adding it asks
  // YouTube nothing. Any other link is checked, 6 at a time, like addLinks. The ones that work are added
  // as one batch in the pasted order, and the ones that fail are listed with the reason.
  async addPasted(items, { qualityId = "v1080", schedule = false } = {}) {
    const videos = items.filter((l) => l.kind === "video");
    if (videos.length && !quality(qualityId)) throw new Error("That quality is not available");
    const fileItems = items.filter((l) => l.kind !== "video");
    const checked = await eachLimited(fileItems, 6, (l) => this.draftFile({ url: l.url }));
    const drafts = [];
    const failed = [];
    let f = 0;
    for (const l of items) {
      if (l.kind === "video") {
        drafts.push(this.draftEntry({ id: l.videoId, url: l.url, title: l.name || l.url, duration: 0, thumbnail: l.thumbnail }, qualityId, ""));
        continue;
      }
      const r = checked[f++];
      if (r.ok) drafts.push(r.value);
      else failed.push({ name: l.name || l.url, error: r.error });
    }
    const res = this._commitChecked(drafts, failed, schedule);
    if (videos.length && this.settings.get().lastQuality !== qualityId) {
      try {
        this.settings.set?.({ lastQuality: qualityId });
      } catch {}
    }
    return res;
  }

  // Adds the links that passed the check as one batch, or says why none did.
  _commitChecked(drafts, failed, schedule) {
    if (!drafts.length && failed.length) {
      throw new Error(failed.length === 1 ? failed[0].error : `None of the ${failed.length} links could be downloaded. The first one says: ${failed[0].error}`);
    }
    const { batch } = this.commitBatch(drafts, { schedule }, "all");
    return { batch, added: drafts.length, failed };
  }

  _pauseJob(j) {
    delete j.onSchedule; // pausing by hand takes the file off the schedule
    if (j.status === "queued" || j.status === "scheduled" || j.status === "offline") j.status = "paused";
    else if (j.status === "downloading") {
      j.pausing = true;
      const rt = this.runtime.get(j.id);
      rt?.ctrl.abort();
      if (rt?.proc) killTree(rt.proc);
    }
    this._touch(j);
  }

  pause(id) {
    const j = this.jobs.get(id);
    if (!j) return;
    this._pauseJob(j);
    this.save();
    this.changed();
    this._syncOffline();
  }

  _resumeJob(j, order) {
    j.status = "queued";
    delete j.onSchedule; // "Start now" on a scheduled file takes it off the schedule
    j.order = order; // a resumed file joins the end of the line
    j.error = "";
    this._touch(j);
  }

  resume(id) {
    const j = this.jobs.get(id);
    if (!j || !(j.status === "paused" || j.status === "error" || j.status === "scheduled" || j.status === "offline")) return;
    this._resumeJob(j, this.lastOrder() + 1);
    this._syncOffline(false);
    this.save();
    this.changed();
    this.schedule();
  }

  _pauseJobs(jobs) {
    let any = false;
    for (const j of jobs) {
      if (j.status === "queued" || j.status === "downloading" || j.status === "offline") {
        this._pauseJob(j);
        any = true;
      }
    }
    if (any) {
      this.save();
      this.changed();
      this._syncOffline();
    }
  }

  // Puts the jobs at the end of the line in the order given.
  _resumeJobs(jobs) {
    if (!jobs.length) return;
    let order = this.lastOrder();
    for (const j of jobs) this._resumeJob(j, ++order);
    this.save();
    this.changed();
    this.schedule();
  }

  pauseAll() {
    this._pauseJobs(this.jobs.values());
  }

  // Paused files join the line in the order they had.
  resumeAll() {
    this._resumeJobs([...this.jobs.values()].filter((j) => j.status === "paused").sort(byOrder));
  }

  // ------------------------------------------------------------ speed limit

  // The Settings cap in bytes per second, or 0 for none.
  globalRate() {
    const s = this.settings.get();
    return s.limitOn ? s.speedLimit : 0;
  }

  limitsChanged() {
    this.limit.setRate(this.globalRate());
    for (const j of this.jobs.values()) if (j.mode === "ytdlp") this.retune(j);
  }

  // rate is bytes per second for this one download. 0 removes its limit. It applies to a running download at once.
  setLimit(id, rate) {
    const j = this.jobs.get(id);
    if (!j) return;
    const n = Math.round(Number(rate));
    const [lo, hi] = LIMITS.speedLimit;
    j.limit = Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : 0;
    this._touch(j);
    this.runtime.get(id)?.limiter?.setRate(j.limit);
    this.retune(j);
    this.save();
    this.changed();
  }

  // yt-dlp applies --limit-rate to each of its -N fragment threads, so the cap is split between them.
  // A clip is cut by ffmpeg, which ignores the option, so it gets none.
  ytdlpRate(j, connections) {
    const cap = j.clip ? 0 : tightest(j.limit, this.limit.rate);
    return cap ? Math.max(1, Math.floor(cap / Math.max(1, connections))) : 0;
  }

  // yt-dlp cannot change its rate while it runs. When the running process has the wrong one, stop only the
  // process. Its close handler starts it again, and it carries on from its .part and fragment files like after a pause.
  retune(j) {
    const rt = this.runtime.get(j.id);
    if (!rt?.proc || j.mode !== "ytdlp" || j.status !== "downloading" || rt.ctrl.signal.aborted) return;
    if (this.ytdlpRate(j, rt.ytConns) === rt.ytRate) return;
    rt.respawn = true;
    killTree(rt.proc);
  }

  // --------------------------------------------------------------- queue order

  lastOrder() {
    let n = 0;
    for (const j of this.jobs.values()) if (j.order > n) n = j.order;
    return n;
  }

  queue() {
    const out = [];
    for (const j of this.jobs.values()) if (j.status === "queued") out.push(j);
    return out.sort(byOrder);
  }

  // Puts a waiting file in front of beforeId, or at the end of the line when beforeId is empty.
  // The queued files swap their order values among themselves, so files outside the queue keep theirs.
  // Files in a batch keep the batch's order and can't be moved.
  move(id, beforeId) {
    const j = this.jobs.get(id);
    if (!j || j.status !== "queued" || j.batch || id === beforeId) return;
    const queue = this.queue();
    const slots = queue.map((x) => x.order);
    // Rows saved before the queue had an order took their created time, which two files can share.
    // Swapping equal values moves nothing, so the line gets distinct ones first.
    for (let k = 1; k < slots.length; k++) if (slots[k] <= slots[k - 1]) slots[k] = slots[k - 1] + 1;
    const rest = queue.filter((x) => x !== j);
    const at = beforeId ? rest.findIndex((x) => x.id === beforeId) : -1;
    rest.splice(at < 0 ? rest.length : at, 0, j);
    for (let k = 0; k < rest.length; k++) {
      if (rest[k].order !== slots[k]) {
        rest[k].order = slots[k];
        this._touch(rest[k]);
      }
    }
    this.save();
    this.changed();
  }

  moveToTop(id) {
    const first = this.queue()[0];
    if (first && first.id !== id) this.move(id, first.id);
  }

  // ------------------------------------------------------- the download schedule

  // Scheduled files join the end of the line in their old order. Returns their ids.
  releaseScheduled() {
    const waiting = [];
    let order = 0;
    for (const j of this.jobs.values()) {
      if (j.order > order) order = j.order;
      if (j.status === "scheduled") waiting.push(j);
    }
    if (!waiting.length) return [];
    waiting.sort(byOrder);
    for (const j of waiting) {
      j.status = "queued";
      j.order = ++order;
      this._touch(j);
    }
    this.save();
    this.changed();
    this.schedule();
    return waiting.map((j) => j.id);
  }

  // Merging and converting files finish, as with pause(). Without keep, files still waiting for the start
  // are paused too: when Downy was closed at the stop time, load() already put the run's files back there.
  parkScheduled(keep) {
    for (const j of this.jobs.values()) {
      if (!j.onSchedule) continue;
      if (j.status !== "queued" && j.status !== "downloading" && j.status !== "offline" && (keep || j.status !== "scheduled")) continue;
      const waiting = j.status === "queued" || j.status === "offline";
      this._pauseJob(j); // takes the file off the schedule, which keep puts back
      if (!keep) continue;
      j.onSchedule = true;
      if (waiting) j.status = "scheduled";
      this._touch(j);
    }
    this.save();
    this.changed();
    this._syncOffline();
  }

  pendingScheduled() {
    const out = [];
    for (const j of this.jobs.values()) if (j.onSchedule) out.push(j);
    return out;
  }

  hasPendingScheduled() {
    for (const j of this.jobs.values()) if (j.onSchedule) return true;
    return false;
  }

  // ---------------------------------------------------------------- batches

  // A batch runs its files one at a time in its own order, whatever "Downloads at the
  // same time" says, and a file that fails is skipped. Each file keeps its batch id, its
  // place in the batch and when the batch was made, so a batch needs nothing else saved.
  batchJobs(id) {
    const out = [];
    for (const j of this.jobs.values()) if (j.batch === id) out.push(j);
    return out.sort((a, b) => a.batchIndex - b.batchIndex);
  }

  // Takes waiting, paused and failed files, in the order they have in the queue.
  // A file that was in another batch moves to the new one. Returns the batch id.
  startBatch(ids, mode = "one") {
    const picked = [...new Set([].concat(ids))].map((id) => this.jobs.get(id))
      .filter((j) => j && BATCHABLE.has(j.status) && !this.runtime.has(j.id))
      .sort(byOrder);
    if (!picked.length) throw new Error("Pick waiting, paused or failed files to download one by one");
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const at = Date.now();
    let order = this.lastOrder();
    picked.forEach((j, k) => {
      Object.assign(j, {
        batch: id, batchIndex: k + 1, batchAt: at, batchMode: mode === "all" ? "all" : "one", status: "queued", error: "", order: ++order,
      });
      this._touch(j);
    });
    this.save();
    this.changed();
    this.schedule();
    return id;
  }

  pauseBatch(id) {
    this._pauseJobs(this.batchJobs(id));
  }

  // Paused files go back in line in batch order.
  resumeBatch(id) {
    this._resumeJobs(this.batchJobs(id).filter((j) => j.status === "paused"));
  }

  retryBatch(id) {
    this._resumeJobs(this.batchJobs(id).filter((j) => j.status === "error"));
  }

  _cancelJob(j) {
    if (!j || FINISHED.has(j.status)) return false;
    delete j.onSchedule;
    const rt = this.runtime.get(j.id);
    if (rt) {
      j.cancelling = true;
      rt.ctrl.abort();
      if (rt.proc) killTree(rt.proc);
    } else {
      j.status = "cancelled";
      j.finished = Date.now();
      this.cleanup(j);
    }
    this._touch(j);
    return true;
  }

  cancelBatch(id) {
    let any = false;
    for (const j of this.batchJobs(id)) {
      if (this._cancelJob(j)) any = true;
    }
    if (any) {
      this.save();
      this.changed();
      this._syncOffline();
    }
  }

  // The files stay in the list as ordinary downloads.
  dismissBatch(id) {
    for (const j of this.batchJobs(id)) {
      delete j.batch;
      delete j.batchIndex;
      delete j.batchAt;
      delete j.batchMode;
      this._touch(j);
    }
    this.save();
    this.changed();
  }

  // Tells main.js once the last file of a batch has ended, so it can send one notification for all of them.
  batchEnded(id) {
    let count = 0;
    let saved = 0;
    let failed = 0;
    for (const j of this.jobs.values()) {
      if (j.batch !== id) continue;
      if (j.status === "queued" || j.status === "scheduled" || j.status === "paused" || j.status === "offline" || ACTIVE.has(j.status)) return;
      count++;
      if (j.status === "done") saved++;
      else if (j.status === "error") failed++;
    }
    if (saved || failed) this.emit("batch-finished", { id, count, saved, failed });
  }

  cancel(id) {
    const j = this.jobs.get(id);
    if (!this._cancelJob(j)) return;
    this.save();
    this.changed();
    this._syncOffline();
  }

  // Takes one id or a list of ids, and saves once.
  remove(ids) {
    let removed = false;
    for (const id of [].concat(ids)) {
      const j = this.jobs.get(id);
      if (!j || this.runtime.has(id)) continue;
      this.jobs.delete(id);
      this._unindexJob(j);
      this.cleanup(j); // a failed job still has its part files for a retry
      removed = true;
    }
    if (removed) this._orderDirty = true;
    this.save();
    this.changed();
    if (removed) this._syncOffline();
  }

  // scope "done" clears finished downloads, "failed" clears failed and cancelled ones, anything else clears both.
  // Returns how many it cleared.
  clearFinished(scope) {
    const match = scope === "done" ? (s) => s === "done" : scope === "failed" ? (s) => s === "error" || s === "cancelled" : (s) => FINISHED.has(s);
    const ids = [...this.jobs.values()].filter((j) => match(j.status)).map((j) => j.id);
    this.remove(ids);
    return ids.length;
  }

  // With resume, downloads that were running come back queued instead of paused.
  async shutdown({ resume = false } = {}) {
    this.stopping = true; // jobs that stop now must not start the next queued one
    clearInterval(this.ticker);
    clearTimeout(this.netTimer);
    this.netTimer = null;
    const running = [...this.runtime.keys()];
    for (const [id, rt] of this.runtime) {
      const j = this.jobs.get(id);
      if (j) j.pausing = true;
      rt.ctrl.abort();
      if (rt.proc) killTree(rt.proc);
    }
    await Promise.allSettled([...this.runtime.values()].map((rt) => rt.done));
    for (const j of this.jobs.values()) {
      if (ACTIVE.has(j.status)) {
        j.status = "paused";
        this._touch(j);
      }
    }
    if (resume) {
      // Files that were running go back to the front of the line, in the order they had.
      const back = running.map((id) => this.jobs.get(id)).filter((j) => j?.status === "paused").sort(byOrder);
      let first = Math.min(0, ...this.queue().map((j) => j.order));
      for (const j of back.reverse()) {
        j.status = "queued";
        j.order = --first;
        this._touch(j);
      }
    }
    this.save();
  }

  // ------------------------------------------------------- offline waiting

  hasOffline() {
    for (const j of this.jobs.values()) if (j.status === "offline") return true;
    return false;
  }

  _isNetFail(j, e) {
    return Boolean(e?.network || network.isNetworkError(e) || (j.kind !== "file" && network.isYtdlpNetworkError(e?.message)));
  }

  _markOffline(j) {
    j.status = "offline";
    j.error = "";
    if (j.mode === "segmented" && j.streams?.length) {
      j.downloaded = j.streams.reduce((n, s) => n + streamBytes(s), 0);
    }
    this.offline = true;
    this._netTries = 0;
    this._startNetWatch();
  }

  _syncOffline(runSchedule = true) {
    const has = this.hasOffline();
    if (has && !this.offline) {
      this.offline = true;
      this._startNetWatch();
    } else if (!has && this.offline) {
      this.offline = false;
      this._netTries = 0;
      clearTimeout(this.netTimer);
      this.netTimer = null;
      if (runSchedule) this.schedule();
    }
  }

  _startNetWatch() {
    if (this.stopping || this.netTimer || !this.offline) return;
    const delay = Math.min(this.netPollMs * 2 ** Math.min(this._netTries, 2), this.netPollMaxMs);
    this.netTimer = setTimeout(() => this._checkReconnect(), delay);
    this.netTimer.unref?.();
  }

  async _checkReconnect() {
    this.netTimer = null;
    if (this.stopping || !this.offline) return;
    if (!this.hasOffline()) {
      this._syncOffline();
      return;
    }
    let online = false;
    try {
      online = await this.checkOnline({ fresh: true });
    } catch {
      online = false;
    }
    if (this.stopping || !this.offline) return;
    if (!online) {
      this._netTries++;
      this._startNetWatch();
      return;
    }
    this._netTries = 0;
    this.offline = false;
    let any = false;
    for (const j of this.jobs.values()) {
      if (j.status !== "offline") continue;
      j.status = "queued";
      j.error = "";
      this._touch(j);
      any = true;
    }
    if (any) {
      this.save();
      this.changed();
      this.schedule();
    }
  }

  // --------------------------------------------------------------- schedule

  // A one-at-a-time batch takes one slot at most. When the line reaches one of its files,
  // the batch starts its own next file, the waiting one with the lowest place in the batch.
  // An all-together batch runs like any other waiting files.
  schedule() {
    if (this.stopping || this.offline) return;
    const max = Math.max(1, this.settings.get().maxActive);
    const serial = (j) => j.batch && j.batchMode !== "all";
    let active = 0;
    const busy = new Set();
    const queued = [];
    const batchFirst = new Map(); // batch id -> queued job with lowest batchIndex
    for (const j of this.jobs.values()) {
      if (ACTIVE.has(j.status)) {
        active++;
        if (serial(j)) busy.add(j.batch);
      } else if (j.status === "queued") {
        queued.push(j);
        if (serial(j)) {
          const cur = batchFirst.get(j.batch);
          if (!cur || j.batchIndex < cur.batchIndex) batchFirst.set(j.batch, j);
        }
      }
    }
    if (active >= max || !queued.length) return;
    queued.sort(byOrder);
    for (const j of queued) {
      if (active >= max) break;
      if (!serial(j)) {
        this.start(j);
        active++;
        continue;
      }
      if (busy.has(j.batch)) continue;
      busy.add(j.batch);
      this.start(batchFirst.get(j.batch));
      active++;
    }
  }

  tick() {
    let changed = false;
    for (const [id, rt] of this.runtime) {
      const j = this.jobs.get(id);
      if (!j || j.status !== "downloading" || j.mode !== "segmented") continue;
      const now = Date.now();
      rt.samples.push([now, rt.bytes]);
      while (rt.samples.length > 2 && now - rt.samples[0][0] > 4000) rt.samples.shift();
      const [t0, b0] = rt.samples[0];
      const speed = now > t0 ? ((rt.bytes - b0) * 1000) / (now - t0) : 0;
      j.speed = speed;
      j.downloaded = j.streams.reduce((n, s) => n + streamBytes(s), 0);
      const left = Math.max(0, (j.expected || 0) - j.downloaded);
      j.eta = speed > 0 && j.expected ? left / speed : null;
      changed = true;
    }
    if (changed) {
      this.changed();
      this.saveSoon();
    }
  }

  start(j) {
    const ctrl = new AbortController();
    const rt = { ctrl, proc: null, bytes: 0, samples: [] };
    this.runtime.set(j.id, rt);
    j.status = "downloading";
    j.error = "";
    j.phase = "";
    j.pausing = false;
    j.cancelling = false;
    this._touch(j);
    this.changed();
    rt.done = this.run(j, rt).finally(() => {
      this.runtime.delete(j.id);
      this._touch(j);
      this._indexJob(j);
      this._syncOffline(false);
      this.save();
      this.changed();
      this.schedule();
      if (j.batch && !this.stopping) this.batchEnded(j.batch);
    });
  }

  // Unfinished files live in Downy's own data folder, so the download folder only holds finished files.
  partsDir() {
    const dir = path.join(this.dataDir, "parts");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  // Older versions kept unfinished files in a hidden .downy-parts folder inside the download folder.
  isPartsDir(dir) {
    return path.basename(dir) === LEGACY_PARTS || path.resolve(dir) === path.resolve(this.dataDir, "parts");
  }

  // Deletes leftover temporary files that no download uses any more, and the old
  // .downy-parts folders once they are empty. That includes folders left behind in
  // download folders the user has since moved away from.
  sweepParts() {
    const dirs = new Set([this.partsDir(), path.join(this.settings.get().downloadDir, LEGACY_PARTS)]);
    const used = new Set();
    const bases = [];
    for (const j of this.jobs.values()) {
      for (const st of j.streams || []) {
        if (!st?.path) continue;
        used.add(path.resolve(st.path).toLowerCase());
        dirs.add(path.dirname(st.path));
      }
      if (j.tempDir) dirs.add(j.tempDir);
      if (j.status !== "done" && j.status !== "cancelled") {
        bases.push(`${j.id}.sub.`, `${j.id}.cover.`, `${j.id}.chapters.`);
        if (j.mode === "ytdlp") bases.push(this.ytdlpBase(j) + ".");
      }
      // A finished file sits one to three folders below the download folder it was saved to.
      let up = j.filepath ? path.dirname(j.filepath) : "";
      for (let i = 0; up && i < 3; i++) {
        dirs.add(path.join(up, LEGACY_PARTS));
        up = path.dirname(up) === up ? "" : path.dirname(up);
      }
    }
    const current = path.resolve(this.partsDir());
    for (const dir of dirs) {
      if (!this.isPartsDir(dir)) continue;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      let left = entries.length;
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (!e.isFile() || used.has(path.resolve(full).toLowerCase()) || bases.some((b) => e.name.startsWith(b))) continue;
        try {
          fs.rmSync(full, { force: true });
          left--;
        } catch {}
      }
      if (!left && path.resolve(dir) !== current) {
        try {
          fs.rmdirSync(dir);
        } catch {}
      }
    }
  }

  // rel is the folder inside the download folder, like "YouTube/1080p", or "Other"
  // for a folder the user picked outside it.
  dirFor(j) {
    const s = this.settings.get();
    if (j.customDir) {
      const rel = path.relative(path.resolve(s.downloadDir), j.customDir);
      const inside = rel && !rel.startsWith("..") && !path.isAbsolute(rel);
      return { abs: j.customDir, rel: inside ? rel.split(path.sep).join("/") : "Other" };
    }
    let rel;
    if (j.kind === "file") rel = FILES_DIR;
    else {
      const root = j.source === "video" ? VIDEOS_DIR : YOUTUBE_DIR;
      rel = s.organize ? `${root}/${j.folder}` : root;
      if (j.sub) rel += `/${j.sub}`;
    }
    return { abs: path.join(s.downloadDir, ...rel.split("/")), rel };
  }

  targetDir(j) {
    const { abs, rel } = this.dirFor(j);
    j.dir = rel;
    fs.mkdirSync(abs, { recursive: true });
    return abs;
  }

  // The extension that goes with a download's format.
  extFor(j) {
    return j.kind === "video" ? "mp4" : j.kind === "mp3" ? "mp3" : j.kind === "file" ? j.ext || "" : "m4a";
  }

  targetName(j) {
    const ext = this.extFor(j);
    if (j.kind !== "file") return `${this.ytdlpBase(j)}.${ext}`;
    if (!j.customName) return safeFileName(j.filename);
    const name = safeFileName(j.customName);
    return ext && !path.extname(name) ? `${name}.${ext}` : name;
  }

  async run(j, rt) {
    try {
      if (j.kind !== "file" && !tools.find("ffmpeg")) throw new Error("ffmpeg was not found. Open Settings in Downy and click Install tools.");
      try {
        if (j.pick && !j.streams.length) await this.resolvePick(j, rt);
        if (j.mode === "ytdlp") await this.runYtdlp(j, rt);
        else await this.runSegmented(j, rt);
        if (j.mode === "segmented") await this.claimPaths((claim) => this.postProcess(j, rt, claim));
        else if (j.kind !== "file") await this.tagYtdlp(j, rt);
      } catch (e) {
        // Awaited here and not in the catch below, which has to read pausing and cancelling and set the status in one go.
        if (space.isFull(e) && !rt.ctrl.signal.aborted) throw await this.fullError(j, e);
        if (!rt.ctrl.signal.aborted && !e.offline && this._isNetFail(j, e) && !(await this.checkOnline())) {
          e.offline = true;
        }
        throw e;
      }
      if (!j.zip) markFromInternet(j.filepath, j.url, j.streams?.[0]?.headers?.Referer); // extract marks each file
      j.status = "done";
      delete j.onSchedule;
      j.downloaded = j.expected = Math.max(j.expected, j.downloaded);
      j.finished = Date.now();
      j.speed = 0;
      j.eta = null;
      this.cleanup(j);
      this.emit("finished", this.public(j));
    } catch (e) {
      j.speed = 0;
      j.eta = null;
      if (j.cancelling) {
        j.status = "cancelled";
        j.finished = Date.now();
        this.cleanup(j);
      } else if (j.pausing || e instanceof AbortError) {
        j.status = j.onSchedule ? "scheduled" : "paused";
      } else if (e.offline) {
        this._markOffline(j);
      } else {
        j.status = "error";
        delete j.onSchedule;
        j.error = e.message || String(e);
        j.finished = Date.now();
        this.emit("failed", this.public(j));
      }
    } finally {
      j.pausing = false;
      j.cancelling = false;
      j.phase = "";
    }
  }

  spaceNeeds(j, estimates) {
    const partsDir = (j.mode === "ytdlp" && j.tempDir) || path.join(this.dataDir, "parts");
    return space.spaceNeeds(j, { partsDir, targetDir: this.dirFor(j).abs, estimates });
  }

  // Refuses a download that can't fit. Files that download at the same time need no count of their own:
  // each one's part file takes its full size when it starts, so the free space already leaves it out.
  async checkSpace(j) {
    const short = await space.findShort(await this.spaceNeeds(j, false), this.freeBytes);
    if (short) throw new Error(space.shortMessage(short));
  }

  // The error for a drive that filled up on the way.
  async fullError(j, cause) {
    const needs = await this.spaceNeeds(j, true);
    const short = await space.findShort(needs, this.freeBytes);
    return new Error(short ? space.shortMessage(short) : space.fullMessage(needs), { cause });
  }

  async refreshUrls(j, route) {
    if (j.kind === "file") {
      throw Object.assign(new Error("The download link stopped working. Start the download again from the website."), { retry: false });
    }
    if (route && !route.primary) {
      let info;
      try {
        ({ info } = await this.cache.get(j.url, { fresh: true, sourceAddress: route.address }));
      } catch (e) {
        if (network.isYtdlpNetworkError(e?.message)) e.network = true;
        throw e;
      }
      for (const st of j.streams) st.links = { ...st.links, [route.address]: freshLink(info, st) };
      return;
    }
    let entry;
    try {
      entry = await this.cache.get(j.url, { fresh: true });
    } catch (e) {
      if (network.isYtdlpNetworkError(e?.message)) e.network = true;
      throw e;
    }
    j.infoFile = entry.file;
    for (const st of j.streams) Object.assign(st, freshLink(entry.info, st));
    this.saveSoon();
  }

  // Cuts each stream that has an index into its init bytes and the bytes of the clip, so only those
  // are downloaded. A stream without an index stays whole. It runs once: a resumed job keeps its plan.
  async planClip(j, rt) {
    if (!j.clip || j.clipPlanned) return;
    let refreshing = null;
    const opts = {
      signal: rt.ctrl.signal,
      refresh: () => (refreshing ??= this.refreshUrls(j).finally(() => (refreshing = null))),
    };
    const plans = await Promise.all(j.streams.map((st) => planStream(st, j.clip, opts)));
    j.streams = j.streams.flatMap((st, i) => (plans[i] ? splitStream(st, plans[i]) : [st]));
    j.clipPlanned = true;
    j.expected = j.streams.reduce((n, s) => n + (s.size || 0), 0);
    this._touch(j);
    this.saveSoon();
  }

  async runSegmented(j, rt) {
    const parts = this.partsDir();
    const cookie = this.cookies.get(j.id);
    if (cookie) for (const st of j.streams) st.headers = { ...st.headers, Cookie: cookie };
    // Links from YouTube expire after a few hours, so a download resumed later needs fresh ones.
    if (j.kind !== "file" && j.streams.some((st) => !streamDone(st) && linkExpired(st.url))) await this.refreshUrls(j);
    await this.planClip(j, rt);
    rt.limiter = new Limiter(j.limit || 0);
    const routes = this.settings.get().allNetworks ? await detectRoutes() : null;
    await this.checkSpace(j);
    if (rt.ctrl.signal.aborted) throw new AbortError();
    const refreshRoute = j.kind === "file" ? undefined : (route) => this.refreshUrls(j, route);
    for (const st of j.streams) {
      if (streamDone(st) && st.path && fs.existsSync(st.path)) continue;
      if (!st.path) st.path = path.join(parts, [j.id, st.role, st.part, st.ext || "bin"].filter(Boolean).join("."));
      if (st.segments && !fs.existsSync(st.path)) st.segments = null; // part file was deleted
      await downloadStream(st, {
        connections: j.connections || this.settings.get().connections,
        signal: rt.ctrl.signal,
        onBytes: (n) => (rt.bytes += n),
        throttle: (n, signal) => {
          if (!rt.limiter.rate && !this.limit.rate) return;
          if (!rt.limiter.rate) return this.limit.take(n, signal);
          if (!this.limit.rate) return rt.limiter.take(n, signal);
          return rt.limiter.take(n, signal).then(() => this.limit.take(n, signal));
        },
        refresh: () => this.refreshUrls(j),
        routes,
        refreshRoute,
        checkOnline: this.checkOnline,
      });
      j.expected = j.streams.reduce((n, s) => n + (s.size || 0), 0);
      this.saveSoon();
    }
    j.downloaded = j.streams.reduce((n, s) => n + streamBytes(s), 0);
  }

  async postProcess(j, rt, claim) {
    if (j.zip) {
      const mark = (f) => markFromInternet(f, j.url, j.streams[0]?.headers?.Referer);
      j.filepath = await zip.extract(j, { dir: this.targetDir(j), signal: rt.ctrl.signal, place: { clean: safeFileName, unique: claim, mark } });
      return;
    }
    const out = claim(path.join(this.targetDir(j), this.targetName(j)));
    if (j.kind === "file") {
      await moveFile(j.streams[0].path, out); // cleanup removes a part file that had to be copied
      j.filepath = out;
      return;
    }
    const subs = j.kind === "video" && j.subtitles?.length ? await this.fetchSubtitles(j, rt) : [];
    const embed = subs.length > 0 && !this.settings.get().subtitleFiles;
    const tagOn = this.settings.get().embedMetadata !== false;
    const ext = this.extFor(j);
    const parts = this.partsDir();
    let cover = "";
    let chaptersFile = "";
    const media = this.mediaInputs(j);
    const inputs = media.flatMap((i) => (j.clip ? ["-ss", String(i.seek), "-i", i.url] : ["-i", i.url]));
    const cut = j.clip ? ["-t", String(j.clip.end - j.clip.start)] : [];
    const meta = metadata.mediaMetaArgs({ title: j.title, url: j.url, artist: j.artist, includeArtist: tagOn && j.kind !== "video" });
    const videoArgs = (container, file, withChapters) => {
      const mux = embed ? subtitles.muxArgs(subs, media.length, container) : { inputs: [], outputs: [] };
      const chapIndex = media.length + (embed ? subs.length : 0);
      const chap = withChapters && chaptersFile ? { inputs: ["-i", chaptersFile], outputs: ["-map_chapters", String(chapIndex)] } : { inputs: [], outputs: [] };
      const maps = media.length === 2 ? ["-map", "0:v:0", "-map", "1:a:0"] : (mux.inputs.length || chap.inputs.length) ? ["-map", "0:v:0", "-map", "0:a:0?"] : [];
      const tail = container === "mp4" ? ["-movflags", "+faststart", file] : [file];
      return [...inputs, ...mux.inputs, ...chap.inputs, ...maps, "-c", "copy", ...mux.outputs, ...chap.outputs, ...cut, ...meta, ...tail];
    };
    const audioArgs = (useCover) => {
      // Without m4a audio the picker falls back to webm (opus), which an .m4a file cannot hold.
      const codec = j.kind === "mp3" ? ["-c:a", "libmp3lame", "-q:a", "0"] : j.streams[0].ext === "m4a" ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "192k"];
      if (useCover && cover) {
        return [...inputs, "-i", cover, "-map", "0:a:0", "-map", "1:v:0", ...codec, ...metadata.coverArgs(ext), ...cut, ...meta, out];
      }
      const id3 = j.kind === "mp3" && tagOn && j.artist ? ["-id3v2_version", "3"] : [];
      return [...inputs, "-vn", ...codec, ...id3, ...cut, ...meta, out];
    };
    // A stopped or failed ffmpeg leaves a broken file behind; claim made sure it is ours.
    try {
      if (tagOn && j.kind === "video" && metadata.canEmbedChapters(ext)) {
        const text = metadata.ffmetadata(metadata.shiftChapters(j.chapters, j.clip));
        if (text) {
          chaptersFile = path.join(parts, `${j.id}.chapters.ffmeta`);
          try {
            await fs.promises.writeFile(chaptersFile, text, "utf8");
          } catch {
            removeQuietly(chaptersFile);
            chaptersFile = "";
          }
        }
      } else if (tagOn && j.kind !== "video" && metadata.canEmbedCover(ext) && j.thumbnail) {
        cover = await metadata.fetchCover(j.thumbnail, parts, j.id, { signal: rt.ctrl.signal, runFfmpeg: (a) => this.ffmpeg(a, j, rt) });
      }
      j.status = j.kind === "video" ? "merging" : "converting";
      j.postProgress = 0;
      this.changed();
      const canRetry = (e) => !rt.ctrl.signal.aborted && !space.isFull(e);
      if (j.kind === "video") {
        let lastErr;
        const runVideo = async (container, file, withChapters) => {
          try {
            await this.ffmpeg(videoArgs(container, file, withChapters), j, rt);
            return true;
          } catch (e) {
            removeQuietly(file);
            if (!canRetry(e)) throw e;
            lastErr = e;
            return false;
          }
        };
        if (await runVideo("mp4", out, !!chaptersFile)) j.filepath = out;
        else if (chaptersFile && await runVideo("mp4", out, false)) j.filepath = out;
        else {
          // Some codec pairs do not fit in MP4. MKV holds anything.
          const mkv = claim(out.replace(/\.mp4$/, ".mkv"));
          if (await runVideo("mkv", mkv, !!chaptersFile)) j.filepath = mkv;
          else if (chaptersFile && await runVideo("mkv", mkv, false)) j.filepath = mkv;
          else throw lastErr;
        }
      } else {
        try {
          await this.ffmpeg(audioArgs(true), j, rt);
        } catch (e) {
          removeQuietly(out);
          if (!cover || !canRetry(e)) throw e;
          await this.ffmpeg(audioArgs(false), j, rt).catch((e2) => {
            removeQuietly(out);
            throw e2;
          });
        }
        j.filepath = out;
      }
      if (subs.length && !embed) {
        const { dir, name } = path.parse(j.filepath);
        for (const s of subs) {
          const lang = cleanName(s.lang) || "und";
          await moveFile(s.file, claim(path.join(dir, `${name}.${lang}${s.auto ? ".auto" : ""}.srt`)));
        }
      }
    } finally {
      for (const s of subs) removeQuietly(s.file);
      removeQuietly(cover);
      removeQuietly(chaptersFile);
    }
  }

  // Adds cover art, artist or shifted chapters to a file yt-dlp already saved.
  // Any non-abort failure leaves the downloaded file untouched and never fails the download.
  async tagYtdlp(j, rt) {
    if (this.settings.get().embedMetadata === false) return;
    const src = j.filepath;
    if (!src || !fs.existsSync(src)) return;
    const ext = path.extname(src).toLowerCase();
    const parts = this.partsDir();
    let cover = "";
    let chaptersFile = "";
    let tmp = "";
    try {
      const replaceWith = async (args) => {
        tmp = path.join(path.dirname(src), `.${j.id}.tagtmp${ext}`);
        try {
          await this.ffmpeg(args(tmp), j, rt);
          const st = await fs.promises.stat(tmp);
          if (st.size <= 0) throw new Error("empty output");
          await renameWithRetry(tmp, src);
          tmp = "";
          return true;
        } catch (e) {
          await unlinkWithRetry(tmp).catch(() => {});
          tmp = "";
          if (rt.ctrl.signal.aborted || e instanceof AbortError) throw new AbortError();
          return false;
        }
      };
      if (j.kind === "video") {
        if (!metadata.canEmbedChapters(ext)) return;
        const text = metadata.ffmetadata(metadata.shiftChapters(j.chapters, j.clip));
        if (!text) return;
        chaptersFile = path.join(parts, `${j.id}.chapters.ffmeta`);
        await fs.promises.writeFile(chaptersFile, text, "utf8");
        j.status = "merging";
        j.postProgress = 0;
        this.changed();
        await replaceWith((out) => metadata.tagVideoArgs(src, out, { chaptersFile, ext }));
      } else {
        if (metadata.canEmbedCover(ext) && j.thumbnail) {
          cover = await metadata.fetchCover(j.thumbnail, parts, j.id, { signal: rt.ctrl.signal, runFfmpeg: (a) => this.ffmpeg(a, j, rt) });
        }
        const artist = j.artist || "";
        if (!cover && !artist) return;
        j.status = "converting";
        j.postProgress = 0;
        this.changed();
        const ok = await replaceWith((out) => metadata.tagAudioArgs(src, out, { cover, artist, ext }));
        if (!ok && cover && artist && !rt.ctrl.signal.aborted) {
          await replaceWith((out) => metadata.tagAudioArgs(src, out, { artist, ext }));
        }
      }
    } catch (e) {
      if (rt.ctrl.signal.aborted || e instanceof AbortError) throw new AbortError();
    } finally {
      if (tmp) await unlinkWithRetry(tmp).catch(() => {});
      removeQuietly(cover);
      removeQuietly(chaptersFile);
    }
  }

  // Each picked track as an .srt in the parts folder, cut to the clip. Subtitle links expire, so
  // they are looked up when needed, and once per job afresh. A track that still fails is left out
  // and named in j.note: the video matters more than its subtitles.
  async fetchSubtitles(j, rt) {
    const parts = this.partsDir();
    let refreshed = false;
    const lookUp = async (id, fresh) => subtitles.tracks((await this.cache.get(j.url, { fresh })).info).find((t) => t.id === id);
    const ready = [];
    const skipped = [];
    for (const [k, s] of j.subtitles.entries()) {
      let raw = "";
      const fetchTrack = async (track) => {
        if (!track) throw new Error("This video no longer lists the track");
        raw = path.join(parts, `${j.id}.sub.${k}.in.${track.ext}`);
        await fetchFile(track.url, raw, rt.ctrl.signal);
      };
      const srt = path.join(parts, `${j.id}.sub.${k}.srt`);
      try {
        try {
          await fetchTrack(await lookUp(s.id, false));
        } catch (e) {
          if (rt.ctrl.signal.aborted || refreshed || (e.status && !STALE_LINK.has(e.status))) throw e;
          refreshed = true;
          await fetchTrack(await lookUp(s.id, true));
        }
        await this.ffmpeg(subtitles.convertArgs(raw, srt, j.clip), j, rt);
        ready.push({ ...s, file: srt });
      } catch {
        removeQuietly(srt);
        if (rt.ctrl.signal.aborted) throw new AbortError();
        skipped.push(s);
      } finally {
        if (raw) removeQuietly(raw);
      }
    }
    j.note = skipped.length ? missedNote(skipped) : "";
    return ready;
  }

  // What ffmpeg reads for each role. A clip's init bytes and clip bytes are two files that its concat
  // protocol reads as one. ffmpeg counts such a file from the start of its first fragment, so the
  // seek is the clip start less the time that fragment starts.
  mediaInputs(j) {
    const roles = [...new Set(j.streams.map((s) => s.role))];
    return roles.map((role) => {
      const parts = j.streams.filter((s) => s.role === role);
      const t0 = parts[parts.length - 1].t0 || 0;
      return {
        url: parts.length > 1 ? `concat:${parts.map((s) => s.path).join("|")}` : parts[0].path,
        seek: j.clip ? Math.max(0, Number((j.clip.start - t0).toFixed(6))) : null,
      };
    });
  }

  ffmpeg(args, j, rt) {
    return new Promise((resolve, reject) => {
      const proc = spawn(tools.find("ffmpeg"), ["-y", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", ...args], { windowsHide: true });
      rt.proc = proc;
      let err = "";
      proc.stdout.on("data", (d) => {
        const m = /out_time_(?:us|ms)=(\d+)/.exec(String(d));
        const length = j.clip ? j.clip.end - j.clip.start : j.duration;
        if (m && length) {
          j.postProgress = Math.min(1, Number(m[1]) / 1e6 / length);
          this.changed();
        }
      });
      proc.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
      proc.on("error", reject);
      proc.on("close", (code) => {
        rt.proc = null;
        if (rt.ctrl.signal.aborted) reject(new AbortError());
        else if (code === 0) resolve();
        else reject(space.toolError(err.trim().split(/\r?\n/).pop() || `ffmpeg failed (${code})`, err));
      });
    });
  }

  // Formats that are not plain HTTP files (HLS or DASH fragments) go through yt-dlp,
  // which also downloads fragments over several connections and resumes .part files.
  async runYtdlp(j, rt) {
    const bin = tools.find("yt-dlp");
    if (!bin) throw new Error("yt-dlp was not found");
    const s = this.settings.get();
    const dir = this.targetDir(j);
    // yt-dlp reads % as the start of a template field, so a literal % is written %%.
    const base = this.ytdlpBase(j).replace(/%/g, "%%");
    // A resumed job keeps the temp folder it started in, where its partial files are.
    if (!j.tempDir || !fs.existsSync(j.tempDir)) j.tempDir = this.partsDir();
    // The stream links in an old info file have expired; get fresh ones, or let yt-dlp read the page.
    let infoFile = fs.existsSync(j.infoFile || "") ? j.infoFile : "";
    if (infoFile && Date.now() - fs.statSync(infoFile).mtimeMs > INFO_TTL) {
      try {
        infoFile = j.infoFile = (await this.cache.get(j.url, { fresh: true })).file;
      } catch {
        infoFile = "";
      }
      if (rt.ctrl.signal.aborted) throw new AbortError();
    }
    const conns = j.connections || s.connections;
    rt.ytConns = conns;
    rt.ytRate = this.ytdlpRate(j, conns);
    // yt-dlp would otherwise load a yt-dlp.conf from the save folder given to -P,
    // where anything that downloads into that folder could have put one.
    const args = [
      "--ignore-config",
      "-f", j.selector, "-P", dir, "-P", `temp:${j.tempDir}`, "-o", `${base}.%(ext)s`,
      "-N", String(conns), "--newline", "--progress", "--no-mtime", "--no-warnings",
      "--ffmpeg-location", tools.find("ffmpeg"),
      "--progress-template",
      "download:DOWNY|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.format_id)s",
      "--print", "after_move:DOWNY_FILE|%(filepath)s",
      ...tools.jsRuntimeArgs(),
    ];
    if (j.kind === "video") args.push("--merge-output-format", "mp4");
    if (j.clip) args.push("--download-sections", `*${j.clip.start}-${j.clip.end}`);
    if (j.kind === "video" && j.subtitles?.length && !j.clip) {
      args.push("--write-subs", "--write-auto-subs", "--sub-langs", j.subtitles.map((t) => t.key).join(","));
      args.push(...(s.subtitleFiles ? ["--convert-subs", "srt"] : ["--embed-subs"]));
    }
    if (j.kind === "mp3") args.push("-x", "--audio-format", "mp3", "--audio-quality", "0");
    if (j.kind === "audio" && j.streams?.[0]?.ext !== "m4a") args.push("-x", "--audio-format", "m4a");
    if (rt.ytRate) args.push("--limit-rate", String(rt.ytRate));
    // The info file is the value of --load-info-json. A page URL goes last, after "--",
    // so yt-dlp reads it as a URL even if it starts with "-".
    if (infoFile) args.push("--load-info-json", infoFile);
    else args.push("--no-playlist", "--", j.url);
    return new Promise((resolve, reject) => {
      const proc = spawn(bin, args, { windowsHide: true, env: CHILD_ENV });
      rt.proc = proc;
      const tail = [];
      let err = "";
      let partDone = 0, partId = null, partBytes = 0, buf = "";
      proc.stdout.on("data", (d) => {
        buf += d;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const line of lines.map((l) => l.trim()).filter(Boolean)) {
          const m = PROGRESS_RE.exec(line);
          if (m) {
            const done = Number(m[1]) || 0;
            // yt-dlp's bytes pass outside the limiter, so they are charged to it and the other downloads make room.
            // The first reading of a part is not charged, since a resumed part starts with the bytes already on disk.
            if (m[6] !== partId) {
              partDone += partBytes;
              partId = m[6];
            } else this.limit.charge(done - partBytes);
            partBytes = done;
            j.downloaded = partDone + done;
            j.speed = Number(m[4]) || 0;
            j.eta = Number(m[5]) || null;
            if (!j.expected) j.expected = Number(m[2]) || Number(m[3]) || 0;
            this.changed();
          } else if (line.startsWith("DOWNY_FILE|")) j.filepath = line.slice(11);
          else if (line.startsWith("[Merger]")) j.status = "merging";
          else if (line.startsWith("[ExtractAudio]")) j.status = "converting";
          else tail.push(line), tail.length > 8 && tail.shift();
        }
      });
      proc.stderr.on("data", (d) => (err = (err + d).slice(-8000)));
      proc.on("error", reject);
      proc.on("close", (code) => {
        rt.proc = null;
        if (rt.ctrl.signal.aborted || j.pausing || j.cancelling) reject(new AbortError());
        else if (rt.respawn && code !== 0) {
          rt.respawn = false;
          this.runYtdlp(j, rt).then(resolve, reject);
        } else if (code === 0) resolve();
        else {
          const lines = err.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const errorMsg = lines.findLast((l) => l.startsWith("ERROR")) || lines.at(-1) || tail.at(-1) || "yt-dlp failed";
          const fullOut = `${tail.join("\n")}\n${err}`;
          const e = space.toolError(errorMsg, fullOut);
          if (network.isYtdlpNetworkError(fullOut, errorMsg)) e.network = true;
          reject(e);
        }
      });
      rt.ctrl.signal.addEventListener("abort", () => killTree(proc), { once: true });
    });
  }

  ytdlpBase(j) {
    // A name typed with the extension (like "clip.mp4") must not end up as "clip.mp4.mp4".
    if (j.customName) return safeName(j.customName.replace(new RegExp(`\\.${this.extFor(j)}$`, "i"), ""));
    // "Title (720p, 1m00s-2m30s)": the quality and the clip, so a clip never shares a name with the whole video.
    const extra = [j.kind === "video" && j.height ? `${j.height}p` : "", j.clip ? clipLabel(j.clip) : ""].filter(Boolean);
    return safeName(j.title) + (extra.length ? ` (${extra.join(", ")})` : "");
  }

  // Deletes a job's temporary files. Only ever touches files in a parts folder.
  cleanup(j) {
    this.cookies.delete(j.id);
    for (const st of j.streams || []) {
      if (st.path && this.isPartsDir(path.dirname(st.path))) removeQuietly(st.path);
      delete st.headers; // they can hold the browser's cookies and are not needed any more
    }
    if (j.subtitles?.length || j.thumbnail || j.chapters?.length) {
      const parts = path.join(this.dataDir, "parts");
      let names = [];
      try {
        names = fs.readdirSync(parts);
      } catch {}
      for (const n of names) {
        if (n.startsWith(`${j.id}.sub.`) || n.startsWith(`${j.id}.cover.`) || n.startsWith(`${j.id}.chapters.`)) removeQuietly(path.join(parts, n));
      }
    }
    if (j.mode !== "ytdlp") return;
    // yt-dlp names its temp files after the output name, so keep those of other unfinished jobs.
    const others = [...this.jobs.values()]
      .filter((o) => o !== j && o.mode === "ytdlp" && !FINISHED.has(o.status))
      .map((o) => this.ytdlpBase(o) + ".");
    const base = this.ytdlpBase(j) + ".";
    // Jobs from older versions did not record their temp folder; it was inside the download folder.
    const dir = j.tempDir || path.join(this.settings.get().downloadDir, LEGACY_PARTS);
    if (!this.isPartsDir(dir)) return;
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {}
    for (const n of names) {
      if (n.startsWith(base) && !others.some((o) => n.startsWith(o))) removeQuietly(path.join(dir, n));
    }
  }
}

module.exports = { Manager, linkKey, cleanName };
