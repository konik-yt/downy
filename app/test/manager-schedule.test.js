const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { once } = require("events");
const { fileServer, randomBytes } = require("./helpers");
const { manager, savedRows, rowsFor, filesFor, at, statuses, askedFor, settle, savedNames, until } = require("./manager-helpers");

// Saved downloads that wait for the schedule, in the order of their ids.
const scheduledRows = (base, ids) =>
  rowsFor(base, ids, { status: "scheduled", onSchedule: true }).map((r, k) => ({ ...r, order: k + 1 }));

const view = (m, id) => m.list().find((d) => d.id === id);

test("a download added to the schedule waits, alone or as a batch, while others start as usual", async (t) => {
  const srv = await fileServer(t, filesFor(["a", "b", "c", "d"]));
  const { m, dataDir } = manager(t, { settings: { maxActive: 3 } });
  const draft = (x) => m.draftFile({ url: `${srv.base}${at(x)}` });
  const [a, b, c, d] = [await draft("a"), await draft("b"), await draft("c"), await draft("d")];
  const before = srv.log.length;

  const one = m.commit(a, { schedule: true });
  const { downloads } = m.commitBatch([b, c], { dir: "", schedule: true }, "one");
  await settle();
  assert.deepEqual([one, ...downloads].map((x) => [x.status, x.scheduled]), [["scheduled", true], ["scheduled", true], ["scheduled", true]]);
  assert.equal(srv.log.length, before, "no scheduled file asked the server for anything");
  assert.deepEqual(savedRows(dataDir).map((r) => [r.status, r.onSchedule]), [["scheduled", true], ["scheduled", true], ["scheduled", true]]);

  const plain = m.commit(d);
  assert.deepEqual([plain.status, plain.scheduled], ["downloading", false]);
  await srv.asked(at("d"), 2);
  assert.deepEqual([...new Set(srv.log.slice(before).map((r) => r.path))], [at("d")]);
});

test("releaseScheduled queues the scheduled files in their order and starts as many as the setting allows", async (t) => {
  const ids = ["a", "b", "c"];
  const srv = await fileServer(t, filesFor(ids, { hold: true }));
  const rows = scheduledRows(srv.base, ids);
  [3, 1, 2].forEach((order, k) => (rows[k].order = order));
  const { m, dataDir } = manager(t, { saved: rows, settings: { maxActive: 2 } });
  m.schedule();
  await settle();
  assert.deepEqual(askedFor(srv), [], "the line has no scheduled files");

  assert.deepEqual(m.releaseScheduled(), ["b", "c", "a"]);
  await Promise.all(["b", "c"].map((x) => srv.asked(at(x))));
  await settle();
  assert.deepEqual(askedFor(srv).sort(), ["b", "c"]);
  assert.deepEqual(statuses(m), { a: "queued", b: "downloading", c: "downloading" });
  assert.equal(view(m, "a").scheduled, true, "a waiting file stays on the schedule");
  assert.deepEqual(m.releaseScheduled(), []);
  assert.deepEqual(m.pendingScheduled().map((j) => j.id).sort(), ids);

  const saved = savedNames(m, 3);
  for (const id of ids) srv.release(at(id));
  await saved;
  assert.deepEqual(m.pendingScheduled(), []);
  assert.ok(m.list().every((d) => d.status === "done" && !d.scheduled));
  m.save();
  assert.ok(savedRows(dataDir).every((r) => !("onSchedule" in r)));
});

test("a scheduled file that fails leaves the schedule", async (t) => {
  const srv = await fileServer(t, {});
  const { m } = manager(t, { saved: scheduledRows(srv.base, ["gone"]) });
  m.releaseScheduled();
  await until(m, (s) => s.gone === "error");
  assert.equal(view(m, "gone").scheduled, false);
  assert.deepEqual(m.pendingScheduled(), []);
});

test("parkScheduled(true) sends waiting and running files back to waiting for the next start", async (t) => {
  const ids = ["a", "b"];
  const srv = await fileServer(t, filesFor(ids, { hold: true }));
  const { m, dataDir } = manager(t, { saved: scheduledRows(srv.base, ids), settings: { maxActive: 1 } });
  m.releaseScheduled();
  await srv.asked(at("a"));
  assert.deepEqual(statuses(m), { a: "downloading", b: "queued" });

  m.parkScheduled(true);
  assert.equal(statuses(m).b, "scheduled");
  await until(m, (s) => s.a === "scheduled");
  m.parkScheduled(true);
  assert.deepEqual(statuses(m), { a: "scheduled", b: "scheduled" });
  assert.ok(m.list().every((d) => d.scheduled));
  m.save();
  assert.deepEqual(savedRows(dataDir).map((r) => [r.status, r.onSchedule]), [["scheduled", true], ["scheduled", true]]);
  await settle();
  assert.deepEqual(askedFor(srv), ["a"], "stopping starts nothing");

  assert.deepEqual(m.releaseScheduled(), ["a", "b"]);
  await srv.asked(at("a"), 2);
});

