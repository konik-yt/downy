// Catching every Chrome download: the probe fallbacks, draftFile's fallback link, importing a file
// Chrome saved, the two server routes, and background.js run in a VM with a fake chrome object.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const net = require("net");
const vm = require("vm");
const { once } = require("events");
const { probe, downloadStream, streamDone } = require("../src/main/segmented");
const { Manager } = require("../src/main/manager");
const { playlistUrl } = require("../src/main/formats");
const { tempDir, fileServer } = require("./helpers");

// ------------------------------------------------------- A server with any answer

// handler(req, res) answers each request. Every request lands in `log`.
async function rawServer(t, handler) {
  const log = [];
  const server = http.createServer((req, res) => {
    log.push({ url: req.url, method: req.method, headers: req.headers });
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return { base: `http://127.0.0.1:${server.address().port}`, log };
}

// Answers `status` to a Range request and serves `body` to a plain GET, like a server that rejects ranges.
const rejectsRange = (status, body, headers = {}) => (req, res) => {
  if (req.headers.range) {
    res.writeHead(status, { "Content-Type": "text/plain" });
    return res.end("no ranges");
  }
  res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": body.length, ...headers });
  res.end(body);
};

const signal = () => AbortSignal.timeout(5000);

// ------------------------------------------------------- probe()

test("probe falls back to a plain GET when a 0-byte file answers 416 to a Range", async (t) => {
  const srv = await rawServer(t, rejectsRange(416, Buffer.alloc(0)));
  const info = await probe({ url: `${srv.base}/empty.bin`, headers: {} }, signal());
  assert.equal(info.size, 0);
  assert.equal(info.ranges, false);
  assert.equal(srv.log.length, 2);
  assert.equal(srv.log[0].headers.range, "bytes=0-0");
  assert.equal(srv.log[1].headers.range, undefined);
  assert.equal(srv.log[1].headers["accept-encoding"], "identity");
});

test("probe falls back to a plain GET when a server rejects ranges with 400, 405, 416 or 501", async (t) => {
  const body = Buffer.from("x".repeat(1234));
  for (const status of [400, 405, 416, 501]) {
    const srv = await rawServer(t, rejectsRange(status, body, { "Content-Disposition": 'attachment; filename="a.bin"' }));
    const info = await probe({ url: `${srv.base}/a`, headers: { "X-Test": "1" } }, signal());
    assert.equal(info.size, 1234, String(status));
    assert.equal(info.ranges, false, String(status));
    assert.equal(info.filename, "a.bin", String(status));
    assert.equal(info.attachment, true, String(status));
    assert.equal(srv.log[1].headers["x-test"], "1", "the plain GET keeps the headers");
  }
});

test("probe throws the status when the plain GET fails too, and does not retry other statuses", async (t) => {
  const srv = await rawServer(t, (req, res) => {
    res.writeHead(req.headers.range ? 416 : 403);
    res.end();
  });
  await assert.rejects(probe({ url: `${srv.base}/x`, headers: {} }, signal()), (e) => e.status === 403);

  const missing = await rawServer(t, (req, res) => {
    res.writeHead(404);
    res.end();
  });
  await assert.rejects(probe({ url: `${missing.base}/x`, headers: {} }, signal()), (e) => e.status === 404);
  assert.equal(missing.log.length, 1, "a 404 is not a Range problem");
});

test("probe reads a 206 without a total size as an unknown size without ranges", async (t) => {
  const srv = await rawServer(t, (req, res) => {
    res.writeHead(206, { "Content-Range": "bytes 0-0/*", "Content-Type": "video/mp4", "Content-Length": 1 });
    res.end("x");
  });
  const info = await probe({ url: `${srv.base}/live`, headers: {} }, signal());
  assert.equal(info.size, 0);
  assert.equal(info.ranges, false);
  assert.equal(info.type, "video/mp4");
  assert.equal(srv.log.length, 1);
});

test("probe reads attachment from Content-Disposition", async (t) => {
  const answers = {
    "/att": 'attachment; filename="r.pdf"',
    "/upper": "ATTACHMENT",
    "/inline": 'inline; filename="r.pdf"',
    "/none": null,
  };
  const srv = await rawServer(t, (req, res) => {
    const disp = answers[req.url];
    res.writeHead(206, { "Content-Range": "bytes 0-0/10", ...(disp ? { "Content-Disposition": disp } : {}) });
    res.end("x");
  });
  const got = {};
  for (const p of Object.keys(answers)) got[p] = (await probe({ url: srv.base + p, headers: {} }, signal())).attachment;
  assert.deepEqual(got, { "/att": true, "/upper": true, "/inline": false, "/none": false });
});

// ------------------------------------------------------- downloadStream()

test("downloadStream saves a 0-byte file from a server that answers 416 to a Range", async (t) => {
  const srv = await rawServer(t, rejectsRange(416, Buffer.alloc(0)));
  const dir = tempDir(t);
  const st = { url: `${srv.base}/empty.txt`, headers: {}, path: path.join(dir, "empty.txt"), size: 0, segments: null };
  let bytes = 0;
  await downloadStream(st, { connections: 4, signal: signal(), onBytes: (n) => (bytes += n), refresh: async () => {} });
  assert.equal(fs.statSync(st.path).size, 0);
  assert.equal(bytes, 0);
  assert.equal(st.size, 0);
  assert.equal(st.ranges, false);
  assert.ok(streamDone(st));
});

// ------------------------------------------------------- Manager

function manager(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "downy-catch-"));
  const values = { downloadDir: path.join(root, "Downy"), connections: 4, maxActive: 3, organize: true };
  const m = new Manager({ dataDir: path.join(root, "data"), cache: {}, settings: { get: () => values } });
  t.after(async () => {
    await m.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { m, root, downloads: path.join(values.downloadDir, "Downloads") };
}

test("draftFile takes a text/html answer sent as an attachment", async (t) => {
  const { base } = await fileServer(t, {
    "/export": { body: Buffer.from("<html>report</html>"), type: "text/html; charset=utf-8", name: 'attachment; filename="report"' },
  });
  const { m } = manager(t);
  const draft = await m.draftFile({ url: `${base}/export` });
  assert.equal(draft.filename, "report");
  assert.equal(draft.mime, "text/html");
  assert.equal(draft.expected, 19);
});

test("draftFile still refuses a text/html answer that is not an attachment", async (t) => {
  const { base } = await fileServer(t, {
    "/page": { body: Buffer.from("<html></html>"), type: "text/html" },
    "/inline": { body: Buffer.from("<html></html>"), type: "text/html", name: 'inline; filename="x"' },
  });
  const { m } = manager(t);
  await assert.rejects(m.draftFile({ url: `${base}/page` }), /web page/);
  await assert.rejects(m.draftFile({ url: `${base}/inline` }), /web page/);
});

test("draftFile sends Accept-Language, the user agent, referrer and cookies", async (t) => {
  const { base, log } = await fileServer(t, { "/a.bin": { body: Buffer.from("abc") } });
  const { m } = manager(t);
  const draft = await m.draftFile({
    url: `${base}/a.bin`, acceptLanguage: "tr-TR,tr,en", userAgent: "UA/1", referrer: "https://site.example/", cookies: "sid=1",
  });
  assert.equal(draft.cookies, "sid=1");
  const h = log[0].headers;
  assert.equal(h["accept-language"], "tr-TR,tr,en");
  assert.equal(h["user-agent"], "UA/1");
  assert.equal(h.referer, "https://site.example/");
  assert.equal(h.cookie, "sid=1");
  // The cookies are for the check only; the saved stream headers never hold them.
  assert.equal(draft.streams[0].headers.Cookie, undefined);
  assert.equal(draft.streams[0].headers["Accept-Language"], "tr-TR,tr,en");

  await m.draftFile({ url: `${base}/a.bin` });
  // fetch sends its own "*" when Downy has no language to pass on.
  assert.equal(log[1].headers["accept-language"], "*", "no language of its own without one");
});

test("draftFile tries fallbackUrl with fallbackCookies when the final link fails", async (t) => {
  const { base, log } = await fileServer(t, { "/start/file.zip": { body: Buffer.from("zipzip"), type: "application/zip" } });
  const { m } = manager(t);
  const draft = await m.draftFile({
    url: `${base}/cdn/expired.zip`, cookies: "cdn=1",
    fallbackUrl: `${base}/start/file.zip`, fallbackCookies: "site=2",
  });
  assert.equal(draft.url, `${base}/start/file.zip`);
  assert.equal(draft.cookies, "site=2");
  assert.equal(draft.filename, "file.zip");
  assert.equal(draft.expected, 6);
  assert.deepEqual(log.map((r) => [r.path, r.headers.cookie]), [["/cdn/expired.zip", "cdn=1"], ["/start/file.zip", "site=2"]]);
});

test("draftFile gives the first error when there is no usable fallback", async (t) => {
  const { base, log } = await fileServer(t, {});
  const { m } = manager(t);
  await assert.rejects(m.draftFile({ url: `${base}/gone` }), /404/);
  await assert.rejects(m.draftFile({ url: `${base}/gone`, fallbackUrl: `${base}/gone` }), /404/);
  await assert.rejects(m.draftFile({ url: `${base}/gone`, fallbackUrl: "ftp://x/y" }), /404/);
  assert.equal(log.length, 3, "the same link and a non-http fallback are not tried");
  // When the fallback fails too, its error is the answer.
  await assert.rejects(m.draftFile({ url: `${base}/gone`, fallbackUrl: "not a link" }), /404/);
  await assert.rejects(m.draftFile({ url: `${base}/gone`, fallbackUrl: `${base}/also-gone` }), /404/);
  assert.equal(log.at(-1).path, "/also-gone");
});

test("importFile moves Chrome's file into the Downloads folder and records a finished job", async (t) => {
  const { m, downloads } = manager(t);
  const chromeDir = tempDir(t);
  const src = path.join(chromeDir, "photo.png");
  fs.writeFileSync(src, "pixels");

  const finished = once(m, "finished");
  const job = await m.importFile({ filepath: src, url: "blob:https://site.example/1", filename: "photo.png", mime: "image/png" });
  const [event] = await finished;
  assert.equal(event.id, job.id);

  assert.equal(job.status, "done");
  assert.equal(job.kind, "file");
  assert.equal(job.filepath, path.join(downloads, "photo.png"));
  assert.equal(job.filename, "photo.png");
  assert.equal(job.url, "blob:https://site.example/1");
  assert.equal(m.get(job.id).mime, "image/png");
  assert.equal(fs.readFileSync(job.filepath, "utf8"), "pixels");
  assert.equal(fs.existsSync(src), false, "the file moved, it was not copied");
  assert.ok(m.list().some((j) => j.id === job.id && j.status === "done"));
});

test("importFile names the file after Chrome's file when no name is given, and handles empty files", async (t) => {
  const { m, downloads } = manager(t);
  const src = path.join(tempDir(t), "empty.log");
  fs.writeFileSync(src, "");
  const job = await m.importFile({ filepath: src });
  assert.equal(job.filepath, path.join(downloads, "empty.log"));
  assert.equal(fs.statSync(job.filepath).size, 0);
  assert.equal(job.url, "");
  assert.equal(m.get(job.id).mime, "");
});

test("importFile picks a free name when the Downloads folder has one already", async (t) => {
  const { m, downloads } = manager(t);
  fs.mkdirSync(downloads, { recursive: true });
  fs.writeFileSync(path.join(downloads, "doc.pdf"), "old");
  fs.writeFileSync(path.join(downloads, "doc (2).pdf"), "older");
  const src = path.join(tempDir(t), "doc.pdf");
  fs.writeFileSync(src, "new");

  const job = await m.importFile({ filepath: src, filename: "doc.pdf" });
  assert.equal(job.filepath, path.join(downloads, "doc (3).pdf"));
  assert.equal(job.filename, "doc (3).pdf");
  assert.equal(fs.readFileSync(path.join(downloads, "doc.pdf"), "utf8"), "old");
  assert.equal(fs.readFileSync(job.filepath, "utf8"), "new");
});

test("importFile leaves a file in place when Chrome already saved it in Downy's Downloads folder", async (t) => {
  const { m, downloads } = manager(t);
  fs.mkdirSync(downloads, { recursive: true });
  const src = path.join(downloads, "song.mp3");
  fs.writeFileSync(src, "music");
  const job = await m.importFile({ filepath: src, filename: "song.mp3" });
  assert.equal(job.filepath, src);
  assert.equal(fs.readFileSync(src, "utf8"), "music");
  assert.deepEqual(fs.readdirSync(downloads), ["song.mp3"]);
});

test("importFile refuses bad paths, missing files, folders and system folders", async (t) => {
  const { m } = manager(t);
  const dir = tempDir(t);
  await assert.rejects(m.importFile({ filepath: "" }), /not valid/);
  await assert.rejects(m.importFile({ filepath: 42 }), /not valid/);
  await assert.rejects(m.importFile({ filepath: "relative/file.txt" }), /not valid/);
  await assert.rejects(m.importFile({ filepath: path.join(dir, "missing.bin") }), /no longer on disk/);
  await assert.rejects(m.importFile({ filepath: dir }), /regular files/);

  // A system folder comes from the environment, so the test points WINDIR at a folder of its own.
  const fakeWin = path.join(dir, "Windows");
  fs.mkdirSync(path.join(fakeWin, "System32"), { recursive: true });
  const sys = path.join(fakeWin, "System32", "drivers.sys");
  fs.writeFileSync(sys, "x");
  const saved = process.env.WINDIR;
  process.env.WINDIR = fakeWin;
  t.after(() => {
    if (saved === undefined) delete process.env.WINDIR;
    else process.env.WINDIR = saved;
  });
  await assert.rejects(m.importFile({ filepath: sys }), /system files/);
  await assert.rejects(m.importFile({ filepath: fakeWin }), /system files/);
  assert.ok(fs.existsSync(sys), "a refused file stays where it was");
  assert.equal(m.list().length, 0);
});

// ------------------------------------------------------- server.js routes

const TOKEN = "t".repeat(32);
const EXT = "chrome-extension://abcdefghijklmnop";

async function freePort() {
  const s = net.createServer();
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

function post(port, apiPath, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, method: "POST", path: apiPath, agent: false,
      headers: { Host: `127.0.0.1:${port}`, Origin: EXT, "X-Downy-Token": TOKEN, "Content-Type": "application/json" },
    }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

let serverModule;
test.before(async () => {
  process.env.DOWNY_PORT = String(await freePort());
  serverModule = require("../src/main/server");
});

async function startServer(t, { showOnStart = true, importFails = false } = {}) {
  const calls = [];
  const deps = {
    token: TOKEN,
    extensionVersion: "1.0.0",
    settings: { get: () => ({ confirm: false, showOnStart, warnDuplicates: false, downloadDir: "D:\\Downy" }) },
    tools: { status: () => ({}) },
    cache: {},
    manager: {
      list: () => [],
      addFile: async (spec) => (calls.push(["addFile", spec]), { id: "file" }),
      importFile: async (spec) => {
        calls.push(["importFile", spec]);
        if (importFails) throw new Error("The downloaded file is no longer on disk");
        return { id: "imported", status: "done" };
      },
    },
    prompts: {},
    actions: { show: (id) => calls.push(["show", id]), extensionSeen: () => {} },
  };
  const running = await serverModule.startServer(deps);
  t.after(() => new Promise((resolve) => {
    running.closeAllConnections();
    running.close(resolve);
  }));
  return { port: serverModule.PORT, calls };
}

test("/api/file passes fallbackUrl, fallbackCookies and acceptLanguage on as text", async (t) => {
  const { port, calls } = await startServer(t);
  const res = await post(port, "/api/file", {
    url: "https://cdn.example/f.zip", filename: "f.zip", cookies: "a=1", userAgent: "UA", mime: "application/zip",
    fallbackUrl: "https://site.example/get?id=1", fallbackCookies: "b=2", acceptLanguage: "en-US,en",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { id: "file" });
  assert.deepEqual(calls.find((c) => c[0] === "addFile")[1], {
    url: "https://cdn.example/f.zip", filename: "f.zip", referrer: "", cookies: "a=1", userAgent: "UA", mime: "application/zip",
    fallbackUrl: "https://site.example/get?id=1", fallbackCookies: "b=2", acceptLanguage: "en-US,en",
  });
  assert.deepEqual(calls.find((c) => c[0] === "show"), ["show", "file"]);
});

test("/api/file leaves the optional fields out when the extension sends none", async (t) => {
  const { port, calls } = await startServer(t);
  await post(port, "/api/file", { url: "https://x.example/a.bin", fallbackUrl: "", acceptLanguage: "" });
  const spec = calls.find((c) => c[0] === "addFile")[1];
  assert.deepEqual(Object.keys(spec).sort(), ["cookies", "filename", "mime", "referrer", "url", "userAgent"]);
});

test("/api/import hands the file to the manager and shows it", async (t) => {
  const { port, calls } = await startServer(t);
  const res = await post(port, "/api/import", { filepath: "C:\\Users\\me\\Downloads\\a.png", url: "blob:x", filename: 7, mime: "image/png" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { id: "imported", status: "done" });
  assert.deepEqual(calls, [
    ["importFile", { filepath: "C:\\Users\\me\\Downloads\\a.png", url: "blob:x", filename: "7", mime: "image/png" }],
    ["show", "imported"],
  ]);
});

test("/api/import fills missing fields with empty text, and does not show the window when asked not to", async (t) => {
  const { port, calls } = await startServer(t, { showOnStart: false });
  await post(port, "/api/import", {});
  assert.deepEqual(calls, [["importFile", { filepath: "", url: "", filename: "", mime: "" }]]);
});

test("/api/import answers an error when the manager refuses the file", async (t) => {
  const { port, calls } = await startServer(t, { importFails: true });
  const res = await post(port, "/api/import", { filepath: "C:\\gone.bin" });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /no longer on disk/);
  assert.equal(calls.some((c) => c[0] === "show"), false);
});

// ------------------------------------------------------- extension/background.js

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "extension", "background.js"), "utf8");
const BASE = /const BASE = "([^"]+)"/.exec(SOURCE)[1];

