const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Limiter, tightest } = require("../src/main/limiter");
const { downloadStream, streamDone, AbortError } = require("../src/main/segmented");
const { Manager } = require("../src/main/manager");
const { Settings } = require("../src/main/settings");
const { tempDir, fileServer, randomBytes, sleep } = require("./helpers");

const MB = 1024 * 1024;

const pending = (p) => Promise.race([p.then(() => false), sleep(0).then(() => true)]);

// How long a take takes, in milliseconds.
async function timed(p) {
  const t0 = performance.now();
  await p;
  return performance.now() - t0;
}

test("a limiter with rate 0 lets every chunk through at once", async () => {
  const lim = new Limiter(0);
  assert.equal(lim.rate, 0);
  assert.equal(await timed(Promise.all([lim.take(100 * MB), lim.take(100 * MB)])) < 50, true);
  lim.charge(100 * MB); // nothing to charge against
  assert.equal(await timed(lim.take(1)) < 50, true);
});

test("waiters go in the order they asked", async () => {
  const lim = new Limiter(4 * MB);
  const order = [];
  // The bucket starts full with a quarter second of bytes, so the first two chunks go at once and the others queue.
  const asks = [0, 1, 2, 3].map((i) => lim.take(512 * 1024).then(() => order.push(i)));
  await Promise.all(asks);
  assert.deepEqual(order, [0, 1, 2, 3]);
});

test("a chunk bigger than the bucket still passes, and the next one pays for it", async () => {
  const lim = new Limiter(MB); // the bucket holds 256 KiB
  assert.equal(await timed(lim.take(512 * 1024)) < 50, true, "the first chunk goes at once");
  // 256 KiB of debt at 1 MiB/s is a quarter second.
  const wait = await timed(lim.take(512 * 1024));
  assert.ok(wait > 200 && wait < 450, `the second chunk waited ${wait.toFixed(0)} ms`);
});

test("a waiter whose signal aborts rejects with AbortError and the others are not held up", async () => {
  const lim = new Limiter(MB);
  await lim.take(512 * 1024); // 256 KiB of debt, a quarter second at 1 MiB/s
  const ctrl = new AbortController();
  const blocked = lim.take(256 * 1024, ctrl.signal);
  const next = lim.take(1024);
  assert.equal(await pending(blocked), true);
  ctrl.abort();
  await assert.rejects(blocked, AbortError);
  // The next waiter pays the debt only. Had the dead waiter kept its place, it would also wait for its 256 KiB, another quarter second.
  const wait = await timed(next);
  assert.ok(wait < 400, `the next waiter waited ${wait.toFixed(0)} ms`);
  await assert.rejects(lim.take(1, ctrl.signal), AbortError, "a signal that is already aborted rejects at once");
});

test("setRate takes effect at once for waiters that are already queued", async () => {
  const lim = new Limiter(64 * 1024); // 16 KiB bucket, so a 1 MiB chunk is 16 s of debt
  await lim.take(MB);
  const blocked = lim.take(1024);
  assert.equal(await pending(blocked), true);
  const t0 = performance.now();
  lim.setRate(64 * MB);
  await blocked;
  assert.ok(performance.now() - t0 < 200, "the waiter left within a moment of the faster rate");
});

test("setRate to 0 releases every waiter", async () => {
  const lim = new Limiter(64 * 1024);
  await lim.take(MB);
  const waiting = [lim.take(MB), lim.take(MB), lim.take(MB)];
  assert.equal(await pending(Promise.all(waiting)), true);
  lim.setRate(0);
  assert.equal(await timed(Promise.all(waiting)) < 50, true);
  assert.equal(lim.rate, 0);
});

test("a rate that is not a positive number means no limit", () => {
  for (const bad of [-5, NaN, Infinity, "fast", undefined, null]) assert.equal(new Limiter(bad).rate, 0, String(bad));
  assert.equal(new Limiter(1234).rate, 1234);
});

test("charge makes the next waiter wait for bytes that passed elsewhere", async () => {
  const lim = new Limiter(4 * MB); // the bucket holds 1 MiB
  lim.charge(1.5 * MB); // 0.5 MiB of debt is 125 ms at 4 MiB/s
  const wait = await timed(lim.take(1024));
  assert.ok(wait > 90 && wait < 300, `waited ${wait.toFixed(0)} ms`);
});

test("tightest picks the smallest rate that is set", () => {
  assert.equal(tightest(0, 0), 0);
  assert.equal(tightest(undefined, 5), 5);
  assert.equal(tightest(300, 100, 0), 100);
});

// ---------------------------------------------------------------- settings

test("the speed limit is off by default, and its size is kept between 1 KB/s and 1 TB/s", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  assert.equal(s.get().limitOn, false);
  assert.equal(s.get().speedLimit, 5 * MB);
  assert.equal(s.get().limitUnit, "MB");
  assert.equal(s.set({ limitOn: 1, speedLimit: 12.6 * MB, limitUnit: "KB" }).limitOn, true);
  assert.equal(s.get().speedLimit, Math.round(12.6 * MB));
  assert.equal(s.set({ speedLimit: 10 }).speedLimit, 1024);
  assert.equal(s.set({ speedLimit: -3 }).speedLimit, 1024);
  assert.equal(s.set({ speedLimit: 1e15 }).speedLimit, 1024 ** 4);
  assert.equal(s.set({ speedLimit: "fast" }).speedLimit, 1024 ** 4, "text that is not a number leaves the value alone");
  assert.equal(new Settings(dir).get().limitUnit, "KB", "the choice is saved");
});

