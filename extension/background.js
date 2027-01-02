// Relays requests from the YouTube page to the Downy desktop app on this PC, and
// hands normal Chrome downloads to Downy. Requests go from here (not the page)
// so the app sees the extension origin.
const BASE = "http://127.0.0.1:9614";
// Sent with every request so Downy can tell which version of the extension is connected.
const VERSION = chrome.runtime.getManifest().version;

// Downy writes token.json into the folder Chrome loads this extension from, and
// the app answers only requests that carry it. Read again after a 401, in case
// Downy wrote a new one.
let token = null;
async function readToken() {
  try {
    const res = await fetch(chrome.runtime.getURL("token.json"), { cache: "no-store" });
    return (await res.json()).token || "";
  } catch {
    return "";
  }
}

async function call(path, body, retry = true) {
  if (token === null) token = await readToken();
  let res;
  try {
    const headers = { "X-Downy-Token": token };
    const sep = path.includes("?") ? "&" : "?";
    res = await fetch(`${BASE}${path}${sep}ext=${encodeURIComponent(VERSION)}`, body === undefined ? { headers } : {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    const err = new Error("Downy is not running. Open the Downy app from the Start menu, then try again.");
    err.offline = true;
    throw err;
  }
  noteBundled(res.headers.get("X-Downy-Extension"));
  if (res.status === 401 && retry) {
    token = null;
    return call(path, body, false);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Downy error ${res.status}`);
  return data;
}

// ------------------------------------------------------- Updating itself

// Each Downy update copies the new extension into the folder Chrome loads it from,
// but Chrome keeps running the old code until the extension reloads. Downy sends the
// version it bundles with every answer, and when that differs from this one the
// extension reloads itself once nothing is in flight. Reloading makes Chrome read the
// folder again. reloadedFor allows one reload per version, so a copy that failed and
// left the old files in place can't start a reload loop.
let bundled = null;
let busy = 0;
let reloadTimer = null;

function noteBundled(v) {
  if (!v || !/^\d+(\.\d+){0,3}$/.test(v)) return;
  bundled = v;
  maybeReload();
}

function maybeReload() {
  if (!bundled || bundled === VERSION || busy || reloadTimer) return;
  // The wait lets the answer that brought the version reach the page first.
  reloadTimer = setTimeout(async () => {
    reloadTimer = null;
    if (busy || bundled === VERSION) return;
    const { reloadedFor } = await chrome.storage.local.get("reloadedFor");
    if (reloadedFor === bundled) return;
    await chrome.storage.local.set({ reloadedFor: bundled });
    // Work that began during these storage calls comes first. track() tries again after it.
    if (busy) return chrome.storage.local.remove("reloadedFor");
    chrome.runtime.reload();
  }, 1000);
}

// Counts work in progress, such as a download being handed over, so a reload never cuts one off.
async function track(promise) {
  busy++;
  try {
    return await promise;
  } finally {
    busy--;
    maybeReload();
  }
}

async function handle(msg, sender) {
  switch (msg.type) {
    case "status": return call("/api/status");
    case "formats": return call("/api/formats", { url: msg.url, cookies: await pageCookies(msg.url, await incognitoStore(sender.tab?.incognito)) });
    case "download": return call("/api/download", { url: msg.url, option: msg.option });
    case "list": {
      const qs = msg.id ? `?id=${encodeURIComponent(msg.id)}` : msg.limit ? `?limit=${encodeURIComponent(msg.limit)}` : "";
      return call(`/api/downloads${qs}`);
    }
    case "prompt": return call("/api/prompt", { id: msg.id });
    case "cancel": return call("/api/cancel", { id: msg.id });
    case "pause": return call("/api/pause", { id: msg.id });
    case "resume": return call("/api/resume", { id: msg.id });
    case "open": return call("/api/open", { id: msg.id });
    case "manager": return call("/api/show", {});
    case "playlist": return call("/api/playlist", { url: msg.url });
    case "grab": return grab(msg.tabId);
  }
  throw new Error("Unknown request");
}

// Sites like Reddit and Vimeo only show videos to signed-in users, so yt-dlp gets
// the site's cookies. Not for YouTube, where yt-dlp warns that cookies can get an
// account flagged. A player on a subdomain (player.vimeo.com) gets its parent site's cookies.
async function pageCookies(url, storeId) {
  if (storeId === null) return [];
  let host;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return [];
  }
  if (/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(host)) return [];
  const labels = host.split(".");
  const parent = labels.slice(1).join(".");
  // Skip short second-level labels like the "co" in bbc.co.uk, so it never asks for all of co.uk,
  // and hosting where each subdomain belongs to someone else.
  const shared = SHARED_HOSTS.some((s) => parent === s || parent.endsWith("." + s));
  const withParent = labels.length >= 3 && labels[1].length > 3 && !shared;
  try {
    const lists = await Promise.all([
      chrome.cookies.getAll({ url, storeId }),
      withParent ? chrome.cookies.getAll({ domain: parent, storeId }) : [],
    ]);
    const seen = new Set();
    const out = [];
    for (const { domain, hostOnly, path, secure, expirationDate, name, value } of lists.flat()) {
      const key = `${domain}\t${path}\t${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ domain, hostOnly, path, secure, expirationDate, name, value });
    }
    return out;
  } catch {
    return [];
  }
}