test("background.js has no size cutoff and watches download changes", () => {
  assert.doesNotMatch(SOURCE, /\bSMALL\b/);
  assert.doesNotMatch(SOURCE, /totalBytes/);
  assert.doesNotMatch(SOURCE, /1024 \* 1024/);
  assert.match(SOURCE, /chrome\.downloads\.onChanged\.addListener/);
  assert.match(SOURCE, /chrome\.storage\.onChanged\.addListener/);
});

// Runs background.js with a fake chrome. `downy(path, body)` answers each call to the app:
// return data for a 200, { status, error } for an error, or "offline" to fail the fetch.
// `log` lists every chrome.downloads call and every request to Downy, in order.
function loadExtension({ downy = () => ({ ok: true }), bundled = null, session = true, stores = [{ id: "0" }], settings = {}, items = {} } = {}) {
  const log = [];
  const listeners = {};
  const on = (name) => ({ addListener: (fn) => (listeners[name] = fn) });
  const local = { ...settings };
  let localReads = 0;
  let reloads = 0;
  const sessionData = {};
  const cookieQueries = [];

  const downloads = {
    onDeterminingFilename: on("determining"),
    onChanged: on("changed"),
    pause: async (id) => log.push(["pause", id]),
    resume: async (id) => log.push(["resume", id]),
    cancel: async (id) => log.push(["cancel", id]),
    erase: async (q) => log.push(["erase", q.id]),
    search: async (q) => (log.push(["search", q.id]), items[q.id] ? [items[q.id]] : []),
  };
  const chrome = {
    runtime: {
      id: "downy-ext",
      getManifest: () => ({ version: "9.9.9" }),
      getURL: (p) => `chrome-extension://downy-ext/${p}`,
      reload: () => reloads++,
      onMessage: on("message"),
      onInstalled: on("installed"),
      onStartup: on("startup"),
    },
    storage: {
      local: {
        get: async (key) => (localReads++, key in local ? { [key]: local[key] } : {}),
        set: async (obj) => Object.assign(local, obj),
        remove: async (key) => delete local[key],
      },
      session: session ? {
        get: async (key) => (key in sessionData ? { [key]: sessionData[key] } : {}),
        set: async (obj) => Object.assign(sessionData, obj),
        remove: async (key) => delete sessionData[key],
      } : undefined,
      onChanged: on("storage"),
    },
    cookies: {
      getAll: async (q) => (cookieQueries.push(q), [{ name: "c", value: q.url ? new URL(q.url).pathname : q.domain }]),
      getAllCookieStores: async () => stores,
    },
    downloads,
    scripting: {},
    tabs: {},
  };
  const fetch = async (url, init = {}) => {
    if (url.startsWith("chrome-extension://")) return { json: async () => ({ token: "tok" }) };
    const apiPath = url.slice(BASE.length).split("?")[0];
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.push(["downy", apiPath, body]);
    const answer = downy(apiPath, body);
    if (answer === "offline") throw new TypeError("Failed to fetch");
    const failed = answer && answer.status >= 400;
    return {
      status: failed ? answer.status : 200,
      ok: !failed,
      headers: { get: () => bundled },
      json: async () => (failed ? { error: answer.error } : answer),
    };
  };
  const navigator = { userAgent: "TestAgent/1", languages: ["en-US", "en"], language: "en-US" };
  const context = vm.createContext({ chrome, fetch, navigator, setTimeout, clearTimeout, URL, console });
  vm.runInContext(SOURCE, context);
  return {
    ctx: context, log, listeners, sessionData, cookieQueries, items,
    localReads: () => localReads,
    reloads: () => reloads,
    // Sends a message the way a content script in `tab` does, or the popup without one.
    message: (msg, tab) => new Promise((resolve) => listeners.message(msg, { tab }, resolve)),
    downyCalls: () => log.filter((e) => e[0] === "downy"),
  };
}

