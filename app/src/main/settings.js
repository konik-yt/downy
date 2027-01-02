const fs = require("fs");
const path = require("path");
const os = require("os");
const { EventEmitter } = require("events");
const { QUALITIES } = require("./formats");
const { parseRules, savedRules } = require("./rules");

const DEFAULTS = {
  downloadDir: path.join(os.homedir(), "Downloads", "Downy"),
  connections: 8, // connections per file
  maxActive: 3, // downloads running at the same time
  allNetworks: false, // spreads each file across every internet connection; off by default since it bypasses a VPN
  limitOn: false, // caps all downloads together at speedLimit
  speedLimit: 5 * 1024 * 1024, // bytes per second, shown when the user turns the limit on
  limitUnit: "MB", // "KB" or "MB", the unit the user picked. Only for display; 1 KB is 1024 bytes
  organize: true, // put files in MP3, M4A, 720p, 1080p ... folders
  folderRules: [], // folders for files by type, extension or website, see rules.js
  subtitleFiles: false, // save subtitles as .srt files beside the video instead of embedding them
  subtitleLangs: [], // languages picked for earlier videos, ticked again on the next one
  embedMetadata: true, // add cover art and artist to audio, and chapters to videos
  lastQuality: "v1080", // quality picked last in the playlist and paste pickers
  showOnStart: true, // bring the window up when the extension starts a download
  closeToTray: true,
  openAtLogin: false,
  notify: true,
  confirm: true, // show the small confirm window before a download from Chrome starts
  warnDuplicates: true, // say so when a link was downloaded before, and ask even with confirm off
  onboarded: false, // the first run asks where to save downloads
  extensionSetup: false, // the Chrome extension step was shown once (also to people updating from 2.0)
  theme: "original",
};

const LIMITS = { connections: [1, 32], maxActive: [1, 10], speedLimit: [1024, 1024 ** 4] };
const LIST_MAX = 20; // entries kept in a list setting
const CHOICES = { theme: ["original", "ice", "rose"], limitUnit: ["KB", "MB"], lastQuality: QUALITIES.map((q) => q.id) };

// Copies the usable values of raw over base. The rest of base stays.
// strict throws when folderRules holds a rule that can't work, so set() leaves settings untouched.
function merge(base, raw, strict = false) {
  const next = { ...base };
  for (const [k, v] of Object.entries(raw || {})) {
    if (!Object.hasOwn(DEFAULTS, k)) continue;
    if (k === "folderRules") {
      next.folderRules = strict ? parseRules(v) : savedRules(v);
    } else if (CHOICES[k]) {
      if (CHOICES[k].includes(v)) next[k] = v;
    } else if (typeof DEFAULTS[k] === "boolean") next[k] = !!v;
    else if (typeof DEFAULTS[k] === "number") {
      const [lo, hi] = LIMITS[k];
      const n = Math.round(parseFloat(v)); // not Number(), which reads null and "" as 0
      if (Number.isFinite(n)) next[k] = Math.min(hi, Math.max(lo, n));
    } else if (Array.isArray(DEFAULTS[k])) {
      // The newest entries are last, so a full list drops the oldest.
      if (Array.isArray(v)) next[k] = v.filter((x) => typeof x === "string").slice(-LIST_MAX);
    } else if (typeof v === "string" && v.trim()) next[k] = v.trim(); // a blank folder would mean wherever Downy runs from
  }
  return next;
}

class Settings extends EventEmitter {
  constructor(dir) {
    super();
    this.file = path.join(dir, "settings.json");
    let saved = {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        // Settings saved by a version without the welcome screen belong to someone already set up.
        saved = { onboarded: true, ...raw };
      }
    } catch {}
    // Keys this version doesn't know stay in the file, for a newer Downy.
    this.values = merge({ ...saved, ...DEFAULTS }, saved);
  }

  get() {
    return this.values;
  }

  set(patch) {
    const next = merge(this.values, patch, true);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(next, null, 2));
    this.values = next;
    this.emit("change", next);
    return next;
  }
}

module.exports = { Settings, LIMITS };
