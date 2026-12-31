const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { freePort } = require("./helpers");

const TOKEN = "t".repeat(32);
const EXT = "chrome-extension://abcdefghijklmnop";

// http.request, because fetch does not let a test set Host or leave out Origin.
function request(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    // A fresh socket each time, since every test closes its server.
    const req = http.request({ host: "127.0.0.1", port, method, path, agent: false, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

let server;
test.before(async () => {
  process.env.DOWNY_PORT = String(await freePort()); // server.js reads it once, when it loads
  server = require("../src/main/server");
});

async function start(t, overrides = {}) {
  const { startServer, PORT } = server;
  const calls = [];
  const record = (name) => (...args) => {
    calls.push([name, ...args]);
  };
  const values = { confirm: false, showOnStart: true, downloadDir: "D:\\Downy", ...overrides.settings };
  const deps = {
    token: TOKEN,
    extensionVersion: "2.2.1",
    settings: { get: () => values },
    tools: { status: () => ({ ytdlp: "C:\\yt-dlp.exe", ffmpeg: null, jsRuntime: "C:\\node.exe" }) },
    cache: {
      get: async (url, opts) => {
        calls.push(["cache.get", url, opts]);
        return { info: { title: "Clip", formats: [{ format_id: "18", height: 360, vcodec: "avc1", acodec: "mp4a", ext: "mp4", url: "https://secret/stream" }] } };
      },
    },
    manager: {
      list: () => [{ id: "a" }],
      listRecent: (limit) => [{ id: "a" }].slice(0, limit),
      get: (id) => (id === "a" ? { id } : undefined),
      _publicCached: (j) => j,
      add: async (url, option) => (calls.push(["manager.add", url, option]), { id: "new" }),
      addFile: async (spec) => (calls.push(["manager.addFile", spec]), { id: "file" }),
      importFile: async (spec) => (calls.push(["manager.importFile", spec]), { id: "imported", status: "done" }),
      draftFile: async (spec) => (calls.push(["manager.draftFile", spec]), { filename: "a.zip", expected: 10 }),
      commit: (draft) => (calls.push(["manager.commit", draft]), { id: "committed" }),
      duplicates: (spec) => (calls.push(["manager.duplicates", spec]), (overrides.have || []).some((u) => u === spec.url) ? [{ id: "old" }] : []),
      pause: record("manager.pause"),
      resume: record("manager.resume"),
      cancel: record("manager.cancel"),
      remove: record("manager.remove"),
      clearFinished: (scope) => (calls.push(["manager.clearFinished", scope]), 2),
      ...overrides.manager,
    },
    prompts: {
      openVideo: async (url, option) => (calls.push(["prompts.openVideo", url, option]), { id: "p1" }),
      openFile: async (spec, draft) => (calls.push(["prompts.openFile", spec, draft]), { id: "p2" }),
      status: (id) => ({ id, state: "open" }),
    },
    actions: { show: record("show"), reveal: record("reveal"), extensionSeen: record("extensionSeen"), playlist: record("playlist"), grab: record("grab") },
  };
  const running = await startServer(deps);
  t.after(() => new Promise((resolve) => {
    running.closeAllConnections();
    running.close(resolve);
  }));
  const ext = (path, { method = "GET", body, token = TOKEN } = {}) => request(PORT, {
    method, path, body, headers: { Origin: EXT, "X-Downy-Token": token, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
  });
  const cli = (path, { method = "POST", body, token = TOKEN } = {}) => request(PORT, {
    method, path, body, headers: { "X-Downy-Token": token, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
  });
  return { port: PORT, calls, values, ext, cli };
}

test("the status page answers plain GETs and does nothing else", async (t) => {
  const { port, calls } = await start(t);
  const res = await request(port, { path: "/" });
  assert.equal(res.status, 200);
  assert.match(res.text, /Downy is running/);
  assert.deepEqual(calls, []);
});

test("requests with another Host are refused, which blocks DNS rebinding", async (t) => {
  const { port } = await start(t);
  for (const host of ["evil.example", `evil.example:${port}`, "127.0.0.1"]) {
    assert.equal((await request(port, { headers: { Host: host } })).status, 403, host);
  }
  assert.equal((await request(port, { headers: { Host: `localhost:${port}` } })).status, 200);
});

test("websites cannot call the API", async (t) => {
  const { port, calls } = await start(t);
  const evil = { Origin: "https://evil.example", "X-Downy-Token": TOKEN };
  assert.equal((await request(port, { path: "/api/status", headers: evil })).status, 403);
  assert.equal((await request(port, { method: "POST", path: "/api/download", headers: evil, body: { url: "https://x.com" } })).status, 403);
  // A form post or sendBeacon without an Origin is still not a GET.
  assert.equal((await request(port, { method: "POST", path: "/api/download", body: { url: "https://x.com" } })).status, 403);
  // An <img> GET has no Origin, but the API also needs the token.
  assert.equal((await request(port, { path: "/api/downloads" })).status, 401);
  assert.deepEqual(calls, []);
});

test("an extension without the right token gets 401 and the version it sent", async (t) => {
  const { port, calls } = await start(t);
  const res = await request(port, { path: "/api/status?ext=2.1.0", headers: { Origin: EXT, "X-Downy-Token": "wrong" } });
  assert.equal(res.status, 401);
  assert.match(res.json.error, /chrome:\/\/extensions/);
  // An old copy hears about the new version even without the token, so it can reload itself.
  assert.equal(res.headers["x-downy-extension"], "2.2.1");
  await request(port, { path: "/api/status?ext=2.2.1", headers: { Origin: EXT } });
  await request(port, { path: "/api/status?ext=<b>hi</b>", headers: { Origin: EXT } });
  // An older version means a stale copy; the current one or junk text means no version.
  assert.deepEqual(calls, [["extensionSeen", "2.1.0"], ["extensionSeen", null], ["extensionSeen", null]]);
});

test("the extension can read status and downloads", async (t) => {
  const { ext, calls } = await start(t);
  const res = await ext("/api/status?ext=2.2.1");
  assert.equal(res.status, 200);
  assert.equal(res.headers["access-control-allow-origin"], EXT);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["x-downy-extension"], "2.2.1");
  assert.deepEqual(res.json, { ok: true, version: 2, app: true, downloadDir: "D:\\Downy", ytdlp: true, ffmpeg: false, jsRuntime: true });
  assert.deepEqual((await ext("/api/downloads")).json, { downloads: [{ id: "a" }] });
  assert.deepEqual((await ext("/api/downloads?id=a")).json, { downloads: [{ id: "a" }] });
  assert.deepEqual((await ext("/api/downloads?id=missing")).json, { downloads: [] });
  assert.deepEqual((await ext("/api/downloads?limit=1")).json, { downloads: [{ id: "a" }] });
  assert.deepEqual((await ext("/api/downloads?limit=0")).json, { downloads: [] });
  assert.deepEqual(calls[0], ["extensionSeen", "2.2.1"]);
  assert.equal((await ext("/api/nothing")).status, 404);
});

test("formats come back without stream links", async (t) => {
  const { ext, calls } = await start(t);
  const res = await ext("/api/formats", { method: "POST", body: { url: "https://vimeo.com/1", cookies: [{ name: "a", value: "b", domain: "vimeo.com" }] } });
  assert.equal(res.status, 200);
  assert.equal(res.json.title, "Clip");
  assert.deepEqual(res.json.options.map((o) => o.id), ["v360"]);
  assert.doesNotMatch(res.text, /secret/);
  assert.equal(calls.find((c) => c[0] === "cache.get")[2].cookies.length, 1);
});

test("only http and https pages are read or downloaded", async (t) => {
  const { ext, calls } = await start(t);
  for (const path of ["/api/formats", "/api/download"]) {
    const res = await ext(path, { method: "POST", body: { url: "file:///C:/Windows/win.ini" } });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /http and https/);
  }
  assert.equal(calls.filter((c) => c[0] !== "extensionSeen").length, 0);
});

test("a download starts at once, or opens the confirm window when asked to", async (t) => {
  const { ext, calls, values } = await start(t);
  let res = await ext("/api/download", { method: "POST", body: { url: "https://youtu.be/x", option: "v360" } });
  assert.deepEqual(res.json, { id: "new" });
  assert.ok(calls.some((c) => c[0] === "manager.add" && c[1] === "https://youtu.be/x" && c[2] === "v360"));
  assert.ok(calls.some((c) => c[0] === "show" && c[1] === "new"));

  values.confirm = true;
  res = await ext("/api/download", { method: "POST", body: { url: "https://youtu.be/x", option: "m4a" } });
  assert.deepEqual(res.json, { prompt: "p1" });
  res = await ext("/api/file", { method: "POST", body: { url: "https://x.com/a.zip", filename: 42, cookies: "sid=1" } });
  assert.deepEqual(res.json, { prompt: "p2" });
  const spec = calls.find((c) => c[0] === "prompts.openFile")[1];
  assert.deepEqual(spec, { url: "https://x.com/a.zip", filename: "42", referrer: "", cookies: "sid=1", userAgent: "", mime: "" });
  // A field that cannot become text is an error answer, not a crash.
  res = await ext("/api/file", { method: "POST", body: { url: "https://x.com/a.zip", filename: { toString: null } } });
  assert.equal(res.status, 400);
  assert.deepEqual((await ext("/api/prompt", { method: "POST", body: { id: "p2" } })).json, { id: "p2", state: "open" });
});

test("with confirm off, a link Downy already has opens the confirm window and a new one starts", async (t) => {
  const have = ["https://youtu.be/old", "https://x.com/old.zip"];
  const { ext, calls } = await start(t, { settings: { warnDuplicates: true }, have });
  let res = await ext("/api/download", { method: "POST", body: { url: "https://youtu.be/old", option: "v360" } });
  assert.deepEqual(res.json, { prompt: "p1" });
  res = await ext("/api/download", { method: "POST", body: { url: "https://youtu.be/new", option: "v360" } });
  assert.deepEqual(res.json, { id: "new" });

  res = await ext("/api/file", { method: "POST", body: { url: "https://x.com/old.zip" } });
  assert.deepEqual(res.json, { prompt: "p2" });
  // The window gets the link Downy already checked, so the server is not asked twice.
  assert.deepEqual(calls.find((c) => c[0] === "prompts.openFile")[2], { filename: "a.zip", expected: 10 });
  assert.deepEqual(calls.findLast((c) => c[0] === "manager.duplicates")[1], { url: "https://x.com/old.zip", filename: "a.zip", size: 10 });
  res = await ext("/api/file", { method: "POST", body: { url: "https://x.com/new.zip" } });
  assert.deepEqual(res.json, { id: "committed" });
  assert.equal(calls.filter((c) => c[0] === "manager.addFile").length, 0);
});

test("/api/file passes fallbackUrl, fallbackCookies and acceptLanguage on as text", async (t) => {
  const { ext, calls } = await start(t);
  const sent = {
    url: "https://cdn.example/f.zip", filename: "f.zip", cookies: "a=1", userAgent: "UA", mime: "application/zip",
    fallbackUrl: "https://site.example/get?id=1", fallbackCookies: "b=2", acceptLanguage: "en-US,en",
  };
  const res = await ext("/api/file", { method: "POST", body: sent });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { id: "file" });
  assert.deepEqual(calls.find((c) => c[0] === "manager.addFile")[1], { ...sent, referrer: "" });
  assert.deepEqual(calls.find((c) => c[0] === "show"), ["show", "file"]);
});

test("/api/file leaves the optional fields out when the extension sends none", async (t) => {
  const { ext, calls } = await start(t);
  await ext("/api/file", { method: "POST", body: { url: "https://x.example/a.bin", fallbackUrl: "", acceptLanguage: "" } });
  const spec = calls.find((c) => c[0] === "manager.addFile")[1];
  assert.deepEqual(Object.keys(spec).sort(), ["cookies", "filename", "mime", "referrer", "url", "userAgent"]);
});

test("/api/import hands the file to the manager and shows it", async (t) => {
  const { ext, calls } = await start(t);
  const res = await ext("/api/import", { method: "POST", body: { filepath: "C:\\Users\\me\\Downloads\\a.png", url: "blob:x", filename: 7, mime: "image/png" } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { id: "imported", status: "done" });
  assert.deepEqual(calls.filter((c) => c[0] !== "extensionSeen"), [
    ["manager.importFile", { filepath: "C:\\Users\\me\\Downloads\\a.png", url: "blob:x", filename: "7", mime: "image/png" }],
    ["show", "imported"],
  ]);
});

test("/api/import fills missing fields with empty text, and does not show the window when asked not to", async (t) => {
  const { ext, calls } = await start(t, { settings: { showOnStart: false } });
  await ext("/api/import", { method: "POST", body: {} });
  assert.deepEqual(calls.filter((c) => c[0] !== "extensionSeen"), [["manager.importFile", { filepath: "", url: "", filename: "", mime: "" }]]);
});

test("/api/import answers an error when the manager refuses the file", async (t) => {
  const importFile = async () => {
    throw new Error("The downloaded file is no longer on disk");
  };
  const { ext, calls } = await start(t, { manager: { importFile } });
  const res = await ext("/api/import", { method: "POST", body: { filepath: "C:\\gone.bin" } });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /no longer on disk/);
  assert.equal(calls.some((c) => c[0] === "show"), false);
});

test("a playlist or channel link opens the playlist picker in the app", async (t) => {
  const { ext, calls } = await start(t);
  const open = (url) => ext("/api/playlist", { method: "POST", body: { url } });
  for (const [url, list] of [
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabc_1-2&index=4", "https://www.youtube.com/playlist?list=PLabc_1-2"],
    ["https://www.youtube.com/playlist?list=PLabc_1-2", "https://www.youtube.com/playlist?list=PLabc_1-2"],
    ["https://www.youtube.com/@3blue1brown", "https://www.youtube.com/@3blue1brown/videos"],
  ]) {
    const res = await open(url);
    assert.deepEqual(res.json, { ok: true });
    assert.deepEqual(calls.at(-1), ["playlist", list]);
  }

  const before = calls.length;
  for (const body of [{ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }, { url: "https://vimeo.com/playlist?list=PLabc" }, { url: "file:///C:/x" }, {}]) {
    const res = await ext("/api/playlist", { method: "POST", body });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /not a YouTube playlist or channel/);
  }
  const wrong = await ext("/api/playlist", { method: "POST", token: "wrong", body: { url: "https://www.youtube.com/playlist?list=PLabc" } });
  assert.equal(wrong.status, 401);
  assert.equal(calls.slice(before).filter((c) => c[0] === "playlist").length, 0);
});

test("the link grabber opens the app's picker with the links to files and the cookies for them", async (t) => {
  const { ext, calls } = await start(t);
  const res = await ext("/api/grab", {
    method: "POST",
    body: {
      page: { url: "https://files.example/list", title: "Drivers" },
      links: [{ url: "https://files.example/a.zip", text: "A" }, { url: "https://files.example/about.html" }],
      cookies: { "https://files.example": "sid=1", "https://bad.example": 42 },
      userAgent: "UA",
    },
  });
  assert.deepEqual(res.json, { ok: true, count: 1 });
  const [, g] = calls.find((c) => c[0] === "grab");
  assert.equal(g.listing.title, "Drivers");
  assert.deepEqual(g.listing.entries.map((e) => e.name), ["a.zip"]);
  assert.deepEqual(g.cookies, { "https://files.example": "sid=1" });
  assert.equal(g.userAgent, "UA");

  for (const [body, error] of [
    [{ page: { url: "https://files.example/" }, links: [{ url: "https://files.example/about.html" }] }, /no links to files/],
    [{ page: { url: "chrome://extensions" }, links: [] }, /http and https pages/],
  ]) {
    const bad = await ext("/api/grab", { method: "POST", body });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, error);
  }
  assert.equal(calls.filter((c) => c[0] === "grab").length, 1);
});