// A download as onDeterminingFilename sees it.
const item = (over = {}) => ({
  id: 7, url: "https://site.example/file.zip", finalUrl: "https://site.example/file.zip", filename: "file.zip",
  referrer: "https://site.example/", mime: "application/zip", totalBytes: 0, incognito: false, ...over,
});
const inProgress = (id) => ({ [id]: { id, state: "in_progress" } });
// Objects made inside the VM have its own prototypes, which deepStrictEqual tells apart.
const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };

test("an http download is paused before Downy hears of it, then handed over and erased", async () => {
  const ext = loadExtension({ items: inProgress(7) });
  assert.equal(await ext.ctx.takeOver(item()), true);
  assert.deepEqual(ext.log[0], ["pause", 7]);
  const calls = ext.downyCalls();
  assert.equal(calls.length, 1, "no /api/status before /api/file");
  assert.equal(calls[0][1], "/api/file");
  assert.deepEqual(calls[0][2], {
    url: "https://site.example/file.zip", filename: "file.zip", referrer: "https://site.example/", mime: "application/zip",
    cookies: "c=/file.zip", userAgent: "TestAgent/1", acceptLanguage: "en-US,en",
  });
  assert.deepEqual(ext.log.filter((e) => e[0] === "cancel" || e[0] === "erase" || e[0] === "resume"), [["cancel", 7], ["erase", 7]]);
  assert.deepEqual(plain(ext.sessionData), {});
});