// Sites where anyone can get a subdomain, so a page there never gets the cookies of the whole site.
const SHARED_HOSTS = [
  "github.io", "gitlab.io", "pages.dev", "vercel.app", "netlify.app", "herokuapp.com", "web.app",
  "firebaseapp.com", "blogspot.com", "wordpress.com", "amazonaws.com", "cloudfront.net",
  "azurewebsites.net", "workers.dev", "glitch.me", "repl.co", "onrender.com", "fly.dev", "appspot.com",
];

// ------------------------------------------------------- Link grabber

// Runs inside the page, in every frame. Returns the links that end in a file name, like
// /files/setup.exe, plus the sources of video and audio elements. Downy sorts them by type.
function collectLinks() {
  const fileLike = /\.[a-z0-9]*[a-z][a-z0-9]*$/i;
  const pageLike = /\.(s?html?|xhtml|php|aspx?|jsp|cgi|pl|cfm)$/i;
  const out = [];
  const add = (url, text) => {
    try {
      const u = new URL(String(url), location.href);
      if (/^https?:$/.test(u.protocol) && fileLike.test(u.pathname) && !pageLike.test(u.pathname)) {
        out.push({ url: u.href, text: String(text || "").trim().slice(0, 200) });
      }
    } catch {}
  };
  for (const a of document.querySelectorAll("a[href]")) add(a.href, a.textContent || a.title || a.getAttribute("download"));
  for (const m of document.querySelectorAll("video[src], audio[src], video source[src], audio source[src]")) add(m.src, "");
  return out.slice(0, 2000);
}

// Sends the links of a tab to Downy, which opens its picker. Each site the links point at gets its
// cookies, so files behind a sign-in work. Frames Chrome won't open are skipped.
async function grab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:/i.test(tab.url || "")) throw new Error("Downy can only grab links from web pages.");
  let frames;
  try {
    frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: collectLinks });
  } catch {
    frames = await chrome.scripting.executeScript({ target: { tabId }, func: collectLinks });
  }
  const links = frames.flatMap((f) => f.result || []);
  if (!links.length) throw new Error("This page has no links to files.");
  const origins = [...new Set(links.map((l) => new URL(l.url).origin))].slice(0, 50);
  const cookies = {};
  const storeId = await incognitoStore(tab.incognito);
  const headers = await Promise.all(origins.map((origin) => cookieHeader(origin + "/", storeId)));
  for (let i = 0; i < origins.length; i++) {
    if (headers[i]) cookies[origins[i]] = headers[i];
  }
  return call("/api/grab", { page: { url: tab.url, title: tab.title || "" }, links, cookies, userAgent: navigator.userAgent });
}

