const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { once, EventEmitter } = require("events");
const childProcess = require("child_process");

// manager.js takes spawn when it loads, so the fake goes in first for the yt-dlp test.
let fakeSpawn = null;
const realSpawn = childProcess.spawn;
childProcess.spawn = (...args) => (fakeSpawn ? fakeSpawn(...args) : realSpawn(...args));

const { fileServer, rawServer, randomBytes } = require("./helpers");
const { manager, savedRows, rowsFor, filesFor, statuses, settle, until } = require("./manager-helpers");
const tools = require("../src/main/tools");

const MB = 1024 * 1024;

function netDropError(code = "ENETUNREACH") {
  const cause = Object.assign(new Error(`connect ${code}`), { code });
  return Object.assign(new TypeError("fetch failed"), { cause });
}

test("an outage moves the active download to offline, holds the queue, keeps progress, and resumes automatically", async (t) => {
  const bodyA = randomBytes(2 * MB);
  const bodyB = randomBytes(512 * 1024);
  let drop = false;
  let online = true;
  const { base, log } = await rawServer(t, (req, res) => {
    if (drop) {
      res.socket.destroy();
      return;
    }
    const body = req.url === "/a.bin" ? bodyA : bodyB;
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || "");
    if (m) {
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), body.length - 1);
      res.writeHead(206, {
        "Content-Type": "application/octet-stream",
        "Content-Range": `bytes ${start}-${end}/${body.length}`,
        "Content-Length": end - start + 1,
        "Accept-Ranges": "bytes",
      });
      if (req.url === "/a.bin" && start === 0 && end > 0) {
        const mid = Math.min(end + 1, Math.floor(body.length / 2));
        res.write(body.subarray(start, start + mid));
        setTimeout(() => {
          drop = true;
          online = false;
          res.destroy();
        }, 20);
        return;
      }
      return res.end(body.subarray(start, end + 1));
    }
    res.writeHead(200, { "Content-Length": body.length });
    res.end(body);
  });

  const { m } = manager(t, {
    settings: { connections: 1, maxActive: 1 },
    checkOnline: async () => online,
    netPollMs: 30,
  });
  m.commit(rowsFor(base, ["a", "b"])[0]);
  m.commit(rowsFor(base, ["a", "b"])[1]);

  await until(m, (s) => s.a === "offline");
  assert.equal(m.get("a").status, "offline");
  assert.equal(m.get("a").error, "");
  assert.ok(m.get("a").downloaded > 0, "keeps saved progress");
  assert.equal(m.get("b").status, "queued");

  await settle();
  assert.equal(m.get("b").status, "queued", "queue must not start b during outage");
  assert.equal(log.some((r) => r.url === "/b.bin"), false, "b was never requested during outage");

  const doneA = new Promise((resolve) => {
    const onDone = (d) => {
      if (d.id === "a") {
        m.off("finished", onDone);
        resolve(d);
      }
    };
    m.on("finished", onDone);
  });
  const doneB = new Promise((resolve) => {
    const onDone = (d) => {
      if (d.id === "b") {
        m.off("finished", onDone);
        resolve(d);
      }
    };
    m.on("finished", onDone);
  });

  drop = false;
  online = true;
  const [a, b] = await Promise.all([doneA, doneB]);
  assert.ok(fs.readFileSync(a.filepath).equals(bodyA));
  assert.ok(fs.readFileSync(b.filepath).equals(bodyB));
  const resumed = log.filter((r) => r.url === "/a.bin" && /^bytes=\d+-/.test(r.headers.range || "") && !r.headers.range.startsWith("bytes=0-"));
  assert.ok(resumed.length >= 1, "resumed from saved progress after reconnect");
});

test("a site that is down while the internet works still fails and the queue moves on", async (t) => {
  const { base } = await fileServer(t, { "/b.bin": { body: randomBytes(1024) } });
  const origFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("/down.bin")) throw netDropError("ECONNREFUSED");
    return origFetch(url, init);
  });

  const { m } = manager(t, {
    settings: { connections: 1, maxActive: 1 },
    checkOnline: async () => true,
    netPollMs: 30,
  });
  const failed = once(m, "failed");
  const finished = once(m, "finished", { signal: AbortSignal.timeout(5000) });
  m.commit(rowsFor(base, ["down"])[0]);
  m.commit(rowsFor(base, ["b"])[0]);

  const [errJob] = await failed;
  assert.equal(errJob.id, "down");
  assert.equal(errJob.status, "error");
  const [okJob] = await finished;
  assert.equal(okJob.id, "b");
  assert.equal(okJob.status, "done");
});

