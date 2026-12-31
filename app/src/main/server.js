// Local HTTP API on 127.0.0.1:9614 for the Chrome extension and CLI.
const http = require("http");
const crypto = require("crypto");
const path = require("path");
const { isHttpUrl, playlistUrl, buildOptions, publicOptions } = require("./formats");
const { LIMITS } = require("./settings");
const { testVar } = require("./dev");
const { parseGrab } = require("./grab");

const HOST = "127.0.0.1";
const PORT = Number(testVar("DOWNY_PORT") || 9614);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

const waitRuntime = (rt, ms = 5000) => {
  if (!rt?.done) return Promise.resolve();
  let timer;
  return Promise.race([
    rt.done.catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

const publicJob = (manager, j) => {
  if (typeof manager._publicCached === "function") return manager._publicCached(j);
  if (typeof manager.public === "function") return manager.public(j);
  return j;
};

function startServer({ manager, cache, settings, tools, prompts, actions, token, extensionVersion }) {
  // Checking Host blocks DNS rebinding, and checking Origin blocks other websites.
  // A request with no Origin must be a GET or carry X-Downy-Token (CLI). Every /api/ call also checks the token.
  const allowed = (req) => {
    if (!ALLOWED_HOSTS.has(req.headers.host)) return false;
    const origin = req.headers.origin;
    if (!origin) return req.method === "GET" || Boolean(req.headers["x-downy-token"]);
    return origin.startsWith("chrome-extension://");
  };

  // Other Chrome extensions also send a chrome-extension:// Origin. Only Downy's own copy
  // of the extension can read token.json, which ExtensionCopy writes next to its files.
  const expected = Buffer.from(token);
  const hasToken = (req) => {
    const got = Buffer.from(String(req.headers["x-downy-token"] || ""));
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  };

  const send = (req, res, status, data) => {
    const body = JSON.stringify(data);
    const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
    const origin = req.headers.origin;
    if (origin && origin.startsWith("chrome-extension://")) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers.Vary = "Origin";
    }
    // The version Downy bundles. An extension running an older one reloads itself to pick up the new files.
    if (extensionVersion) headers["X-Downy-Extension"] = extensionVersion;
    res.writeHead(status, headers);
    res.end(body);
  };

  // Resolves null when the body is too big or the request breaks off. An empty body counts as {}.
  // Buffers are joined before decoding so a character split across chunks stays whole.
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    req.on("data", (d) => {
      size += d.length;
      if (size > 1e6) {
        done(null);
        req.pause();
      } else chunks.push(d);
    });
    req.on("end", () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (v && typeof v === "object" && !Array.isArray(v)) return done(v);
      } catch {}
      reject(new Error("The request body must be a JSON object"));
    });
    req.on("close", () => done(null));
    req.on("error", () => done(null));
  });

  const server = http.createServer(async (req, res) => {
    if (!allowed(req)) {
      res.writeHead(403);
      return res.end();
    }
    const url = new URL(req.url, "http://x");
    const pathname = url.pathname;
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        ...(req.headers.origin ? { "Access-Control-Allow-Origin": req.headers.origin } : {}),
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Downy-Token",
      });
      return res.end();
    }
    if (pathname.startsWith("/api/")) {
      // Only a version number counts, so no request can put its own text in the window.
      const ext = url.searchParams.get("ext");
      const v = ext && /^\d+(\.\d+){0,3}$/.test(ext) ? ext : null;
      if (!hasToken(req)) {
        // An older version is Chrome still running the copy from before an update, so the
        // window says to reload it. The current version without the token was loaded from
        // a zip or from this repo, so the window says to load Downy's folder instead.
        // Any website can send a GET with an <img> tag, but only an extension sends this Origin.
        if (req.headers.origin?.startsWith("chrome-extension://")) {
          actions.extensionSeen(v && v !== extensionVersion ? v : null);
        }
        return send(req, res, 401, { error: "This copy of the Downy extension can't talk to Downy. In chrome://extensions, remove it and load the folder Downy shows in Settings, Chrome extension." });
      }
      // The extension adds its version to every request. CLI requests have no extension Origin.
      if (req.headers.origin?.startsWith("chrome-extension://")) {
        actions.extensionSeen(v);
      }
    }
    try {
      if (req.method === "GET") {
        // Any website can load this page, so it must not do anything (the extension uses POST /api/show).
        if (pathname === "/" || pathname === "/index.html") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          return res.end("<!doctype html><meta charset=utf-8><title>Downy</title><body style='background:#000;color:#a6a3c0;font:14px system-ui;display:grid;place-items:center;height:100vh;margin:0'>Downy is running. You can close this tab.");
        }
        if (pathname === "/api/status") {
          const t = tools.status();
          return send(req, res, 200, {
            ok: true, version: 2, app: true, downloadDir: settings.get().downloadDir,
            ytdlp: !!t.ytdlp, ffmpeg: !!t.ffmpeg, jsRuntime: !!t.jsRuntime,
          });
        }
        if (pathname === "/api/downloads") {
          const wantId = url.searchParams.get("id");
          if (wantId) {
            let row = null;
            if (typeof manager.get === "function") {
              const j = manager.get(wantId);
              if (j) row = publicJob(manager, j);
            } else {
              row = manager.list().find((d) => d.id === wantId) || null;
            }
            return send(req, res, 200, { downloads: row ? [row] : [] });
          }
          const limParam = url.searchParams.get("limit");
          if (limParam !== null) {
            const limit = Math.max(0, Math.min(1000, Math.floor(Number(limParam) || 0)));
            const rows = typeof manager.listRecent === "function" ? manager.listRecent(limit) : manager.list().slice(0, limit);
            return send(req, res, 200, { downloads: rows });
          }
          return send(req, res, 200, { downloads: manager.list() });
        }
        res.writeHead(404);
        return res.end();
      }
      if (req.method !== "POST") {
        res.writeHead(405);
        return res.end();
      }
      const data = await readBody(req);
      if (!data) {
        if (req.destroyed) return;
        res.writeHead(413, { Connection: "close" });
        return res.end();
      }
      const id = String(data.id || "");
      switch (pathname) {
        case "/api/cli/add": {
          const targetUrl = data.url;
          if (typeof targetUrl !== "string" || !isHttpUrl(targetUrl)) {
            return send(req, res, 400, { error: "Downy can only download http and https links", code: "BAD_URL" });
          }
          const custom = {};
          if (data.dir !== undefined && data.dir !== null && data.dir !== "") {
            if (typeof data.dir !== "string" || !path.isAbsolute(data.dir) || /^(\\\\|\/\/)/.test(data.dir)) {
              return send(req, res, 400, { error: "Target directory must be an absolute local path", code: "INVALID_OPTION" });
            }
            custom.dir = data.dir;
          }
          if (data.name !== undefined && data.name !== null && data.name !== "") {
            // eslint-disable-next-line no-control-regex
            const cleanedName = typeof data.name === "string" ? data.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "") : "";
            if (typeof data.name !== "string" || /[\\/]/.test(data.name) || !cleanedName || data.name === "." || data.name === "..") {
              return send(req, res, 400, { error: "File name must be a valid name without path separators", code: "INVALID_OPTION" });
            }
            custom.name = data.name;
          }
          if (data.connections !== undefined && data.connections !== null) {
            const [lo, hi] = LIMITS.connections;
            if (typeof data.connections !== "number" || !Number.isInteger(data.connections) || data.connections < lo || data.connections > hi) {
              return send(req, res, 400, { error: "Connections must be an integer between 1 and 32", code: "INVALID_OPTION" });
            }
            custom.connections = data.connections;
          }
          if (data.limit !== undefined && data.limit !== null) {
            const [lo, hi] = LIMITS.speedLimit;
            if (typeof data.limit !== "number" || !Number.isFinite(data.limit) || (data.limit !== 0 && (data.limit < lo || data.limit > hi))) {
              return send(req, res, 400, { error: "Speed limit must be 0 or between 1024 and 1099511627776 bytes/s", code: "INVALID_OPTION" });
            }
            custom.limit = data.limit;
          }
          let draft;
          try {
            draft = await manager.draftFile({ url: targetUrl, filename: custom.name || "" });
          } catch (err) {
            const msg = err?.message || String(err);
            const code = /not a valid link|http and https/i.test(msg) ? "BAD_URL" : "DOWNLOAD_FAILED";
            return send(req, res, 400, { error: msg, code });
          }
          const added = manager.commit(draft, custom);
          return send(req, res, 200, added);
        }
        case "/api/cli/pause": {
          if (data.all === true) {
            const jobs = manager.jobs instanceof Map ? [...manager.jobs.values()] : manager.list();
            const targets = jobs.filter((j) => j.status === "queued" || j.status === "downloading");
            const rts = targets.map((j) => manager.runtime?.get(j.id)).filter(Boolean);
            manager.pauseAll();
            await Promise.all(rts.map((rt) => waitRuntime(rt)));
            return send(req, res, 200, { ok: true, action: "pause", all: true, count: targets.length });
          }
          const j = id.trim() ? manager.get(id) : null;
          if (!j) return send(req, res, 404, { error: `Download not found: ${id}`, code: "NOT_FOUND" });
          const rt = manager.runtime?.get(id);
          manager.pause(id);
          await waitRuntime(rt);
          const updated = manager.get(id) || j;
          return send(req, res, 200, publicJob(manager, updated));
        }
        case "/api/cli/resume": {
          if (data.all === true) {
            const count = manager.jobs instanceof Map
              ? [...manager.jobs.values()].filter((j) => j.status === "paused").length
              : manager.list().filter((d) => d.status === "paused").length;
            manager.resumeAll();
            return send(req, res, 200, { ok: true, action: "resume", all: true, count });
          }
          const j = id.trim() ? manager.get(id) : null;
          if (!j) return send(req, res, 404, { error: `Download not found: ${id}`, code: "NOT_FOUND" });
          manager.resume(id);
          const updated = manager.get(id) || j;
          return send(req, res, 200, publicJob(manager, updated));
        }
        case "/api/cli/cancel": {
          const j = id.trim() ? manager.get(id) : null;
          if (!j) return send(req, res, 404, { error: `Download not found: ${id}`, code: "NOT_FOUND" });
          const rt = manager.runtime?.get(id);
          manager.cancel(id);
          await waitRuntime(rt);
          const updated = manager.get(id) || j;
          return send(req, res, 200, publicJob(manager, updated));
        }
        case "/api/cli/remove": {
          const j = id.trim() ? manager.get(id) : null;
          if (!j) return send(req, res, 404, { error: `Download not found: ${id}`, code: "NOT_FOUND" });
          // manager.remove skips a running download without saying so.
          if (manager.runtime?.has(id)) {
            return send(req, res, 409, { error: `Download ${id} is still running. Cancel it first.`, code: "DOWNLOAD_ACTIVE" });
          }
          const removed = publicJob(manager, j);
          manager.remove(id);
          return send(req, res, 200, removed);
        }
        case "/api/cli/clear": {
          const status = data.status === undefined || data.status === null || data.status === "" ? null : data.status;
          if (status !== null && status !== "done" && status !== "failed") {
            return send(req, res, 400, { error: "Status must be done or failed", code: "INVALID_OPTION" });
          }
          // clearFinished does not say how many it removed, so count the matches first.
          const match = status === "done" ? (s) => s === "done" : status === "failed" ? (s) => s === "error" || s === "cancelled" : (s) => s === "done" || s === "error" || s === "cancelled";
          const jobs = manager.jobs instanceof Map ? [...manager.jobs.values()] : manager.list();
          const count = jobs.filter((j) => match(j.status || j.state)).length;
          manager.clearFinished(status || undefined);
          return send(req, res, 200, { ok: true, action: "clear", status, count });
        }
        case "/api/formats": {
          const url = String(data.url || "");
          if (!isHttpUrl(url)) throw new Error("Downy can only read http and https pages");
          const { info } = await cache.get(url, { cookies: data.cookies });
          return send(req, res, 200, {
            title: info.title, thumbnail: info.thumbnail, duration: info.duration,
            options: publicOptions(buildOptions(info)),
          });
        }
        case "/api/download": {
          const url = String(data.url || "");
          if (!isHttpUrl(url)) throw new Error("Downy can only read http and https pages");
          // With "Ask before each download" on, the answer is a request id the extension follows with /api/prompt.
          // A video Downy already has asks too, so the window can say so.
          const asks = settings.get().confirm || (settings.get().warnDuplicates && manager.duplicates({ url }).length > 0);
          if (asks) return send(req, res, 200, { prompt: (await prompts.openVideo(url, String(data.option || ""))).id });
          const d = await manager.add(url, String(data.option || ""));
          if (settings.get().showOnStart) actions.show(d.id);
          return send(req, res, 200, d);
        }
        case "/api/file": {
          const spec = {
            url: String(data.url || ""), filename: String(data.filename || ""), referrer: String(data.referrer || ""),
            cookies: String(data.cookies || ""), userAgent: String(data.userAgent || ""), mime: String(data.mime || ""),
          };
          if (data.fallbackUrl) spec.fallbackUrl = String(data.fallbackUrl);
          if (data.fallbackCookies) spec.fallbackCookies = String(data.fallbackCookies);
          if (data.acceptLanguage) spec.acceptLanguage = String(data.acceptLanguage);
          if (data.incognito) spec.incognito = true;
          if (settings.get().confirm) return send(req, res, 200, { prompt: (await prompts.openFile(spec)).id });
          let d;
          if (settings.get().warnDuplicates) {
            // The name and size come from checking the link, so the check runs first.
            const draft = await manager.draftFile(spec);
            if (manager.duplicates({ url: draft.url || spec.url, filename: draft.filename, size: draft.expected }).length) {
              return send(req, res, 200, { prompt: (await prompts.openFile(spec, draft)).id });
            }
            d = manager.commit(draft);
          } else d = await manager.addFile(spec);
          if (settings.get().showOnStart) actions.show(d.id);
          return send(req, res, 200, d);
        }
        // Imports a browser-only download (blob:, data:, POST, bot-gated) once Chrome finishes writing it.
        case "/api/import": {
          const d = await manager.importFile({
            filepath: String(data.filepath || ""),
            url: String(data.url || ""),
            filename: String(data.filename || ""),
            mime: String(data.mime || ""),
            ...(data.incognito ? { incognito: true } : {}),
          });
          if (settings.get().showOnStart) actions.show(d.id);
          return send(req, res, 200, d);
        }
        // Opens the playlist picker in the app. The app asks yt-dlp for the list itself.
        case "/api/playlist": {
          const list = playlistUrl(String(data.url || ""));
          if (!list) throw new Error("That is not a YouTube playlist or channel");
          actions.playlist(list);
          break;
        }
        // The link grabber: every link on a page. Downy keeps the ones to files and opens its picker.
        // cookies maps each origin the links point at to the browser's Cookie header for it.
        case "/api/grab": {
          const page = { url: String(data.page?.url || ""), title: String(data.page?.title || "") };
          if (!isHttpUrl(page.url)) throw new Error("Downy can only grab links from http and https pages");
          const listing = parseGrab(page, data.links);
          if (!listing.entries.length) throw new Error("This page has no links to files");
          const cookies = {};
          for (const [origin, header] of Object.entries(data.cookies && typeof data.cookies === "object" ? data.cookies : {})) {
            if (typeof header === "string") cookies[origin] = header;
          }
          actions.grab({ listing, cookies, userAgent: String(data.userAgent || "") });
          return send(req, res, 200, { ok: true, count: listing.entries.length });
        }
        case "/api/prompt": return send(req, res, 200, prompts.status(id));
        case "/api/pause": manager.pause(id); break;
        case "/api/resume": manager.resume(id); break;
        case "/api/cancel": manager.cancel(id); break;
        case "/api/remove": manager.remove(id); break;
        case "/api/clear": manager.clearFinished(); break;
        case "/api/open": actions.reveal(id, data.select !== false); break;
        case "/api/show": actions.show(id || null); break;
        default:
          res.writeHead(404);
          return res.end();
      }
      return send(req, res, 200, { ok: true });
    } catch (e) {
      return send(req, res, 400, { error: e.message || String(e) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, HOST, () => resolve(server));
  });
}

module.exports = { startServer, PORT };