test("control calls reach the manager with a string id", async (t) => {
  const { ext, calls } = await start(t);
  for (const [path, name] of [["/api/pause", "manager.pause"], ["/api/resume", "manager.resume"], ["/api/cancel", "manager.cancel"]]) {
    const res = await ext(path, { method: "POST", body: { id: 7 } });
    assert.deepEqual(res.json, { ok: true });
    assert.deepEqual(calls.at(-1), [name, "7"]);
  }
  await ext("/api/open", { method: "POST", body: { id: "a", select: false } });
  assert.deepEqual(calls.at(-1), ["reveal", "a", false]);
});

test("a body over 1 MB or that is not a JSON object is refused", async (t) => {
  const { ext, cli, calls } = await start(t);
  const big = await ext("/api/pause", { method: "POST", body: JSON.stringify({ id: "x".repeat(1.2e6) }) });
  assert.equal(big.status, 413);
  for (const body of ['{"status":"done', '"done"', "[]", "null"]) {
    const bad = await cli("/api/cli/clear", { body });
    assert.equal(bad.status, 400, body);
    assert.match(bad.json.error, /JSON object/);
  }
  assert.deepEqual(calls.filter((c) => c[0] === "manager.clearFinished"), []);
  // The CLI and scripts may leave the body out.
  assert.equal((await cli("/api/cli/clear")).status, 200);
  assert.equal((await ext("/api/pause", { method: "PUT", body: {} })).status, 405);
});

