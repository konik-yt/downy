// Property tests for the download manager's saved list and queue. Each property states a rule that an earlier fix made true.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const fc = require("fast-check");
const { withManager, row } = require("./manager-helpers");

// 408819c: a broken downloads list stopped Downy from starting.
test("Downy starts on any saved list, however broken, and can list and save it", async () => {
  const junkRow = fc.oneof(
    fc.anything(),
    fc.record({ id: fc.oneof(fc.string(), fc.integer()), status: fc.constantFrom("queued", "downloading", "paused", "done", "error", "scheduled", "nonsense"), streams: fc.anything(), created: fc.anything(), order: fc.anything() }, { requiredKeys: [] }),
  );
  const saved = fc.oneof(fc.array(junkRow, { maxLength: 6 }), fc.jsonValue(), fc.string({ maxLength: 40 }));
  await fc.assert(fc.asyncProperty(saved, async (s) => {
    await withManager(s, (m) => {
      const list = m.list();
      assert.ok(Array.isArray(list));
      m.save();
      for (const d of list) assert.notEqual(d.status, "downloading", "nothing runs before Downy schedules it");
    });
  }), { numRuns: 300 });
});

// Number() throws on an object like this one, which JSON can hold.
test("Downy starts and lists downloads when a saved time is an object that can't become a number", async () => {
  await withManager([row("a", { created: { toString: 0 }, finished: { toString: 0 } }), row("b")], (m) => {
    assert.equal(m.jobs.get("a").order, 0);
    assert.equal(m.jobs.get("a").finished, undefined);
    assert.equal(m.jobs.get("b").order, 1000);
    assert.deepEqual(m.list().map((d) => d.id), ["b", "a"]);
  });
});

// 9f23943: downloads.json kept the browser's Cookie header in plain text while a download was paused or failed.
test("a saved cookie header, in any spelling, is gone from disk and memory after Downy starts", async () => {
  const cookieKey = fc.constantFrom("cookie", "Cookie", "COOKIE", "cOoKiE");
  const secret = fc.string({ minLength: 6, maxLength: 20, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789") }).map((s) => `sid${s}`);
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(cookieKey, secret, fc.constantFrom("queued", "downloading", "paused", "error", "done")), { minLength: 1, maxLength: 4 }), async (rows) => {
    const saved = rows.map(([key, value, status], k) => {
      const r = row(`r${k}`, { status });
      r.streams[0].headers = { Accept: "*/*", [key]: value };
      return r;
    });
    await withManager(saved, (m, dataDir) => {
      const text = fs.readFileSync(path.join(dataDir, "downloads.json"), "utf8");
      for (const [, value] of rows) assert.ok(!text.includes(value), `${value} is still in downloads.json`);
      for (const j of m.jobs.values()) {
        for (const st of j.streams) assert.deepEqual(Object.keys(st.headers).map((h) => h.toLowerCase()), ["accept"]);
      }
    });
  }), { numRuns: 100 });
});

// 520d35b gave the queue an explicit order. move and moveToTop swap order values among the waiting files,
// so the line follows each move like a list would, and files outside the line keep their place.
test("move, moveToTop and pause keep the waiting line in the order a plain list would have", async () => {
  const n = 6;
  const ids = Array.from({ length: n }, (_, k) => `j${k}`);
  const jobArb = fc.record({ status: fc.constantFrom("queued", "queued", "queued", "paused", "done"), order: fc.option(fc.integer({ min: 0, max: 50 })), created: fc.integer({ min: 0, max: 50 }) });
  const id = fc.constantFrom(...ids, "missing");
  const op = fc.oneof(
    fc.tuple(fc.constant("move"), id, fc.option(id)),
    fc.tuple(fc.constant("moveToTop"), id),
    fc.tuple(fc.constant("pause"), id),
  );
  await fc.assert(fc.asyncProperty(fc.array(jobArb, { minLength: n, maxLength: n }), fc.array(op, { maxLength: 12 }), async (jobs, ops) => {
    const saved = jobs.map((j, k) => row(ids[k], { status: j.status, created: j.created, ...(j.order === null ? {} : { order: j.order }) }));
    await withManager(saved, (m) => {
      const key = (x) => {
        const { order, created } = jobs[ids.indexOf(x)];
        return [order ?? created, created];
      };
      const waiting = ids.filter((_, k) => jobs[k].status === "queued");
      // Files with the same order and created time have no defined place, so the model starts from Downy's line.
      let line = m.queue().map((j) => j.id);
      assert.deepEqual([...line].sort(), waiting);
      assert.deepEqual(line.map(key), waiting.map(key).sort((x, y) => x[0] - y[0] || x[1] - y[1]), "the line starts in saved order");
      const outside = () => [...m.jobs.values()].filter((j) => j.status !== "queued").map((j) => [j.id, j.order]).sort();
      const orders = () => [...m.jobs.values()].map((j) => j.order).sort((a, b) => a - b);
      const allOrders = orders();
      for (const [name, a, b] of ops) {
        const before = outside();
        if (name === "move" && line.includes(a) && a !== b) {
          const rest = line.filter((x) => x !== a);
          const at = b ? rest.indexOf(b) : -1;
          rest.splice(at < 0 ? rest.length : at, 0, a);
          line = rest;
        }
        if (name === "moveToTop" && line.includes(a) && line[0] !== a) line = [a, ...line.filter((x) => x !== a)];
        if (name === "pause") line = line.filter((x) => x !== a);
        m[name](a, b);
        assert.deepEqual(m.queue().map((j) => j.id), line, `after ${name}(${a}, ${b})`);
        if (name !== "pause") assert.deepEqual(outside(), before, "files outside the line keep their order");
        // Distinct values are only swapped. Shared ones from old rows become distinct.
        if (new Set(allOrders).size === allOrders.length) assert.deepEqual(orders(), allOrders, "order values are only swapped");
      }
    });
  }), { numRuns: 300 });
});
