const test = require("node:test");
const assert = require("node:assert/strict");

process.env.TZ = "America/New_York";
globalThis.window = {};
require("../src/renderer/dupes.js");
const { dupeNote } = globalThis.window;

test("dupeNote says yesterday late on the day the clocks go back", () => {
  const now = new Date(2026, 10, 1, 23, 30).getTime(); // a day of 25 hours
  assert.equal(now - new Date(2026, 10, 1).getTime(), 24.5 * 3600000);
  const file = (finished) => [{ kind: "file", status: "done", finished }];
  assert.equal(dupeNote(file(new Date(2026, 9, 31, 12).getTime()), now), "You already have this, saved yesterday");
  assert.match(dupeNote(file(new Date(2026, 10, 1, 0, 10).getTime()), now), /saved today at/);
});