// ------------------------------------------------------- Chrome downloads

// The "Catch Chrome downloads" setting, read once and then kept in step with the popup,
// so a worker that is already awake checks it without waiting on storage.
let catchSetting = null;

async function catching() {
  if (catchSetting === null) {
    const { catchDownloads = true } = await chrome.storage.local.get("catchDownloads");
    if (catchSetting === null) catchSetting = catchDownloads;
  }
  return catchSetting;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.catchDownloads) catchSetting = changes.catchDownloads.newValue ?? true;
});

const baseName = (p) => String(p || "").split(/[\\/]/).pop();

// Strips base64 payloads from data: URLs and caps length so /api/import stays well under the 1 MB body limit.
function safeUrl(url, mime) {
  const s = String(url || "");
  if (/^data:/i.test(s)) {
    const head = s.slice(5).split(/[;,]/)[0].trim();
    return `data:${head || String(mime || "").trim()}`.slice(0, 200);
  }
  return s.slice(0, 2048);
}

// An incognito download or tab needs the cookies of the incognito store. Chrome lists that store
// only when the extension may run in incognito. Without it the answer is null, so no
// cookies go out rather than the wrong ones.
async function incognitoStore(incognito) {
  if (!incognito) return undefined;
  try {
    const stores = await chrome.cookies.getAllCookieStores();
    return stores.find((s) => s.id !== "0")?.id ?? null;
  } catch {
    return null;
  }
}

async function cookieHeader(url, storeId) {
  if (storeId === null) return "";
  try {
    const list = await chrome.cookies.getAll(storeId ? { url, storeId } : { url });
    return list.map((c) => `${c.name}=${c.value}`).join("; ");
  } catch {
    return "";
  }
}

// Downloads Chrome finishes by itself and then hands to Downy, keyed by download id.
// Session storage outlives a sleeping service worker.
const watchKey = (id) => `watch:${id}`;
const watch = (id, meta) => chrome.storage.session.set({ [watchKey(id)]: meta });

// Removes the download from the watched list and returns what was saved for it, if anything.
async function unwatch(id) {
  const key = watchKey(id);
  const meta = (await chrome.storage.session.get(key))[key];
  if (meta) await chrome.storage.session.remove(key);
  return meta;
}

async function fileRequest({ url, filename = "", referrer = "", mime = "", incognito = false, fallbackUrl = "" }) {
  const storeId = await incognitoStore(incognito);
  const redirected = fallbackUrl && fallbackUrl !== url;
  const [cookies, fallbackCookies] = await Promise.all([
    cookieHeader(url, storeId),
    redirected ? cookieHeader(fallbackUrl, storeId) : "",
  ]);
  const body = {
    url,
    filename,
    referrer,
    mime,
    cookies,
    userAgent: navigator.userAgent,
    acceptLanguage: navigator.languages?.join(",") || navigator.language || "",
  };
  if (redirected) Object.assign(body, { fallbackUrl, fallbackCookies });
  if (incognito) body.incognito = true;
  return body;
}

