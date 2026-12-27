// The link grabber: the extension sends every link on a page, and this keeps the ones that
// point at files, sorted into types the picker can filter by.
const crypto = require("crypto");
const path = require("path");
const { singleVideoId } = require("./formats");

const MAX_LINKS = 1000;

const TYPES = [
  ["archive", "Archives", "zip rar 7z tar gz tgz bz2 xz zst iso img cab"],
  ["program", "Programs", "exe msi msix appx apk dmg pkg deb rpm appimage jar"],
  ["document", "Documents", "pdf doc docx xls xlsx ppt pptx odt ods odp rtf txt csv md epub mobi azw3 djvu cbz cbr"],
  ["video", "Video", "mp4 mkv webm avi mov wmv flv m4v ts mpg mpeg 3gp"],
  ["audio", "Audio", "mp3 m4a aac flac wav ogg opus wma aiff mid"],
  ["image", "Images", "jpg jpeg png gif webp bmp tif tiff svg avif heic psd jxl"],
];
const TYPE_OF = new Map(TYPES.flatMap(([id, , exts]) => exts.split(" ").map((x) => [x, id])));
const TYPE_IDS = TYPES.map(([id]) => id);
// The type a file name's extension belongs to, or "other".
const typeOf = (name) => TYPE_OF.get(path.extname(name).slice(1).toLowerCase()) || "other";
// Links to these are web pages, not files.
const PAGES = new Set("html htm shtml xhtml php asp aspx jsp cgi pl cfm".split(" "));

const HTTP_START = /^https?:\/\//i;

// Internal helper returning host alongside classified fields to avoid parsing URL twice in parseGrab.
function classifyParsed(raw) {
  if (typeof raw !== "string" || !HTTP_START.test(raw)) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const pn = u.pathname;
  const slash = pn.lastIndexOf("/");
  const seg = slash >= 0 ? pn.slice(slash + 1) : pn;
  if (!seg || seg.indexOf(".") < 0) return null;
  let name;
  if (seg.includes("%")) {
    try {
      name = decodeURIComponent(seg);
    } catch {
      name = seg;
    }
  } else {
    name = seg;
  }
  const ext = path.extname(name).slice(1).toLowerCase();
  // An extension has a letter in it, so "/v1.2" is not a file.
  if (!ext || ext.length > 8 || !/[a-z]/.test(ext) || !/^[a-z0-9]+$/.test(ext) || PAGES.has(ext)) return null;
  u.hash = "";
  const hostname = u.hostname;
  return {
    url: u.href,
    name,
    ext,
    type: TYPE_OF.get(ext) || "other",
    host: hostname.startsWith("www.") ? hostname.slice(4) : hostname,
  };
}

// The name and type of a link to a file, or null for a page, a link with no file name, or another scheme.
function classify(raw) {
  const c = classifyParsed(raw);
  return c ? { url: c.url, name: c.name, ext: c.ext, type: c.type } : null;
}

// page: { url, title }, links: [{ url, text }] as the extension collected them, in page order.
// Returns the listing the picker shows, without cookies.
function parseGrab(page, links) {
  const seen = new Set();
  const entries = [];
  const counts = { archive: 0, program: 0, document: 0, video: 0, audio: 0, image: 0, other: 0 };
  if (Array.isArray(links)) {
    for (let i = 0; i < links.length; i++) {
      if (entries.length >= MAX_LINKS) break;
      const l = links[i];
      const c = classifyParsed(String(l?.url || ""));
      if (!c || seen.has(c.url)) continue;
      seen.add(c.url);
      const text = String(l.text || "").replace(/\s+/g, " ").trim().slice(0, 200);
      counts[c.type]++;
      entries.push({ id: String(entries.length), url: c.url, name: c.name, ext: c.ext, type: c.type, text: text && text !== c.name ? text : "", host: c.host });
    }
  }
  let site = "";
  try {
    const h = new URL(String(page?.url || "")).hostname;
    site = h.startsWith("www.") ? h.slice(4) : h;
  } catch {}
  const types = [];
  for (let i = 0; i < TYPES.length; i++) {
    const [id, label] = TYPES[i];
    if (counts[id]) types.push({ id, label, count: counts[id] });
  }
  if (counts.other) types.push({ id: "other", label: "Other", count: counts.other });
  return {
    id: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
    title: String(page?.title || "").trim().slice(0, 200) || site || "This page",
    page: String(page?.url || ""), site, entries, types,
  };
}