test("pause, cancel and remove work on an offline download", async (t) => {
  const body = randomBytes(1024);
  const { base } = await fileServer(t, { "/a.bin": { body }, "/b.bin": { body }, "/c.bin": { body } });
  let online = false;
  const { m } = manager(t, {
    saved: rowsFor(base, ["a", "b", "c"], { status: "offline", downloaded: 256 }),
    checkOnline: async () => online,
    netPollMs: 30,
  });

  assert.deepEqual(statuses(m), { a: "offline", b: "offline", c: "offline" });
  m.pause("a");
  assert.equal(m.get("a").status, "paused");
  m.cancel("b");
  assert.equal(m.get("b").status, "cancelled");
  m.remove("c");
  assert.equal(m.get("c"), undefined);

  online = true;
  await settle();
  assert.equal(m.get("a").status, "paused", "a paused download stays paused after reconnect");
  assert.equal(m.get("b").status, "cancelled");
});

test("an offline download on the schedule respects stop times", async (t) => {
  const { base } = await fileServer(t, filesFor(["a", "b"]));
  const { m } = manager(t, {
    saved: [
      rowsFor(base, ["a"], { status: "offline", onSchedule: true })[0],
      rowsFor(base, ["b"], { status: "offline", onSchedule: true })[0],
    ],
    checkOnline: async () => false,
    netPollMs: 1000,
  });

  assert.equal(m.pendingScheduled().length, 2, "offline scheduled jobs stay pending on the schedule");
  m.parkScheduled(true);
  assert.equal(m.get("a").status, "scheduled");
  assert.equal(m.get("a").onSchedule, true);
  assert.equal(m.get("b").status, "scheduled");

  m.get("b").status = "offline";
  m.parkScheduled(false);
  assert.equal(m.get("a").status, "paused");
  assert.equal(m.get("a").onSchedule, undefined);
  assert.equal(m.get("b").status, "paused");
  assert.equal(m.get("b").onSchedule, undefined);
});

test("offline status and progress survive an app restart and resume once online", async (t) => {
  const body = randomBytes(2048);
  const { base } = await fileServer(t, { "/a.bin": { body } });
  const first = manager(t, {
    saved: rowsFor(base, ["a"], { status: "offline", downloaded: 512 }),
    checkOnline: async () => false,
    netPollMs: 30,
  });
  first.m.save();
  assert.equal(savedRows(first.dataDir)[0].status, "offline");
  await first.m.shutdown();

  const second = manager(t, {
    root: first.root,
    checkOnline: async () => true,
    netPollMs: 30,
  });
  const [done] = await once(second.m, "finished", { signal: AbortSignal.timeout(5000) });
  assert.equal(done.id, "a");
  assert.ok(fs.readFileSync(done.filepath).equals(body));
});

test("speed limit still applies when an offline download resumes", async (t) => {
  const body = randomBytes(2048);
  const { base } = await fileServer(t, { "/a.bin": { body } });
  let online = false;
  const { m } = manager(t, {
    saved: rowsFor(base, ["a"], { status: "offline", limit: 64 * 1024 }),
    checkOnline: async () => online,
    netPollMs: 30,
  });
  assert.equal(m.get("a").limit, 64 * 1024);
  const finished = once(m, "finished", { signal: AbortSignal.timeout(5000) });
  online = true;
  const [done] = await finished;
  assert.equal(done.limit, 64 * 1024);
});

test("yt-dlp network failure enters offline while offline, and HTTP 404 still fails", async (t) => {
  let online = false;
  let calls = 0;
  let mode = "dns";
  t.mock.method(tools, "find", (name) => name);
  t.mock.method(tools, "jsRuntimeArgs", () => []);
  t.after(() => {
    fakeSpawn = null;
  });
  fakeSpawn = () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 99999;
    proc.exitCode = null;
    proc.kill = () => {};
    calls++;
    process.nextTick(() => {
      if (mode === "dns" && calls === 1) {
        proc.stderr.emit("data", "ERROR: [youtube] abc: Unable to download API page: Failed to resolve 'www.youtube.com' ([Errno 11001] getaddrinfo failed)\n");
        proc.exitCode = 1;
        proc.emit("close", 1);
      } else if (mode === "404") {
        proc.stderr.emit("data", "ERROR: [youtube] xyz: HTTP Error 404: Not Found\n");
        proc.exitCode = 1;
        proc.emit("close", 1);
      } else {
        proc.stdout.emit("data", "DOWNY_FILE|C:\\fake\\out.mp4\n");
        proc.exitCode = 0;
        proc.emit("close", 0);
      }
    });
    return proc;
  };

  const { m } = manager(t, {
    checkOnline: async () => online,
    netPollMs: 30,
  });
  const ytJob = {
    id: "y1", url: "https://www.youtube.com/watch?v=abc", source: "youtube", kind: "video",
    title: "Test video", folder: "1080p", label: "1080p", selector: "18", mode: "ytdlp",
    streams: [], expected: 1000, downloaded: 400, speed: 0, eta: null,
    status: "queued", error: "", filepath: "", created: 1000, order: 1,
  };
  m.commit(ytJob);
  await until(m, (s) => s.y1 === "offline");
  assert.equal(m.get("y1").downloaded, 400, "keeps progress across offline wait");

  const done = once(m, "finished", { signal: AbortSignal.timeout(5000) });
  online = true;
  await done;
  assert.equal(m.get("y1").status, "done");

  mode = "404";
  online = false;
  const failed = once(m, "failed", { signal: AbortSignal.timeout(5000) });
  m.commit({ ...ytJob, id: "y2", url: "https://www.youtube.com/watch?v=xyz", status: "queued", downloaded: 0, order: 2 });
  const [err] = await failed;
  assert.equal(err.id, "y2");
  assert.equal(err.status, "error");
});