test("files of any size are caught, even 0 bytes", async () => {
  for (const totalBytes of [0, 1, 1000, 1024 * 1024 - 1]) {
    const ext = loadExtension({ items: inProgress(7) });
    assert.equal(await ext.ctx.takeOver(item({ totalBytes })), true, String(totalBytes));
  }
});

test("a redirected download sends the first link and its cookies as the fallback", async () => {
  const ext = loadExtension({ items: inProgress(7) });
  await ext.ctx.takeOver(item({ url: "https://site.example/get?id=1", finalUrl: "https://cdn.example/f.zip" }));
  const body = ext.downyCalls()[0][2];
  assert.equal(body.url, "https://cdn.example/f.zip");
  assert.equal(body.cookies, "c=/f.zip");
  assert.equal(body.fallbackUrl, "https://site.example/get?id=1");
  assert.equal(body.fallbackCookies, "c=/get");
});

test("when Downy is closed the download goes back to Chrome and is not watched", async () => {
  const ext = loadExtension({ items: inProgress(7), downy: () => "offline" });
  assert.equal(await ext.ctx.takeOver(item()), false);
  assert.deepEqual(ext.log.filter((e) => e[0] !== "search" && e[0] !== "downy"), [["pause", 7], ["resume", 7]]);
  assert.deepEqual(plain(ext.sessionData), {});
});