// ----------------------------------------------------------------- pasted links

// A link starts at http:// or https:// unless it sits inside another link's query or path,
// so "?u=https://..." stays one link while "Mirror:https://..." and "1.https://..." still split.
const URL_START = /https?:\/\//gi;
const INSIDE_URL = /[=&?/%]/;
const URL_STOP = /[\s<>"'`。、！？，；：「」『』【】《》〈〉（）]/;
const TRAILING = ".,;:!?*([{。、！？，；：";
const CLOSING = { ")": "(", "]": "[", "}": "{", "）": "（", "」": "「", "』": "『", "】": "【", "》": "《", "〉": "〈" };
const count = (s, c) => s.split(c).length - 1;

// Drops what a sentence, a list or Markdown puts after a link: a full stop, a comma, or a bracket
// that closes one the link never opened.
function trimUrl(u) {
  for (;;) {
    const c = u.slice(-1);
    if (TRAILING.includes(c) || (CLOSING[c] && count(u, c) > count(u, CLOSING[c]))) u = u.slice(0, -1);
    else return u;
  }
}

// Every http and https link in pasted text, in order, once each, without its #part, at most MAX_LINKS.
// Links may be on their own lines, between spaces or commas, in <angle brackets>, Markdown or a list.
function extractUrls(text) {
  const s = typeof text === "string" ? text : "";
  const starts = [];
  for (const m of s.matchAll(URL_START)) {
    if (!m.index || !INSIDE_URL.test(s[m.index - 1])) starts.push(m.index);
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < starts.length && out.length < MAX_LINKS; i++) {
    let raw = s.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : s.length);
    const stop = raw.search(URL_STOP);
    if (stop >= 0) raw = raw.slice(0, stop);
    let u;
    try {
      u = new URL(trimUrl(raw));
    } catch {
      continue;
    }
    if ((u.protocol !== "https:" && u.protocol !== "http:") || !u.hostname) continue;
    u.hash = "";
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    out.push(u.href);
  }
  return out;
}

const bareHost = (h) => (h.startsWith("www.") ? h.slice(4) : h);

// What the paste picker shows for one link: a YouTube video, or any other link, taken as a file.
// A link without a file name or extension stays in, since the user pasted it on purpose.
function pasteEntry(url, id) {
  const u = new URL(url);
  const host = bareHost(u.hostname);
  const videoId = singleVideoId(url);
  if (videoId) {
    return {
      id, kind: "video", url: `https://www.youtube.com/watch?v=${videoId}`, name: `youtube.com/watch?v=${videoId}`, host,
      ext: "yt", videoId, thumbnail: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
    };
  }
  const seg = u.pathname.slice(u.pathname.lastIndexOf("/") + 1);
  let name = seg;
  try {
    name = decodeURIComponent(seg);
  } catch {}
  const ext = path.extname(name).slice(1).toLowerCase();
  return {
    id, kind: "file", url: u.href, name: name || host + (u.pathname === "/" ? "" : u.pathname) + u.search, host,
    ext: ext.length <= 8 && /^[a-z0-9]+$/.test(ext) && /[a-z]/.test(ext) ? ext : "", videoId: "", thumbnail: "",
  };
}

// Pasted text, or a list of links, as the entries the paste picker shows. A video pasted twice in
// different forms, like youtu.be/<id> and watch?v=<id>, shows once.
function parsePaste(input) {
  const text = Array.isArray(input) ? input.filter((x) => typeof x === "string").join("\n") : input;
  const seen = new Set();
  const entries = [];
  for (const url of extractUrls(text)) {
    const e = pasteEntry(url, String(entries.length));
    const key = e.kind === "video" ? `v:${e.videoId}` : e.url;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(e);
  }
  return { entries, hasVideos: entries.some((e) => e.kind === "video"), hasFiles: entries.some((e) => e.kind === "file") };
}

// Runs fn over items with at most `limit` running at once, and keeps each result or error in order.
async function eachLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { ok: true, value: await fn(items[i], i) };
      } catch (e) {
        out[i] = { ok: false, error: e.message || String(e) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

module.exports = { classify, parseGrab, extractUrls, parsePaste, eachLimited, typeOf, TYPE_IDS, MAX_LINKS };
