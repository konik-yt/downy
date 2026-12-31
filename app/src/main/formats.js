// Reads video info with yt-dlp and turns it into the list of formats Downy offers.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const tools = require("./tools");

const TTL = 60 * 60 * 1000; // stream URLs stay valid for several hours; one hour is safe.
const COOKIE_KEEP = 24 * TTL;
const EXTRACT_TIMEOUT = 2 * 60 * 1000;
const JAR_LIFE = 2 * EXTRACT_TIMEOUT; // no yt-dlp still reads a cookie file older than this.
const YOUTUBE_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;
const YOUTU_BE_HOST = /(^|\.)youtu\.be$/i;
const YOUTUBE_COM_HOST = /(^|\.)youtube\.com$/i;
const HTTP_START = /^https?:\/\//i;
const CHILD_ENV = { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" };

function parseHttpUrl(url) {
  if (typeof url !== "string" || !HTTP_START.test(url)) return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isYoutubeUrl(url) {
  const u = parseHttpUrl(url);
  return !!u && YOUTUBE_HOSTS.test(u.hostname);
}

// Video pages on any site go to yt-dlp, which says whether it knows the site.
function isHttpUrl(url) {
  return !!parseHttpUrl(url);
}

// The id of a link to one video: /watch?v=, youtu.be/<id>, /shorts/<id>, /live/<id> or /embed/<id>.
// Empty for anything else, such as youtu.be/playlist and /embed/videoseries, which name a playlist.
function singleVideoId(url) {
  const u = parseHttpUrl(url);
  if (!u || !YOUTUBE_HOSTS.test(u.hostname)) return "";
  const parts = u.pathname.split("/").filter(Boolean);
  let id = "";
  if (parts[0] === "watch") id = u.searchParams.get("v") || "";
  else if (parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") id = parts[1] || "";
  else if (YOUTU_BE_HOST.test(u.hostname)) id = parts[0] || "";
  return /^(?!(playlist|videoseries|live_stream)$)[\w-]+$/.test(id) ? id : "";
}

const isSingleVideo = (url) => !!singleVideoId(url);

const CHANNEL_TABS = new Set(["videos", "shorts", "streams"]);

// The canonical link to a playlist or to one listable tab of a channel, or null when the link names neither.
// A link to a video inside a playlist also names the playlist.
function playlistUrl(url) {
  const u = parseHttpUrl(url);
  if (!u || !YOUTUBE_HOSTS.test(u.hostname)) return null;
  const list = u.searchParams.get("list");
  if (list && /^[\w-]+$/.test(list)) return `https://www.youtube.com/playlist?list=${list}`;
  if (!YOUTUBE_COM_HOST.test(u.hostname)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  let base;
  if (/^@[\w.%-]+$/.test(parts[0] || "")) base = parts.splice(0, 1);
  else if ((parts[0] === "channel" || parts[0] === "c" || parts[0] === "user") && /^[\w.%-]+$/.test(parts[1] || "")) base = parts.splice(0, 2);
  else return null;
  if (parts.length > 1 || (parts.length && !CHANNEL_TABS.has(parts[0]))) return null;
  return `https://www.youtube.com/${base.join("/")}/${parts[0] || "videos"}`;
}

const HIDDEN_TITLE = /^\[(private|deleted) video\]$/i;

// Turns the JSON of `yt-dlp --flat-playlist -J` into the videos Downy can offer.
// Nested playlists, private and deleted videos, and the repeats of a mix are left out.
function parseListing(json) {
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  const seen = new Set();
  const entries = [];
  for (const e of Array.isArray(json?.entries) ? json.entries : []) {
    const id = text(e?.id);
    if (!/^[\w-]{6,}$/.test(id) || seen.has(id)) continue;
    if (e.ie_key ? e.ie_key !== "Youtube" : singleVideoId(e.url) !== id) continue;
    const title = text(e.title);
    if (HIDDEN_TITLE.test(title)) continue;
    seen.add(id);
    entries.push({
      id,
      url: `https://www.youtube.com/watch?v=${id}`,
      title: title || id,
      duration: Number(e.duration) > 0 ? Math.round(Number(e.duration)) : 0,
      thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
    });
  }
  const id = text(json?.id);
  return { id, title: text(json?.title) || id || "Playlist", url: text(json?.webpage_url), channel: text(json?.channel) || text(json?.uploader), entries };
}

// The option a playlist's quality choice means for one video: the same audio option, or the tallest
// video option that is not above the choice (the lowest one when all are). Null when nothing fits.
function pickOption(options, qualityId) {
  const q = quality(qualityId);
  if (!q) return null;
  if (q.kind !== "video") return options.find((o) => o.id === q.id) || null;
  const sized = options.filter((o) => o.kind === "video" && o.height);
  if (!sized.length) return options.find((o) => o.id === "best") || null;
  const fits = sized.filter((o) => o.height <= q.height);
  return fits.length
    ? fits.reduce((a, o) => (o.height > a.height ? o : a))
    : sized.reduce((a, o) => (o.height < a.height ? o : a));
}

function humanSize(n) {
  if (!n) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return (i < 2 ? n.toFixed(0) : n.toFixed(1)) + " " + units[i];
}

const fmtSize = (f) => Math.round(f.filesize || f.filesize_approx || 0);
const isHttp = (f) => {
  const p = f.protocol;
  return !p || p === "https" || p === "http";
};

function audioScore(f) {
  const note = (f.format_note || "").toLowerCase();
  const notDrc = String(f.format_id).includes("drc") ? 0 : 1;
  const orig = note.includes("original") || note.includes("default") ? 1 : 0;
  const langPref = f.language_preference || 0;
  const http = isHttp(f) ? 1 : 0;
  const abr = f.abr || 0;
  return { notDrc, orig, langPref, http, abr };
}

function betterAudio(a, b) {
  if (a.notDrc !== b.notDrc) return a.notDrc > b.notDrc;
  if (a.orig !== b.orig) return a.orig > b.orig;
  if (a.langPref !== b.langPref) return a.langPref > b.langPref;
  if (a.http !== b.http) return a.http > b.http;
  return a.abr > b.abr;
}

function videoScore(f) {
  return {
    http: isHttp(f) ? 1 : 0,
    avc: typeof f.vcodec === "string" && f.vcodec.startsWith("avc1") ? 1 : 0,
    mp4: f.ext === "mp4" ? 1 : 0,
    fps: f.fps || 0,
    tbr: f.tbr || 0,
  };
}

function betterVideo(a, b) {
  if (a.http !== b.http) return a.http > b.http;
  if (a.avc !== b.avc) return a.avc > b.avc;
  if (a.mp4 !== b.mp4) return a.mp4 > b.mp4;
  if (a.fps !== b.fps) return a.fps > b.fps;
  return a.tbr > b.tbr;
}

function stream(role, f) {
  return {
    role,
    formatId: String(f.format_id),
    ext: f.ext,
    protocol: f.protocol || "https",
    url: f.url,
    headers: f.http_headers || {},
    size: fmtSize(f),
    ...(!f.filesize && f.filesize_approx ? { approx: true } : {}), // size is the site's estimate
  };
}

// The label of a video option, such as "MP4 file, quality 1080p 60fps HD".
function videoLabel(height, fps = 0) {
  const tag = height >= 2160 ? " 4K" : height >= 1440 ? " 2K" : height >= 720 ? " HD" : "";
  return `MP4 file, quality ${height}p${fps > 30 ? ` ${Math.round(fps)}fps` : ""}${tag}`;
}

// The choices the single picker offers on YouTube. A playlist picks one of them for every
// video, and resolves it to the video's own formats with pickOption() when the file starts.
const QUALITIES = Object.freeze([
  ...[2160, 1440, 1080, 720, 480, 360, 240, 144].map((height) => ({ id: `v${height}`, kind: "video", height, label: videoLabel(height), folder: `${height}p` })),
  { id: "m4a", kind: "audio", label: "M4A audio only", folder: "M4A" },
  { id: "mp3", kind: "mp3", label: "MP3 audio only", folder: "MP3" },
].map((q) => Object.freeze(q)));

const QUALITY_MAP = new Map(QUALITIES.map((q) => [q.id, q]));
const quality = (id) => QUALITY_MAP.get(id) || null;

const publicQualities = () => QUALITIES.map(({ id, kind, label, folder }) => ({ id, kind, label, folder }));

function buildOptions(info) {
  const formats = info.formats || [];
  let bestM4a = null;
  let bestM4aScore = null;
  let bestFallbackAudio = null;
  let bestFallbackScore = null;
  const videoByH = new Map(); // height -> { f, score }
  const combinedByH = new Map(); // height -> f (highest tbr)
  const heightSet = new Set();
  let hasAnyVideo = false;

  for (let i = 0; i < formats.length; i++) {
    const f = formats[i];
    const hasV = f.vcodec && f.vcodec !== "none";
    const hasA = f.acodec && f.acodec !== "none";
    if (f.vcodec !== "none" && f.ext !== "mhtml") hasAnyVideo = true;
    if (f.vcodec === "none" && hasA) {
      const sc = audioScore(f);
      if (f.ext === "m4a" && sc.http) {
        if (!bestM4a || betterAudio(sc, bestM4aScore)) {
          bestM4a = f;
          bestM4aScore = sc;
        }
      }
      if (!bestFallbackAudio || betterAudio(sc, bestFallbackScore)) {
        bestFallbackAudio = f;
        bestFallbackScore = sc;
      }
      continue;
    }
    if (f.height && hasV && f.ext !== "mhtml") {
      const h = f.height;
      heightSet.add(h);
      if (!hasA) {
        const sc = videoScore(f);
        const cur = videoByH.get(h);
        if (!cur || betterVideo(sc, cur.score)) videoByH.set(h, { f, score: sc });
      } else {
        const cur = combinedByH.get(h);
        if (!cur || (f.tbr || 0) > (cur.tbr || 0)) combinedByH.set(h, f);
      }
    }
  }

  const audio = bestM4a || bestFallbackAudio;
  const audioStream = audio ? stream("audio", audio) : null;
  const heights = [...heightSet].sort((a, b) => b - a);
  const options = [];

  for (let i = 0; i < heights.length; i++) {
    const h = heights[i];
    let video = videoByH.get(h)?.f || null;
    let streams;
    if (video && (audio || !combinedByH.size)) {
      streams = audio ? [stream("video", video), { ...audioStream }] : [stream("video", video)];
    } else {
      // Old videos may only have a combined stream at this height.
      video = combinedByH.get(h) || null;
      if (!video) continue;
      streams = [stream("combined", video)];
    }
    const size = streams.length === 2 ? streams[0].size + streams[1].size : streams[0].size;
    options.push({
      id: `v${h}`,
      kind: "video",
      label: videoLabel(h, video.fps || 0),
      folder: `${h}p`,
      height: h,
      size,
      sizeText: humanSize(size),
      streams,
    });
  }

  // Some sites list formats without a height. yt-dlp picks the best one itself.
  if (!options.length && hasAnyVideo) {
    options.push({ id: "best", kind: "video", label: "MP4 file, best quality", folder: "Best", height: null, size: 0, sizeText: "", streams: [], selector: "bv*+ba/b" });
  }

  if (audio) {
    const size = audioStream.size;
    const sizeText = humanSize(size);
    for (const id of ["m4a", "mp3"]) {
      const { kind, label, folder } = QUALITY_MAP.get(id);
      options.push({ id, kind, label, folder, size, sizeText, streams: [{ ...audioStream }] });
    }
  }
  return options;
}

// YouTube's storyboard: sheets of small frames, one frame every few seconds, which the trimmer
// shows as a filmstrip. The biggest frames up to 320 px wide, or null when the site has none.
function storyboard(info) {
  const boards = (info.formats || []).filter((f) => f.format_note === "storyboard" && f.rows > 0 && f.columns > 0 && f.fps > 0
    && f.width > 0 && f.height > 0 && f.fragments?.length && f.fragments.every((x) => /^https:/.test(x.url || "")));
  const fit = boards.filter((f) => f.width <= 320);
  const best = (fit.length ? fit : boards).reduce((a, f) => (!a || (fit.length ? f.width > a.width : f.width < a.width) ? f : a), null);
  if (!best) return null;
  const perSheet = best.rows * best.columns;
  const count = Math.min(best.fragments.length * perSheet, Math.ceil((info.duration || 0) * best.fps) || best.fragments.length * perSheet);
  return { width: best.width, height: best.height, rows: best.rows, cols: best.columns, fps: best.fps, count, sheets: best.fragments.map((x) => x.url) };
}

function publicOptions(options) {
  return options.map(({ id, kind, label, size, sizeText, folder }) => ({ id, kind, label, size, sizeText, folder }));
}

// Cookies from the extension, as chrome.cookies gives them, in the Netscape file format yt-dlp reads.
function cookieFile(list) {
  const lines = ["# Netscape HTTP Cookie File"];
  for (const c of list) {
    if (!c || !c.name || !c.domain) continue;
    const clean = (v) => String(v ?? "").replace(/[\t\r\n]/g, "");
    const domain = c.hostOnly ? c.domain.replace(/^\./, "") : "." + c.domain.replace(/^\./, "");
    lines.push([clean(domain), c.hostOnly ? "FALSE" : "TRUE", clean(c.path || "/"), c.secure ? "TRUE" : "FALSE",
      Math.round(Number(c.expirationDate) || 0), clean(c.name), clean(c.value)].join("\t"));
  }
  return lines.join("\n") + "\n";
}

class InfoCache {
  constructor(dir) {
    this.dir = dir;
    this.entries = new Map();
    this.pending = new Map();
    this.listings = new Map(); // url -> { at, listing }
    this.pendingListings = new Map();
    // Page cookies the extension sent, kept in memory only, for when stream links need refreshing.
    this.cookies = new Map(); // url -> { list, used, timer }
    fs.mkdirSync(dir, { recursive: true });
  }

  async get(url, { fresh = false, cookies, sourceAddress } = {}) {
    if (!isHttpUrl(url)) throw new Error("Downy can only read http and https pages");
    for (const [key, e] of this.entries) if (Date.now() - e.at >= TTL) this.entries.delete(key);
    const list = this.keepCookies(url, cookies);
    const key = sourceAddress ? `${url} via ${sourceAddress}` : url;
    const hit = this.entries.get(key);
    if (!fresh && hit) return hit;
    if (this.pending.has(key)) return this.pending.get(key);
    const job = this.extract(url, list, sourceAddress).then(async (info) => {
      // A new name each time, since a running yt-dlp may be reading the last file. The video id
      // is not in it, because it comes from the site and could hold "..\".
      const name = crypto.randomBytes(16).toString("hex");
      const file = path.join(this.dir, `${name}.info.json`);
      await fs.promises.writeFile(file, JSON.stringify(info));
      const entry = { at: Date.now(), info, file };
      this.entries.set(key, entry);
      return entry;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, job);
    return job;
  }

  // The extension sends cookies for every video the mouse rests on, so they are forgotten after an hour.
  // Downy itself reads a page without sending any, for a download, and that keeps them for a day.
  keepCookies(url, sent) {
    const kept = this.cookies.get(url);
    const given = Array.isArray(sent) && sent.length > 0 && !isYoutubeUrl(url);
    if (!given && !kept) return undefined;
    clearTimeout(kept?.timer);
    // An empty list comes from a tab without cookies, such as an incognito one, so older ones must not be used for it.
    if (!given && Array.isArray(sent)) {
      this.cookies.delete(url);
      return undefined;
    }
    const list = given ? sent : kept.list;
    const used = !given || !!kept?.used;
    const timer = setTimeout(() => this.cookies.delete(url), used ? COOKIE_KEEP : TTL);
    timer.unref();
    this.cookies.set(url, { list, used, timer });
    return list;
  }

  // The videos of a playlist or channel tab, from one `--flat-playlist` run. Kept in memory only, so
  // the picker's download call finds it again without asking yt-dlp twice. `fresh` reads it again.
  async listing(url, { fresh = false } = {}) {
    if (!isHttpUrl(url)) throw new Error("Downy can only read http and https pages");
    for (const [key, e] of this.listings) if (Date.now() - e.at >= TTL) this.listings.delete(key);
    const hit = this.listings.get(url);
    if (!fresh && hit) return hit.listing;
    if (this.pendingListings.has(url)) return this.pendingListings.get(url);
    const job = this.extract(url, undefined, undefined, true).then((json) => {
      const listing = parseListing(json);
      this.listings.set(url, { at: Date.now(), listing });
      return listing;
    }).finally(() => this.pendingListings.delete(url));
    this.pendingListings.set(url, job);
    return job;
  }

  // Deletes info files older than the TTL that no download in `keep` (a Set of paths) still needs, and
  // cookie files left behind when Downy closed while yt-dlp ran. That yt-dlp may still be running, and
  // it writes the file again when it ends, so a recent one is deleted once yt-dlp's time is up.
  prune(keep) {
    let names = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {}
    for (const name of names) {
      const file = path.join(this.dir, name);
      try {
        const age = Date.now() - fs.statSync(file).mtimeMs;
        if (/^cookies-.*\.txt$/.test(name)) {
          if (age > JAR_LIFE) fs.rmSync(file, { force: true });
          else setTimeout(() => fs.rm(file, { force: true }, () => {}), JAR_LIFE).unref();
        } else if (name.endsWith(".info.json") && age > TTL && !keep.has(path.resolve(file))) fs.rmSync(file, { force: true });
      } catch {}
    }
  }

  // With `flat`, yt-dlp lists a playlist without opening each video, and a long channel gets more time.
  extract(url, cookies, sourceAddress, flat = false) {
    const bin = tools.find("yt-dlp");
    if (!bin) return Promise.reject(new Error("yt-dlp was not found. Open Settings in Downy and click Install tools."));
    if (!isHttpUrl(url)) return Promise.reject(new Error("Downy can only read http and https pages"));
    // Without the generic extractor, a site yt-dlp has no extractor for fails at once
    // with "Unsupported URL" instead of yt-dlp searching the page for any video.
    // yt-dlp would otherwise load a yt-dlp.conf from the current folder or the user's profile.
    const args = ["--ignore-config", "-J", flat ? "--flat-playlist" : "--no-playlist", "--no-warnings", "--ies", "default,-generic", ...tools.jsRuntimeArgs()];
    // Sites like Reddit and Vimeo only answer signed-in users. The file is deleted once yt-dlp is done.
    let jar = null;
    if (cookies?.length) {
      jar = path.join(this.dir, `cookies-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
      fs.writeFileSync(jar, cookieFile(cookies), { mode: 0o600 });
      args.push("--cookies", jar);
    }
    if (sourceAddress) args.push("--source-address", sourceAddress);
    // After "--" yt-dlp reads the URL as a URL even if it starts with "-".
    args.push("--", url);
    const done = () => jar && fs.rm(jar, { force: true }, () => {});
    return new Promise((resolve, reject) => {
      execFile(bin, args, { windowsHide: true, maxBuffer: 256 * 1024 * 1024, timeout: flat ? 300000 : EXTRACT_TIMEOUT, env: CHILD_ENV },
        (err, stdout, stderr) => {
          done();
          if (err) {
            const lines = String(stderr || err.message).trim().split(/\r?\n/);
            return reject(new Error(lines[lines.length - 1] || "yt-dlp failed"));
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(new Error("yt-dlp returned unreadable output"));
          }
        });
    });
  }
}

module.exports = {
  isYoutubeUrl, isHttpUrl, singleVideoId, isSingleVideo, playlistUrl, parseListing, QUALITIES, quality, publicQualities, pickOption,
  humanSize, buildOptions, publicOptions, storyboard, cookieFile, InfoCache, TTL, CHILD_ENV,
};