test("when Downy can't fetch the link, Chrome finishes it and Downy imports the file", async () => {
  const ext = loadExtension({
    items: inProgress(7),
    downy: (p) => (p === "/api/file" ? { status: 400, error: "The server answered 403" } : { id: "imp" }),
  });
  assert.equal(await ext.ctx.takeOver(item({ url: "https://site.example/form", finalUrl: "https://site.example/form" })), false);
  assert.ok(ext.log.some((e) => e[0] === "resume"));
  assert.ok(!ext.log.some((e) => e[0] === "cancel" || e[0] === "erase"));
  assert.deepEqual(plain(ext.sessionData), { "watch:7": { url: "https://site.example/form", filename: "file.zip", mime: "application/zip" } });

  // Chrome finishes the file, with its full path now.
  ext.items[7] = { id: 7, state: "complete", filename: "C:\\Users\\me\\Downloads\\file.zip", url: "https://site.example/form", finalUrl: "https://site.example/form", mime: "" };
  ext.listeners.changed({ id: 7, state: { previous: "in_progress", current: "complete" } });
  await settle();
  const imp = ext.downyCalls().find((c) => c[1] === "/api/import");
  assert.deepEqual(imp[2], { filepath: "C:\\Users\\me\\Downloads\\file.zip", url: "https://site.example/form", filename: "file.zip", mime: "application/zip" });
  assert.deepEqual(ext.log.at(-1), ["erase", 7]);
  assert.deepEqual(plain(ext.sessionData), {});
});

test("a download Chrome already finished is left alone", async () => {
  const ext = loadExtension({ items: { 7: { id: 7, state: "complete" } } });
  assert.equal(await ext.ctx.takeOver(item()), false);
  assert.equal(ext.downyCalls().length, 0);
  const ext2 = loadExtension({ items: {} });
  assert.equal(await ext2.ctx.takeOver(item()), false);
  assert.equal(ext2.downyCalls().length, 0);
});

test("blob: and data: downloads are written by Chrome and imported when Downy runs", async () => {
  for (const [url, expectedUrl] of [["blob:https://site.example/uuid", "blob:https://site.example/uuid"], ["data:text/plain;base64," + "A".repeat(1.5e6), "data:text/plain"]]) {
    const ext = loadExtension();
    assert.equal(await ext.ctx.takeOver(item({ id: 3, url, finalUrl: url, filename: "notes.txt", mime: "text/plain" })), false);
    assert.deepEqual(ext.downyCalls().map((c) => c[1]), ["/api/status"]);
    assert.ok(!ext.log.some((e) => e[0] === "pause"), "Chrome is not paused for a blob");
    assert.deepEqual(plain(ext.sessionData), { "watch:3": { url: expectedUrl, filename: "notes.txt", mime: "text/plain" } });

    ext.items[3] = { id: 3, state: "complete", filename: "/home/me/Downloads/notes.txt", url, finalUrl: url, mime: "text/plain" };
    await ext.ctx.handOver(3);
    const imp = ext.downyCalls().find((c) => c[1] === "/api/import")[2];
    assert.deepEqual(imp, { filepath: "/home/me/Downloads/notes.txt", url: expectedUrl, filename: "notes.txt", mime: "text/plain" });
  }
});

test("a blob: download stays in Chrome when Downy is closed", async () => {
  const ext = loadExtension({ downy: () => "offline" });
  assert.equal(await ext.ctx.takeOver(item({ url: "blob:https://x/1", finalUrl: "blob:https://x/1" })), false);
  assert.deepEqual(plain(ext.sessionData), {});
});