// Returns true when Downy took the download. Chrome keeps it otherwise. When Downy runs
// but cannot fetch the link itself (a POST form, a single-use link, a bot check, blob: and
// data: links), Chrome finishes the file and handOver() moves it into Downy.
async function takeOver(item) {
  const url = item.finalUrl || item.url || "";
  if (item.byExtensionId === chrome.runtime.id) return false;
  if (!/^(https?|blob|data):/i.test(url)) return false;
  if (!(await catching())) return false;
  const meta = {
    url: safeUrl(url, item.mime),
    filename: baseName(item.filename),
    mime: item.mime || "",
    ...(item.incognito ? { incognito: true } : {}),
  };

  if (/^(blob|data):/i.test(url)) {
    try {
      await call("/api/status");
    } catch {
      return false;
    }
    await watch(item.id, meta);
    return false;
  }

  // Paused first, so Chrome doesn't finish the file while Downy checks the link.
  await chrome.downloads.pause(item.id).catch(() => {});
  let taken = false;
  let alreadyDone = false;
  try {
    const [[now], body] = await Promise.all([
      chrome.downloads.search({ id: item.id }),
      fileRequest({
        url,
        filename: meta.filename,
        referrer: item.referrer || "",
        mime: meta.mime,
        incognito: item.incognito,
        fallbackUrl: item.url,
      }),
    ]);
    if (!now || now.state === "complete") {
      alreadyDone = true;
      return false;
    }
    try {
      await call("/api/file", body);
    } catch (err) {
      if (!err.offline) await watch(item.id, meta);
      return false;
    }
    taken = true;
    await chrome.downloads.cancel(item.id).catch(() => {});
    await chrome.downloads.erase({ id: item.id }).catch(() => {});
    return true;
  } finally {
    if (!taken && !alreadyDone) await chrome.downloads.resume(item.id).catch(() => {});
  }
}

// Moves a watched download that Chrome finished into Downy, then clears it from Chrome's list.
// If Downy refuses, the file stays where Chrome saved it.
async function handOver(id) {
  const meta = await unwatch(id);
  if (!meta) return;
  const [item] = await chrome.downloads.search({ id });
  if (!item || !item.filename) return;
  const mime = item.mime || meta.mime || "";
  const redirected = item.finalUrl && item.url && item.finalUrl !== item.url;
  try {
    await call("/api/import", {
      filepath: item.filename,
      url: safeUrl(item.finalUrl || item.url || meta.url, mime),
      ...(redirected ? { fallbackUrl: safeUrl(item.url, mime) } : {}),
      ...(item.referrer ? { referrer: item.referrer } : {}),
      filename: baseName(item.filename) || meta.filename,
      mime,
      ...(item.incognito || meta.incognito ? { incognito: true } : {}),
    });
  } catch {
    return;
  }
  await chrome.downloads.erase({ id }).catch(() => {});
}

// This event comes with Chrome's file name for the download (including names set
// by a page's download attribute), which Downy then uses too.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  track(takeOver(item)).then(
    (taken) => {
      if (!taken) suggest();
    },
    () => suggest(),
  );
  return true;
});

chrome.downloads.onChanged.addListener((delta) => {
  const state = delta.state?.current;
  if (state === "interrupted") track(unwatch(delta.id)).catch(() => {});
  else if (state === "complete") track(handOver(delta.id)).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  track(handle(msg, sender)).then(
    (data) => reply({ ok: true, data }),
    (err) => reply({ ok: false, error: err.message, offline: !!err.offline }),
  );
  return true;
});

// ------------------------------------------------------- Right-click menu

const MENU_ID = "download-with-downy";

function setupMenu() {
  chrome.contextMenus.remove(MENU_ID, () => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "Download with Downy",
      contexts: ["link"],
      targetUrlPatterns: ["http://*/*", "https://*/*"],
    }, () => {
      void chrome.runtime.lastError;
    });
  });
}