test("a CORS preflight from the extension is answered", async (t) => {
  const { port } = await start(t);
  const res = await request(port, { method: "OPTIONS", path: "/api/download", headers: { Origin: EXT } });
  assert.equal(res.status, 204);
  assert.equal(res.headers["access-control-allow-origin"], EXT);
  assert.match(res.headers["access-control-allow-headers"], /X-Downy-Token/);
});

test("CLI requests without Origin need a valid token and do not mark the extension as seen", async (t) => {
  const { port, cli, calls } = await start(t);
  const status = await cli("/api/status", { method: "GET" });
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);

  const pause = await cli("/api/pause", { body: { id: "a" } });
  assert.equal(pause.status, 200);
  assert.deepEqual(pause.json, { ok: true });

  const wrong = await cli("/api/pause", { token: "wrong", body: { id: "a" } });
  assert.equal(wrong.status, 401);

  const noToken = await request(port, { method: "POST", path: "/api/pause", body: { id: "a" } });
  assert.equal(noToken.status, 403);

  assert.equal(calls.filter((c) => c[0] === "extensionSeen").length, 0);
});

test("/api/cli/add starts directly without prompts and validates options", async (t) => {
  const committed = [];
  const drafts = [];
  let draftError = null;
  const { cli, calls } = await start(t, {
    settings: { confirm: true, warnDuplicates: true, showOnStart: true },
    have: ["https://files.example/a.zip"],
    manager: {
      draftFile: async (spec) => {
        drafts.push(spec);
        if (draftError) throw draftError;
        return { id: "draft1", url: spec.url, filename: spec.filename || "a.zip", expected: 100 };
      },
      commit: (draft, custom) => {
        committed.push({ draft, custom });
        return { id: "added1", status: "queued", custom };
      },
    },
  });

  const targetDir = process.platform === "win32" ? "D:\\Custom" : "/tmp/custom";
  const ok = await cli("/api/cli/add", {
    body: {
      url: "https://files.example/a.zip",
      dir: targetDir,
      name: "renamed.zip",
      connections: 12,
      limit: 2048,
    },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, {
    id: "added1",
    status: "queued",
    custom: { dir: targetDir, name: "renamed.zip", connections: 12, limit: 2048 },
  });
  assert.deepEqual(drafts[0], { url: "https://files.example/a.zip", filename: "renamed.zip" });
  assert.equal(calls.filter((c) => c[0] === "prompts.openFile" || c[0] === "show" || c[0] === "extensionSeen").length, 0);

  for (const url of ["", "file:///C:/Windows/win.ini", 42]) {
    const res = await cli("/api/cli/add", { body: { url } });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "BAD_URL");
  }

  for (const body of [
    { url: "https://files.example/a.zip", dir: "relative/dir" },
    { url: "https://files.example/a.zip", dir: "\\\\server\\share" },
    { url: "https://files.example/a.zip", dir: "//server/share" },
    { url: "https://files.example/a.zip", name: "sub/file.zip" },
    { url: "https://files.example/a.zip", name: "sub\\file.zip" },
    { url: "https://files.example/a.zip", name: "   " },
    { url: "https://files.example/a.zip", connections: 0 },
    { url: "https://files.example/a.zip", connections: 33 },
    { url: "https://files.example/a.zip", connections: 2.5 },
    { url: "https://files.example/a.zip", connections: "4" },
    { url: "https://files.example/a.zip", limit: 512 },
    { url: "https://files.example/a.zip", limit: -1024 },
    { url: "https://files.example/a.zip", limit: 1024 ** 4 + 1 },
    { url: "https://files.example/a.zip", limit: "2048" },
  ]) {
    const res = await cli("/api/cli/add", { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.code, "INVALID_OPTION", JSON.stringify(body));
  }

  const zeroLimit = await cli("/api/cli/add", { body: { url: "https://files.example/b.zip", limit: 0 } });
  assert.equal(zeroLimit.status, 200);
  assert.deepEqual(committed.at(-1).custom, { limit: 0 });

  draftError = new Error("This link opens a web page, not a file");
  const failed = await cli("/api/cli/add", { body: { url: "https://files.example/page" } });
  assert.equal(failed.status, 400);
  assert.equal(failed.json.code, "DOWNLOAD_FAILED");
  assert.match(failed.json.error, /web page/);

  draftError = new Error("That is not a valid link");
  const badDraft = await cli("/api/cli/add", { body: { url: "https://files.example/bad" } });
  assert.equal(badDraft.status, 400);
  assert.equal(badDraft.json.code, "BAD_URL");
});

test("/api/cli/remove removes a stopped download and refuses unknown and running ones", async (t) => {
  const jobs = new Map([
    ["done1", { id: "done1", status: "done" }],
    ["busy1", { id: "busy1", status: "downloading" }],
  ]);
  const { cli } = await start(t, {
    manager: {
      jobs,
      runtime: new Map([["busy1", {}]]),
      get: (id) => jobs.get(id),
      _publicCached: (j) => ({ id: j.id, status: j.status }),
      remove: (id) => jobs.delete(id),
    },
  });

  for (const body of [{ id: "nope" }, {}]) {
    const missing = await cli("/api/cli/remove", { body });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, "NOT_FOUND");
  }

  const busy = await cli("/api/cli/remove", { body: { id: "busy1" } });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.code, "DOWNLOAD_ACTIVE");
  assert.match(busy.json.error, /cancel it first/i);

  const removed = await cli("/api/cli/remove", { body: { id: "done1" } });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.json, { id: "done1", status: "done" });
  assert.deepEqual([...jobs.keys()], ["busy1"]);
});