test("Downy's own downloads, local and Chrome pages, and a turned-off setting are skipped", async () => {
  const ext = loadExtension({ items: inProgress(7) });
  assert.equal(await ext.ctx.takeOver(item({ byExtensionId: "downy-ext" })), false);
  for (const url of ["file:///C:/a.txt", "chrome://downloads/x", "chrome-extension://abc/x.zip"]) {
    assert.equal(await ext.ctx.takeOver(item({ url, finalUrl: url })), false, url);
  }
  assert.equal(ext.log.length, 0);

  const off = loadExtension({ items: inProgress(7), settings: { catchDownloads: false } });
  assert.equal(await off.ctx.takeOver(item()), false);
  assert.equal(off.log.length, 0);
});

test("the setting is read from storage once and follows changes from the popup", async () => {
  const ext = loadExtension({ items: inProgress(7) });
  await ext.ctx.takeOver(item());
  await ext.ctx.takeOver(item());
  assert.equal(ext.localReads(), 1);

  ext.listeners.storage({ catchDownloads: { oldValue: true, newValue: false } }, "local");
  const before = ext.log.length;
  assert.equal(await ext.ctx.takeOver(item()), false);
  assert.equal(ext.log.length, before);

  // A change in another storage area is not the setting.
  ext.listeners.storage({ catchDownloads: { newValue: true } }, "sync");
  assert.equal(await ext.ctx.takeOver(item()), false);
  ext.listeners.storage({ catchDownloads: { newValue: true } }, "local");
  assert.equal(await ext.ctx.takeOver(item()), true);
  assert.equal(ext.localReads(), 1);
});

test("an incognito download uses the incognito cookie store", async () => {
  const ext = loadExtension({ items: inProgress(7), stores: [{ id: "0" }, { id: "1" }] });
  await ext.ctx.takeOver(item({ incognito: true }));
  assert.deepEqual(ext.cookieQueries.map((q) => q.storeId), ["1"]);
  assert.equal(ext.downyCalls()[0][2].cookies, "c=/file.zip");

  const normal = loadExtension({ items: inProgress(7), stores: [{ id: "0" }, { id: "1" }] });
  await normal.ctx.takeOver(item());
  assert.equal(JSON.stringify(normal.cookieQueries), JSON.stringify([{ url: "https://site.example/file.zip" }]));
});

test("an incognito download without access to the incognito store sends no cookies", async () => {
  const ext = loadExtension({ items: inProgress(7), stores: [{ id: "0" }] });
  await ext.ctx.takeOver(item({ incognito: true, url: "https://a.example/x", finalUrl: "https://b.example/y.zip" }));
  assert.equal(ext.cookieQueries.length, 0, "never the normal profile's cookies");
  const body = ext.downyCalls()[0][2];
  assert.equal(body.cookies, "");
  assert.equal(body.fallbackCookies, "");
});

test("videos and links on an incognito tab use the incognito cookie store, or no cookies without access to it", async () => {
  const url = "https://player.vimeo.com/video/1";
  for (const [stores, storeIds] of [[[{ id: "0" }, { id: "1" }], ["1", "1", "1"]], [[{ id: "0" }], []]]) {
    const ext = loadExtension({ stores });
    ext.ctx.chrome.tabs.get = async () => ({ url, incognito: true });
    ext.ctx.chrome.scripting.executeScript = async () => [{ result: [{ url: "https://site.example/a.zip", text: "" }] }];
    await ext.message({ type: "formats", url }, { incognito: true });
    await ext.message({ type: "grab", tabId: 1 });
    assert.deepEqual(ext.cookieQueries.map((q) => q.storeId), storeIds);
    const [formats, grab] = ext.downyCalls().map((c) => c[2]);
    assert.equal(formats.cookies.length > 0, storeIds.length > 0);
    assert.deepEqual(grab.cookies, storeIds.length ? { "https://site.example": "c=/" } : {});
  }

  const normal = loadExtension({ stores: [{ id: "0" }, { id: "1" }] });
  await normal.message({ type: "formats", url }, { incognito: false });
  assert.equal(JSON.stringify(normal.cookieQueries), JSON.stringify([{ url }, { domain: "vimeo.com" }]));
});

test("the extension reloads for a new version, but not over work that began while it was getting ready", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ext = loadExtension({ bundled: "10.0.0", items: inProgress(7) });
  await ext.message({ type: "status" });

  let release;
  const { local } = ext.ctx.chrome.storage;
  const { set } = local;
  local.set = async (obj) => {
    local.set = set;
    ext.ctx.chrome.downloads.search = () => new Promise((resolve) => (release = () => resolve([ext.items[7]])));
    ext.listeners.determining(item(), () => {});
    return set(obj);
  };
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(ext.reloads(), 0, "a download is being handed over");

  release();
  await flush();
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(ext.reloads(), 1);
});

test("an interrupted download stops being watched, and a finished unwatched one is not imported", async () => {
  const ext = loadExtension({ downy: (p) => (p === "/api/file" ? { status: 400, error: "no" } : { ok: true }), items: inProgress(7) });
  await ext.ctx.takeOver(item());
  assert.ok(ext.sessionData["watch:7"]);
  ext.listeners.changed({ id: 7, state: { current: "interrupted" } });
  await settle();
  assert.deepEqual(plain(ext.sessionData), {});

  ext.items[7] = { id: 7, state: "complete", filename: "C:\\d\\file.zip" };
  ext.listeners.changed({ id: 7, state: { current: "complete" } });
  ext.listeners.changed({ id: 7, filename: { current: "C:\\d\\file.zip" } });
  await settle();
  assert.ok(!ext.downyCalls().some((c) => c[1] === "/api/import"));
});

