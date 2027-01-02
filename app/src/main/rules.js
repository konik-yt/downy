// Folder rules: where a file goes instead of Downloads, by its type, its extension or the website it
// comes from. A rule is { by, value, dir }: by "type" with a type id from grab.js, by "ext" with
// extensions like "pdf, tar.gz", or by "site" with a host name that also covers its subdomains.
// The first rule in the list that fits a file wins.
const fs = require("fs");
const path = require("path");
const { TYPE_IDS, typeOf } = require("./grab");

const MAX_RULES = 50;
const DRIVE_WAIT = 2000;

function hostOf(url) {
  try {
    const u = new URL(url);
    // A blob: link has no host of its own, but its origin names the page that made it.
    return (u.hostname || new URL(u.origin).hostname).toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

// Takes what people type or paste: "github.com", "www.github.com", "*.github.com" or a whole link.
function parseSite(text) {
  const raw = String(text ?? "").trim();
  const scheme = raw.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (scheme && !/^https?$/i.test(scheme[1])) throw new Error("Enter a website, such as github.com");
  const bare = raw.replace(/^https?:\/\//i, "").replace(/^\*\./, "");
  let u = null;
  if (bare && !/\s/.test(bare)) {
    try {
      u = new URL(`http://${bare}`);
    } catch {}
  }
  const rawHost = u && !u.username && !u.password ? u.hostname.toLowerCase().replace(/\.$/, "") : "";
  const host = rawHost.replace(/^www\.(?=[^.]+\.)/, "");
  if (!host || host === "www" || host.includes("*")) throw new Error("Enter a website, such as github.com");
  return host;
}

function parseExts(text) {
  const exts = String(text ?? "").toLowerCase().split(/[\s,;]+/).map((x) => x.replace(/^\*?\./, "")).filter(Boolean);
  if (!exts.length || exts.some((x) => !/^[a-z0-9_+-]+(\.[a-z0-9_+-]+)*$/.test(x))) throw new Error("Enter file extensions, such as pdf, epub");
  return [...new Set(exts)].join(", ");
}

// A rule with its value tidied up. Throws a message for the user when it can't work.
function parseRule(raw) {
  const { by, value, dir } = raw && typeof raw === "object" ? raw : {};
  const rule = { by, value: "", dir: "" };
  if (by === "site") rule.value = parseSite(value);
  else if (by === "ext") rule.value = parseExts(value);
  else if (by === "type" && TYPE_IDS.includes(value)) rule.value = value;
  else throw new Error("Pick which files the rule is for");
  const trimmed = typeof dir === "string" ? dir.trim() : "";
  const winOk = process.platform !== "win32" || /^[a-z]:[\\/]/i.test(trimmed) || /^\\\\[^\\/?.\s][^\\/]*\\[^\\/]+/.test(trimmed);
  if (!trimmed || !path.isAbsolute(trimmed) || !winOk) throw new Error("Choose a folder for these files");
  rule.dir = path.resolve(trimmed);
  return rule;
}

function parseRules(list) {
  if (!Array.isArray(list)) throw new Error("Folder rules must be a list");
  if (list.length > MAX_RULES) throw new Error(`Downy keeps up to ${MAX_RULES} folder rules`);
  return list.map(parseRule);
}

// The rules in a settings file, without the ones that make no sense.
function savedRules(list) {
  return (Array.isArray(list) ? list : []).flatMap((r) => {
    try {
      return [parseRule(r)];
    } catch {
      return [];
    }
  }).slice(0, MAX_RULES);
}

function fits(rule, name, hosts) {
  if (rule.by === "site") return hosts.some((h) => h === rule.value || h.endsWith(`.${rule.value}`));
  if (rule.by === "ext") return rule.value.split(", ").some((x) => name.endsWith(`.${x}`));
  return typeOf(name) === rule.value;
}

// The first rule for a file, or null. urls are the links it is known by: the download link, the link
// before a redirect and the page it was clicked on.
function matchRule(rules, { name, urls = [] }) {
  const lower = String(name || "").toLowerCase();
  const hosts = urls.map(hostOf).filter(Boolean);
  return (rules || []).find((r) => fits(r, lower, hosts)) || null;
}

// The folder a rule gives a file, or "" for Downloads. A rule for a drive that isn't connected, or a path
// blocked by a regular file, is left out so the file is still saved. An offline network drive can take
// long to answer, so the wait is short.
async function checkRuleDir(dir) {
  const root = path.parse(dir).root;
  await fs.promises.access(root);
  let cur = dir;
  for (;;) {
    try {
      const st = await fs.promises.stat(cur);
      return st.isDirectory();
    } catch (e) {
      if (e.code === "ENOENT") {
        const parent = path.dirname(cur);
        if (parent === cur) return false;
        cur = parent;
        continue;
      }
      return false;
    }
  }
}

async function ruleDir(rules, file) {
  const rule = matchRule(rules, file);
  if (!rule) return "";
  let timer;
  const there = await Promise.race([
    checkRuleDir(rule.dir).catch(() => false),
    new Promise((resolve) => (timer = setTimeout(resolve, DRIVE_WAIT, false))),
  ]);
  clearTimeout(timer);
  return there ? rule.dir : "";
}

module.exports = { parseRules, savedRules, matchRule, ruleDir, MAX_RULES };