// Runs inside the page via chrome.scripting.executeScript, so it uses no outer variables.
function showToast(message) {
  try {
    const parent = document.documentElement || document.body;
    if (!parent) return false;
    document.querySelector("downy-notice")?.remove();
    const host = document.createElement("downy-notice");
    const root = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; position: fixed; top: 16px; right: 16px; z-index: 2147483647;
        font: 13px/1.4 "Segoe UI", system-ui, sans-serif; }
      .box { display: flex; align-items: flex-start; gap: 10px; max-width: 340px; padding: 10px 12px;
        background: #fff; color: #1b1f1c; border: 1px solid #e6e8e4; border-left: 3px solid #b42318;
        border-radius: 8px; box-shadow: 0 8px 28px rgba(0,0,0,.28); }
      .body { flex: 1; min-width: 0; }
      .title { font-weight: 600; color: #b42318; margin-bottom: 2px; }
      .msg { word-break: break-word; }
      button { border: 0; background: none; color: #66706a; font: inherit; font-weight: 700;
        cursor: pointer; padding: 0 2px; line-height: 1.2; }
      button:hover { color: #1b1f1c; }
      @media (prefers-color-scheme: dark) {
        .box { background: #0d0c20; color: #f1f0ff; border-color: #24224a; border-left-color: #ff8a7a; }
        .title { color: #ff8a7a; }
        button { color: #a6a3c0; }
        button:hover { color: #f1f0ff; }
      }
    `;
    const box = document.createElement("div");
    box.className = "box";
    box.setAttribute("role", "alert");
    box.setAttribute("aria-live", "assertive");
    const body = document.createElement("div");
    body.className = "body";
    const title = document.createElement("div");
    title.className = "title";
    title.textContent = "Downy";
    const msg = document.createElement("div");
    msg.className = "msg";
    msg.textContent = message;
    body.append(title, msg);
    const close = document.createElement("button");
    close.type = "button";
    close.setAttribute("aria-label", "Dismiss");
    close.textContent = "×";
    const timer = setTimeout(() => host.remove(), 6000);
    close.addEventListener("click", () => {
      clearTimeout(timer);
      host.remove();
    });
    box.append(body, close);
    root.append(style, box);
    parent.append(host);
    return true;
  } catch {
    return false;
  }
}

const validTabId = (tab) => (typeof tab?.id === "number" && tab.id >= 0 ? tab.id : null);

function cleanReferrer(info, tab) {
  for (const raw of [info.frameUrl, info.pageUrl, tab?.url]) {
    if (!/^https?:/i.test(raw || "")) continue;
    try {
      const u = new URL(raw);
      u.hash = "";
      u.username = "";
      u.password = "";
      return u.href;
    } catch {}
  }
  return "";
}

async function showError(tab, message) {
  const tabId = validTabId(tab);
  if (tabId !== null) {
    try {
      const res = await chrome.scripting.executeScript({ target: { tabId }, func: showToast, args: [message] });
      if (res?.[0]?.result === true) return;
    } catch {}
  }
  const scope = tabId !== null ? { tabId } : {};
  try {
    await chrome.action.setBadgeBackgroundColor({ ...scope, color: "#b42318" });
    await chrome.action.setBadgeText({ ...scope, text: "!" });
    await chrome.action.setTitle({ ...scope, title: `Downy: ${message}` });
  } catch {}
}

async function clearError(tab) {
  const tabId = validTabId(tab);
  const scopes = tabId !== null ? [{ tabId }, {}] : [{}];
  for (const scope of scopes) {
    try {
      await chrome.action.setBadgeText({ ...scope, text: "" });
      await chrome.action.setTitle({ ...scope, title: "Downy" });
    } catch {}
  }
}

async function downloadLink(info, tab) {
  const url = info.linkUrl || "";
  if (!/^https?:/i.test(url)) {
    await showError(tab, "Downy can only download http and https links.");
    return false;
  }
  const referrer = cleanReferrer(info, tab);
  const body = await fileRequest({ url, referrer, incognito: !!tab?.incognito });
  try {
    await call("/api/file", body);
  } catch (err) {
    await showError(tab, err.message || "Downy could not start this download.");
    return false;
  }
  await clearError(tab);
  return true;
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  track(downloadLink(info, tab)).catch(() => {});
});

// Say hello as soon as Chrome loads the extension, so Downy's setup screen sees it.
const hello = () => {
  setupMenu();
  call("/api/status").catch(() => {});
};
chrome.runtime.onInstalled.addListener(hello);
chrome.runtime.onStartup.addListener(hello);