test("/api/cli/clear clears done, failed, or both and answers how many the manager removed", async (t) => {
  const { cli, calls } = await start(t);
  const bad = await cli("/api/cli/clear", { body: { status: "paused" } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, "INVALID_OPTION");
  assert.deepEqual(calls, []);

  for (const [body, scope] of [[{ status: "done" }, "done"], [{ status: "failed" }, "failed"], [{}, null]]) {
    const res = await cli("/api/cli/clear", { body });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, action: "clear", status: scope, count: 2 });
    assert.deepEqual(calls.at(-1), ["manager.clearFinished", scope]);
  }
});

test("/api/cli/pause, /api/cli/resume, and /api/cli/cancel handle single and all operations", async (t) => {
  const jobs = new Map([
    ["j1", { id: "j1", status: "downloading" }],
    ["j2", { id: "j2", status: "queued" }],
    ["j3", { id: "j3", status: "paused" }],
  ]);
  // Like the real manager, a running download stops a moment after it is told to.
  const runtime = new Map();
  const run = (id) => {
    const rt = {};
    rt.done = new Promise((resolve) => (rt.ended = resolve));
    runtime.set(id, rt);
    jobs.get(id).status = "downloading";
  };
  const stop = (j, status) => {
    const rt = runtime.get(j.id);
    if (!rt) return (j.status = status);
    setTimeout(() => {
      runtime.delete(j.id);
      j.status = status;
      rt.ended();
    }, 50);
  };
  run("j1");
  const { cli, calls } = await start(t, {
    manager: {
      jobs,
      runtime,
      get: (id) => jobs.get(id),
      _publicCached: (j) => ({ id: j.id, status: j.status }),
      pause: (id) => stop(jobs.get(id), "paused"),
      pauseAll: () => {
        for (const j of jobs.values()) stop(j, "paused");
      },
      resume: (id) => (jobs.get(id).status = "queued"),
      resumeAll: () => {
        for (const j of jobs.values()) j.status = "queued";
      },
      cancel: (id) => stop(jobs.get(id), "cancelled"),
    },
  });

  for (const path of ["/api/cli/pause", "/api/cli/resume", "/api/cli/cancel"]) {
    const missing = await cli(path, { body: { id: "nope" } });
    assert.equal(missing.status, 404, path);
    assert.equal(missing.json.code, "NOT_FOUND", path);

    const empty = await cli(path, { body: {} });
    assert.equal(empty.status, 404, path);
    assert.equal(empty.json.code, "NOT_FOUND", path);
  }

  const pausedOne = await cli("/api/cli/pause", { body: { id: "j1" } });
  assert.equal(pausedOne.status, 200);
  assert.deepEqual(pausedOne.json, { id: "j1", status: "paused" });

  const resumedOne = await cli("/api/cli/resume", { body: { id: "j1" } });
  assert.equal(resumedOne.status, 200);
  assert.deepEqual(resumedOne.json, { id: "j1", status: "queued" });

  run("j1");
  const pausedAll = await cli("/api/cli/pause", { body: { all: true } });
  assert.equal(pausedAll.status, 200);
  assert.deepEqual(pausedAll.json, { ok: true, action: "pause", all: true, count: 2 });
  assert.equal(jobs.get("j1").status, "paused", "the answer waits for the running download to stop");

  const resumedAll = await cli("/api/cli/resume", { body: { all: true } });
  assert.equal(resumedAll.status, 200);
  assert.deepEqual(resumedAll.json, { ok: true, action: "resume", all: true, count: 3 });

  run("j2");
  const cancelled = await cli("/api/cli/cancel", { body: { id: "j2" } });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(cancelled.json, { id: "j2", status: "cancelled" });

  assert.equal(calls.filter((c) => c[0] === "extensionSeen").length, 0);
});
