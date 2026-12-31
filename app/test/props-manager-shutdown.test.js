// Property test for a manager that has shut down. In a file of its own because its waits add up to 3 s.
const test = require("node:test");
const assert = require("node:assert/strict");
const fc = require("fast-check");
const { withManager, row } = require("./manager-helpers");

// a62d7ac: an update after shutdown reached the destroyed tray, and Downy never quit.
test("no update leaves the manager after shutdown, whatever is asked of it", async () => {
  const id = fc.constantFrom("j0", "j1", "j2", "missing");
  const op = fc.oneof(
    fc.tuple(fc.constant("pause"), id), fc.tuple(fc.constant("cancel"), id), fc.tuple(fc.constant("moveToTop"), id),
    fc.tuple(fc.constant("move"), id, id), fc.tuple(fc.constant("remove"), fc.array(id)), fc.tuple(fc.constant("clearFinished"), fc.constantFrom("done", "failed")),
  );
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 6 }), fc.boolean(), async (ops, before) => {
    const saved = ["j0", "j1", "j2"].map((x, k) => row(x, { status: ["queued", "paused", "done"][k] }));
    await withManager(saved, async (m) => {
      const updates = [];
      // An action just before the quit leaves an update waiting in changed()'s 150 ms timer.
      if (before) m.pause("j0");
      await m.shutdown();
      m.on("update", () => updates.push(1));
      for (const [name, a, b] of ops) m[name](a, b);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(updates.length, 0);
    });
  }), { numRuns: 15 });
});