// ------------------------------------------------- downloads under a limit

test("pausing a throttled download resumes from saved progress without restarting", async (t) => {
  const body = randomBytes(12 * MB + 17);
  const { base } = await fileServer(t, { "/v": { body } });
  const dir = tempDir(t);
  const st = { url: `${base}/v`, headers: {}, path: path.join(dir, "resume.bin"), size: 0, segments: null };
  const lim = new Limiter(2 * MB);
  const ctrl1 = new AbortController();
  let bytes1 = 0;

  const run1 = downloadStream(st, {
    connections: 8,
    signal: ctrl1.signal,
    onBytes: (n) => (bytes1 += n),
    throttle: (n, s) => lim.take(n, s),
    refresh: async () => {},
  });
  await sleep(1000);
  ctrl1.abort();
  await assert.rejects(run1, AbortError);

  let bytes2 = 0;
  await downloadStream(st, {
    connections: 8,
    signal: new AbortController().signal,
    onBytes: (n) => (bytes2 += n),
    refresh: async () => {},
  });

  assert.ok(fs.readFileSync(st.path).equals(body), "resumed file must match source byte-for-byte");
  assert.equal(streamDone(st), true, "stream must be marked done after resume");
  assert.ok(bytes1 > 0 && bytes2 > 0 && bytes2 < body.length, `second run counted ${bytes2} B of ${body.length} B after ${bytes1} B in first run`);
});

test("work stealing splits slow tails even when a limiter caps total throughput", async (t) => {
  const body = randomBytes(12 * MB);
  const slow = 512 * 1024;
  const { base } = await fileServer(t, { "/v": { body } }, { rate: { "127.0.0.1": slow } });
  const dir = tempDir(t);
  const st = { url: `${base}/v`, headers: {}, path: path.join(dir, "steal.bin"), size: 0, segments: null };
  const routes = [
    { name: "Slow", address: "127.0.0.1", primary: true },
    { name: "Fast", address: "127.0.0.2", primary: false },
  ];
  const lim = new Limiter(6 * MB);
  const initialCount = 2 * routes.length;
  const t0 = performance.now();

  await downloadStream(st, {
    connections: 2,
    routes,
    signal: new AbortController().signal,
    onBytes: () => {},
    throttle: (n, s) => lim.take(n, s),
    refresh: async () => {},
  });
  const took = performance.now() - t0;
  const alone = (body.length / initialCount / slow) * 1000;

  assert.ok(fs.readFileSync(st.path).equals(body), "downloaded file must match source");
  assert.equal(streamDone(st), true, "stream must finish completely");
  assert.ok(st.segments.length > initialCount, `segments grew from ${initialCount} to ${st.segments.length} via work stealing`);
  assert.ok(took < alone / 2, `finished in ${took.toFixed(0)} ms, faster than waiting ${alone} ms on slow route`);
});

test("Manager setLimit persists job cap, clears invalid values, and computes ytdlpRate", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "downy-mgr-limit-"));
  const dataDir = path.join(root, "data");
  const settings = new Settings(root);
  const managers = [];
  t.after(async () => {
    for (const m of managers) await m.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });

  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "downloads.json"), JSON.stringify([
    { id: "j1", status: "paused", kind: "video", mode: "ytdlp", created: 1, order: 1, streams: [] },
  ]));

  const m1 = new Manager({ dataDir, cache: {}, settings });
  managers.push(m1);

  assert.equal(m1.ytdlpRate(m1.get("j1"), 4), 0, "ytdlpRate is 0 with no global or job cap");

  m1.setLimit("j1", 512 * 1024);
  assert.equal(m1.get("j1").limit, 512 * 1024, "setLimit stores the cap on the job");
  assert.equal(m1.public(m1.get("j1")).limit, 512 * 1024, "public() reports the stored limit");

  const m2 = new Manager({ dataDir, cache: {}, settings });
  managers.push(m2);
  assert.equal(m2.public(m2.get("j1")).limit, 512 * 1024, "per-download limit survives save and reload");

  settings.set({ limitOn: true, speedLimit: 5 * MB });
  assert.equal(m2.ytdlpRate(m2.get("j1"), 4), Math.floor((512 * 1024) / 4), "ytdlpRate uses job cap when smaller than global");

  m2.setLimit("j1", 10 * MB);
  assert.equal(m2.ytdlpRate(m2.get("j1"), 4), Math.floor((5 * MB) / 4), "ytdlpRate uses global cap when smaller than job");

  m2.setLimit("j1", 10000);
  assert.equal(m2.ytdlpRate(m2.get("j1"), 3), 3333, "ytdlpRate floors per-connection rate");

  assert.equal(m2.ytdlpRate({ ...m2.get("j1"), clip: { start: 5, end: 15 } }, 4), 0, "ytdlpRate is 0 for a clip");

  for (const bad of [0, -1024, "fast", NaN, null]) {
    m2.setLimit("j1", 2 * MB);
    m2.setLimit("j1", bad);
    assert.equal(m2.public(m2.get("j1")).limit, 0, `setLimit(${String(bad)}) clears the job cap`);
  }
  assert.equal(m2.ytdlpRate(m2.get("j1"), 4), Math.floor((5 * MB) / 4), "clearing job cap leaves global cap in ytdlpRate");

  settings.set({ limitOn: false });
  assert.equal(m2.ytdlpRate(m2.get("j1"), 4), 0, "turning global limit off brings ytdlpRate back to 0");
});