test("when Downy refuses the import the file stays in Chrome's list", async () => {
  const ext = loadExtension({ downy: (p) => (p === "/api/import" ? { status: 400, error: "no" } : { ok: true }) });
  await ext.ctx.takeOver(item({ id: 4, url: "blob:x", finalUrl: "blob:x" }));
  ext.items[4] = { id: 4, state: "complete", filename: "C:\\d\\file.zip", url: "blob:x", mime: "" };
  await ext.ctx.handOver(4);
  assert.ok(ext.downyCalls().some((c) => c[1] === "/api/import"));
  assert.ok(!ext.log.some((e) => e[0] === "erase"));
  assert.deepEqual(plain(ext.sessionData), {}, "it is not imported twice");
});

test("without session storage the watched list lives in memory", async () => {
  const ext = loadExtension({ session: false });
  await ext.ctx.takeOver(item({ id: 5, url: "data:,x", finalUrl: "data:,x", filename: "x.txt", mime: "" }));
  ext.items[5] = { id: 5, state: "complete", filename: "C:\\d\\x.txt", url: "data:,x", mime: "" };
  await ext.ctx.handOver(5);
  const imp = ext.downyCalls().find((c) => c[1] === "/api/import")[2];
  assert.deepEqual(imp, { filepath: "C:\\d\\x.txt", url: "data:", filename: "x.txt", mime: "" });
  await ext.ctx.handOver(5);
  assert.equal(ext.downyCalls().filter((c) => c[1] === "/api/import").length, 1);
});

test("handOver prefers Chrome's final filename over the initial suggested name", async () => {
  const ext = loadExtension();
  await ext.ctx.takeOver(item({ id: 8, url: "blob:https://site.example/1", finalUrl: "blob:https://site.example/1", filename: "suggested.pdf", mime: "application/pdf" }));
  ext.items[8] = { id: 8, state: "complete", filename: "C:\\Users\\me\\Downloads\\my-report.pdf", url: "blob:https://site.example/1", mime: "application/pdf" };
  await ext.ctx.handOver(8);
  const imp = ext.downyCalls().find((c) => c[1] === "/api/import")[2];
  assert.equal(imp.filename, "my-report.pdf");
});

test("concurrent importFile calls with the same name never overwrite each other", async (t) => {
  const { m } = manager(t);
  const chromeDir = tempDir(t);
  const a = path.join(chromeDir, "a.pdf");
  const b = path.join(chromeDir, "a (1).pdf");
  const bodyA = Buffer.from("first file contents");
  const bodyB = Buffer.from("second file contents");
  fs.writeFileSync(a, bodyA);
  fs.writeFileSync(b, bodyB);

  const [d1, d2] = await Promise.all([
    m.importFile({ filepath: a, url: "blob:https://x/1", filename: "a.pdf", mime: "application/pdf" }),
    m.importFile({ filepath: b, url: "blob:https://x/2", filename: "a.pdf", mime: "application/pdf" }),
  ]);
  assert.notEqual(d1.filepath, d2.filepath);
  assert.ok(!fs.existsSync(a) && !fs.existsSync(b));
  const saved = [fs.readFileSync(d1.filepath).toString(), fs.readFileSync(d2.filepath).toString()].sort();
  assert.deepEqual(saved, ["first file contents", "second file contents"]);
});

test("importFile rejects UNC and extended device paths, strips huge data: URLs, and keeps incognito jobs off disk", async (t) => {
  const { m } = manager(t);
  const root = tempDir(t);
  for (const bad of ["\\\\?\\C:\\Windows\\win.ini", "\\\\.\\PhysicalDrive0", "\\\\localhost\\C$\\Windows\\win.ini", "//server/share/a.txt"]) {
    await assert.rejects(m.importFile({ filepath: bad }), /not valid/);
  }
  const src = path.join(root, "secret.png");
  fs.writeFileSync(src, Buffer.from("png"));
  const bigData = "data:image/png;base64," + "A".repeat(1.5e6);
  const d = await m.importFile({ filepath: src, url: bigData, filename: "secret.png", mime: "image/png", incognito: true });
  assert.equal(m.get(d.id).url, "data:image/png");
  assert.equal(m.get(d.id).incognito, true);
  // Incognito jobs must not be written to downloads.json.
  const onDisk = JSON.parse(fs.readFileSync(m.file, "utf8"));
  assert.deepEqual(onDisk, []);
});

test("takeOver resumes Chrome when an unexpected error happens after pausing", async () => {
  const ext = loadExtension({ items: inProgress(7) });
  ext.ctx.chrome.downloads.search = async () => { throw new Error("boom"); };
  await assert.rejects(ext.ctx.takeOver(item()), /boom/);
  assert.deepEqual(ext.log.filter((e) => e[0] === "pause" || e[0] === "resume"), [["pause", 7], ["resume", 7]]);
});

// ------------------------------------------------------- extension/overlay.js, content.js and popup.js

// The few parts of the DOM those scripts use.
class FakeElement {
  constructor() {
    this.children = [];
    this.parentElement = null;
    this.style = {};
    this.className = "";
    this.text = "";
    this.on = {};
    const classes = new Set();
    this.classList = {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
    };
  }
  get isConnected() { return !!this.parentElement; }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this.text = v; this.children = []; }
  attachShadow() { return new FakeElement(); }
  setAttribute() {}
  addEventListener(name, fn) { this.on[name] = fn; }
  append(...els) { for (const e of els) { e.remove(); e.parentElement = this; this.children.push(e); } }
  replaceChildren(...els) { this.children = []; this.append(...els); }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }
}

const readExtension = (name) => fs.readFileSync(path.join(__dirname, "..", "..", "extension", name), "utf8");