test("pausing the last offline download clears offline mode and stops polling", async (t) => {
  const body = randomBytes(1024);
  const { base } = await fileServer(t, { "/a.bin": { body } });
  let checks = 0;
  const { m } = manager(t, {
    saved: rowsFor(base, ["a"], { status: "offline", downloaded: 256 }),
    checkOnline: async () => {
      checks++;
      return false;
    },
    netPollMs: 30,
  });
  assert.equal(m.offline, true);
  m.pause("a");
  assert.equal(m.offline, false);
  assert.equal(m.netTimer, null);
  const before = checks;
  await settle();
  assert.equal(checks, before, "stopped polling once nothing waited for connection");
});

test("a single-connection download without Range support waits offline and restarts when back online", async (t) => {
  const body = randomBytes(256 * 1024);
  let drop = true;
  let online = false;
  const { base } = await rawServer(t, (req, res) => {
    if (drop) {
      res.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": body.length });
    res.end(body);
  });
  const { m } = manager(t, {
    settings: { connections: 1, maxActive: 1 },
    checkOnline: async () => online,
    netPollMs: 30,
  });
  const draft = rowsFor(base, ["s"])[0];
  draft.resumable = false;
  draft.streams[0].ranges = false;
  draft.streams[0].size = body.length;
  m.commit(draft);
  await until(m, (s) => s.s === "offline");
  assert.equal(m.get("s").status, "offline");

  const done = once(m, "finished", { signal: AbortSignal.timeout(5000) });
  drop = false;
  online = true;
  const [saved] = await done;
  assert.ok(fs.readFileSync(saved.filepath).equals(body));
});

test("a batch does not emit batch-finished while a file waits for connection", async (t) => {
  const { base } = await fileServer(t, filesFor(["a", "b"]));
  let finishedEvents = 0;
  const { m } = manager(t, {
    saved: [
      rowsFor(base, ["a"], { status: "done", batch: "b1", batchIndex: 1, batchAt: 1000, batchMode: "one" })[0],
      rowsFor(base, ["b"], { status: "offline", batch: "b1", batchIndex: 2, batchAt: 1000, batchMode: "one" })[0],
    ],
    checkOnline: async () => false,
    netPollMs: 1000,
  });
  m.on("batch-finished", () => finishedEvents++);
  m.batchEnded("b1");
  assert.equal(finishedEvents, 0);
});

test("reconnect poller keeps polling after a transient checkOnline throw", async (t) => {
  const body = randomBytes(1024);
  const { base } = await fileServer(t, { "/a.bin": { body } });
  let calls = 0;
  const { m } = manager(t, {
    saved: rowsFor(base, ["a"], { status: "offline", downloaded: 256 }),
    checkOnline: async () => {
      if (++calls === 1) throw new Error("SystemError: networkInterfaces failed");
      return true;
    },
    netPollMs: 30,
  });
  const [done] = await once(m, "finished", { signal: AbortSignal.timeout(5000) });
  assert.equal(done.id, "a");
  assert.ok(calls >= 2);
});

test("segmented worker fails fast into offline instead of waiting through retries", async (t) => {
  const { base } = await fileServer(t, { "/a.bin": { body: randomBytes(1024) } });
  let attempts = 0;
  const origFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("/drop.bin")) {
      attempts++;
      throw netDropError("EAI_AGAIN");
    }
    return origFetch(url, init);
  });

  const { m } = manager(t, {
    settings: { connections: 1, maxActive: 1 },
    checkOnline: async () => false,
    netPollMs: 5000,
  });
  const started = Date.now();
  m.commit({
    ...rowsFor(base, ["drop"])[0],
    streams: [{ ...rowsFor(base, ["drop"])[0].streams[0], url: `${base}/drop.bin`, size: 1024, ranges: true }],
  });
  await until(m, (s) => s.drop === "offline");
  assert.equal(attempts, 1, "stopped on first offline failure instead of burning 8 retries");
  assert.ok(Date.now() - started < 2000, "moved to offline immediately");
});