test("a scheduled download that is stopped keeps its progress and part file, and the next start goes on from there", async (t) => {
  const body = randomBytes(200 * 1024);
  const srv = await fileServer(t, { "/a.bin": { body } }, { rate: { "127.0.0.1": 100 * 1024 } });
  const { m } = manager(t, { saved: scheduledRows(srv.base, ["a"]) });
  m.releaseScheduled();
  await until(m, () => view(m, "a").progress > 0);
  m.parkScheduled(true);
  await until(m, (s) => s.a === "scheduled");

  const [stream] = m.get("a").streams;
  const stopped = stream.segments[0].pos;
  assert.ok(stopped > 0 && stopped < body.length, `stopped at ${stopped} of ${body.length}`);
  assert.ok(view(m, "a").progress > 0 && view(m, "a").progress < 1);
  assert.ok(fs.existsSync(stream.path), "the part file stays");

  const before = srv.log.length;
  const finished = once(m, "finished", { signal: AbortSignal.timeout(10000) });
  m.releaseScheduled();
  const [done] = await finished;
  assert.equal(srv.log[before].range, `bytes=${stopped}-${body.length - 1}`);
  assert.ok(fs.readFileSync(done.filepath).equals(body));
  assert.equal(done.scheduled, false);
});

test("parkScheduled(false) pauses waiting and running files and takes them off the schedule", async (t) => {
  const ids = ["a", "b"];
  const srv = await fileServer(t, filesFor(ids, { hold: true }));
  const { m, dataDir } = manager(t, { saved: scheduledRows(srv.base, ids), settings: { maxActive: 1 } });
  m.releaseScheduled();
  await srv.asked(at("a"));

  m.parkScheduled(false);
  assert.equal(statuses(m).b, "paused");
  await until(m, (s) => s.a === "paused");
  assert.deepEqual(m.pendingScheduled(), []);
  assert.ok(m.list().every((d) => !d.scheduled));
  m.save();
  assert.ok(savedRows(dataDir).every((r) => !("onSchedule" in r)));

  assert.deepEqual(m.releaseScheduled(), []);
  await settle();
  assert.deepEqual(askedFor(srv), ["a"]);
});

test("parkScheduled(false) also pauses files that a restart put back to waiting for the start", async (t) => {
  const { m } = manager(t, { saved: scheduledRows("http://127.0.0.1:9/", ["a", "b"]) });
  m.parkScheduled(false);
  assert.deepEqual(statuses(m), { a: "paused", b: "paused" });
  assert.deepEqual(m.pendingScheduled(), []);
});

test("pause, Start now and cancel take a scheduled file off the schedule", async (t) => {
  const ids = ["p", "s", "x", "r", "q"];
  const srv = await fileServer(t, filesFor(ids, { hold: true }));
  const { m } = manager(t, { saved: scheduledRows(srv.base, ids), settings: { maxActive: 4 } });
  m.pause("p");
  m.cancel("x");
  m.resume("s");
  await srv.asked(at("s"));
  assert.deepEqual(statuses(m), { p: "paused", s: "downloading", x: "cancelled", r: "scheduled", q: "scheduled" });
  assert.deepEqual(m.pendingScheduled().map((j) => j.id), ["r", "q"]);
  assert.deepEqual(m.releaseScheduled(), ["r", "q"]);
  await Promise.all(["r", "q"].map((x) => srv.asked(at(x))));

  // A pause by hand ends as paused even when the stop time got to the file first.
  m.pause("r");
  m.parkScheduled(true);
  m.pause("q");
  await until(m, (s) => s.r === "paused" && s.q === "paused");
  assert.ok(m.list().every((d) => !d.scheduled));
  assert.deepEqual(m.releaseScheduled(), []);
});