// A YouTube watch page with the button on its player. answer(msg) is what the service worker replies.
function watchPage(t, answer) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sent = [];
  const page = { player: new FakeElement(), sent };
  const document = {
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    addEventListener() {},
    querySelector: () => page.player,
  };
  const context = vm.createContext({
    document, URL, console, setTimeout, clearTimeout, setInterval,
    location: { href: "https://www.youtube.com/watch?v=one" },
    MutationObserver: class { observe() {} disconnect() {} },
    chrome: { runtime: { sendMessage: (msg, cb) => {
      sent.push(msg);
      const reply = Promise.resolve(answer(msg));
      return cb ? void reply.then(cb) : reply;
    } } },
  });
  vm.runInContext(readExtension("overlay.js"), context);
  // content.js keeps its overlay to itself, so the class hands it out.
  const { Overlay } = context.__downy;
  context.__downy = { Overlay: class extends Overlay { constructor() { super(); page.overlay = this; } } };
  vm.runInContext(readExtension("content.js"), context);
  page.goTo = (url, player) => {
    context.location.href = url;
    page.player = player;
    t.mock.timers.tick(1000);
  };
  page.pick = async (n) => {
    page.overlay.main.on.click();
    await flush();
    page.overlay.menu.children.filter((c) => c.on.click)[n].on.click();
    await flush();
  };
  return page;
}
const FORMATS = { ok: true, data: { title: "A video", options: [{ id: "v720", kind: "video", label: "720p" }] } };

test("a click on the YouTube button after a failed read shows the error or the formats", async (t) => {
  let formats = { ok: false, error: "yt-dlp failed" };
  const { overlay } = watchPage(t, () => formats);
  overlay.main.on.mouseenter();
  await flush();
  overlay.main.on.click();
  await flush();
  assert.equal(overlay.menu.textContent, "yt-dlp failed");

  overlay.main.on.click(); // closes the menu
  formats = FORMATS;
  overlay.main.on.click();
  await flush();
  assert.match(overlay.menu.textContent, /720p/);
});

test("the message of a failed download doesn't reset the button of the next one", async (t) => {
  let download = { ok: false, error: "no" };
  const page = watchPage(t, (msg) => {
    if (msg.type === "formats") return FORMATS;
    if (msg.type === "download") return download;
    return { ok: true, data: { downloads: [{ id: "d", status: "paused", progress: 0.4 }] } };
  });
  await page.pick(0);
  assert.equal(page.overlay.text.textContent, "Download failed");
  page.overlay.main.on.click(); // closes the error
  download = { ok: true, data: { id: "d" } };
  await page.pick(0);
  assert.equal(page.overlay.text.textContent, "Paused at 40%");
  // The first error is 4 seconds old now, while the answer to the last poll is still on its way.
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(800);
    assert.equal(page.overlay.text.textContent, "Paused at 40%");
    await flush();
  }
});

test("leaving a YouTube video stops following its download, even when the player is gone first", async (t) => {
  const page = watchPage(t, (msg) => {
    if (msg.type === "formats") return FORMATS;
    if (msg.type === "download") return { ok: true, data: { id: "d" } };
    return { ok: true, data: { downloads: [{ id: "d", status: "downloading", progress: 0.4 }] } };
  });
  await page.pick(0);
  page.overlay.host.remove();
  page.goTo("https://www.youtube.com/", null);
  await flush();
  const before = page.sent.length;
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(800);
    await flush();
  }
  assert.equal(page.sent.length, before);
});

// Opens the popup on a tab and returns its elements by id.
async function openPopup(t, { url = "https://site.example/", downloads = [] } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const byId = {};
  for (const id of ["list", "status", "manager", "grab", "playlist", "catch"]) byId[id] = Object.assign(new FakeElement(), { hidden: true });
  const context = vm.createContext({
    URL, setTimeout,
    document: { getElementById: (id) => byId[id], createElement: () => new FakeElement() },
    chrome: {
      runtime: { sendMessage: async () => ({ ok: true, data: { downloads } }) },
      tabs: { query: async () => [{ id: 1, url }] },
      storage: { local: { get: async () => ({}), set: async () => {} } },
    },
  });
  vm.runInContext(readExtension("popup.js"), context);
  await flush();
  t.mock.timers.reset();
  return byId;
}

test("the popup leaves out the size and speed it doesn't know", async (t) => {
  const row = { title: "", status: "downloading", progress: 0, downloaded: 0, expected: 0, speed: 0 };
  const MB = 1024 * 1024;
  const { list } = await openPopup(t, { downloads: [
    row,
    { ...row, downloaded: 5 * MB, speed: MB },
    { ...row, expected: 10 * MB },
    { ...row, progress: 0.5, downloaded: 5 * MB, expected: 10 * MB, speed: MB },
  ] });
  assert.deepEqual(list.children.map((li) => li.textContent), ["0 B", "5.0 MB  1.0 MB/s", "0%  0 B of 10.0 MB", "50%  5.0 MB of 10.0 MB  1.0 MB/s"]);
});

test("the popup offers a playlist for the links Downy accepts as one", async (t) => {
  for (const url of [
    "https://www.youtube.com/watch?v=abc&list=PL1", "https://youtu.be/abc?list=PL1", "https://www.youtube-nocookie.com/embed/abc?list=PL1",
    "https://www.youtube.com/@name/shorts", "https://www.youtube.com/channel/UC1", "https://www.youtube.com/@name?list=",
    "https://www.youtube.com/watch?v=abc&list=", "https://www.youtube.com/watch?v=abc&list=a%20b", "https://www.youtube.com/@na$me",
    "https://youtu.be/@name", "https://www.youtube.com/watch?v=abc", "https://notyoutube.com/watch?list=PL1",
  ]) {
    const { playlist } = await openPopup(t, { url });
    assert.equal(!playlist.hidden, !!playlistUrl(url), url);
  }
});