test("quitting in the middle of a scheduled run leaves the files waiting for the next start", async (t) => {
  const ids = ["a", "b"];
  const srv = await fileServer(t, filesFor(ids, { hold: true }));
  const before = manager(t, { saved: scheduledRows(srv.base, ids), settings: { maxActive: 1 } });
  before.m.releaseScheduled();
  await srv.asked(at("a"));
  await before.m.shutdown({ resume: true });
  assert.deepEqual(statuses(before.m), { a: "scheduled", b: "queued" });

  const { m } = manager(t, { root: before.root, settings: { maxActive: 1 } });
  assert.deepEqual(statuses(m), { a: "scheduled", b: "scheduled" });
  m.schedule();
  await settle();
  assert.deepEqual(askedFor(srv), ["a"], "Downy starting again outside the schedule starts nothing");
  assert.deepEqual(m.releaseScheduled(), ["a", "b"]);
  await srv.asked(at("a"), 2);
});

// main.js destroys the tray once shutdown() returns. An "update" after that reaches updateTray, which throws, and
// Electron answers an uncaught error in the main process with a dialog nobody closes, so Downy never exits.
test("a download that stops for the quit sends no update after shutdown", async (t) => {
  const srv = await fileServer(t, filesFor(["a"], { hold: true }));
  const { m } = manager(t, { saved: scheduledRows(srv.base, ["a"]) });
  m.releaseScheduled();
  await srv.asked(at("a"));
  await m.shutdown();
  assert.equal(statuses(m).a, "scheduled");

  const updates = [];
  m.on("update", (list) => updates.push(list));
  await new Promise((resolve) => setTimeout(resolve, 400)); // changed() waits 150 ms before it emits
  assert.deepEqual(updates, []);
});

test("saved scheduled files stay scheduled and saved waiting or running ones on the schedule go back to it", async (t) => {
  const ids = ["w", "i", "q", "r"];
  const srv = await fileServer(t, filesFor(ids));
  const rows = rowsFor(srv.base, ids);
  Object.assign(rows[0], { status: "queued", onSchedule: true });
  Object.assign(rows[1], { status: "downloading", onSchedule: true });
  rows[3].status = "downloading";
  const { m } = manager(t, { saved: rows });
  assert.deepEqual(statuses(m), { w: "scheduled", i: "scheduled", q: "queued", r: "paused" });
  const saved = savedNames(m, 1);
  m.schedule();
  assert.deepEqual(await saved, ["q.bin"]);
  await settle();
  assert.deepEqual(askedFor(srv), ["q"]);
});

test("pause all, resume all, move and one by one batches leave scheduled files alone", async (t) => {
  const srv = await fileServer(t, filesFor(["s", "p", "q"], { hold: true }));
  const rows = rowsFor(srv.base, ["s", "p", "q"]);
  Object.assign(rows[0], { status: "scheduled", onSchedule: true });
  rows[1].status = "paused";
  const { m } = manager(t, { saved: rows, settings: { maxActive: 3 } });
  m.pauseAll();
  assert.deepEqual(statuses(m), { s: "scheduled", p: "paused", q: "paused" });
  m.resumeAll();
  await Promise.all(["p", "q"].map((x) => srv.asked(at(x))));
  m.move("s", "q");
  assert.throws(() => m.startBatch(["s"]), /Pick waiting, paused or failed files/);
  await settle();
  assert.deepEqual(statuses(m), { s: "scheduled", p: "downloading", q: "downloading" });
  assert.deepEqual(m.list().filter((d) => d.scheduled).map((d) => d.id), ["s"]);
  assert.deepEqual(askedFor(srv).sort(), ["p", "q"]);
});

test("a batch is not reported finished while one of its files waits for the schedule", async (t) => {
  const srv = await fileServer(t, filesFor(["a", "b"]));
  const rows = rowsFor(srv.base, ["a", "b"]).map((r, k) => ({ ...r, order: k + 1, batch: "x", batchIndex: k + 1, batchAt: 1, batchMode: "one" }));
  Object.assign(rows[1], { status: "scheduled", onSchedule: true });
  const { m } = manager(t, { saved: rows });
  const ended = [];
  m.on("batch-finished", (e) => ended.push(e));
  const saved = savedNames(m, 1);
  m.schedule();
  await saved;
  await settle();
  assert.deepEqual(ended, []);

  const finished = once(m, "batch-finished", { signal: AbortSignal.timeout(5000) });
  m.releaseScheduled();
  assert.deepEqual(await finished, [{ id: "x", count: 2, saved: 2, failed: 0 }]);
});
