const test = require("node:test");
const assert = require("node:assert/strict");

globalThis.window = {};
require("../src/renderer/sort.js");
const { finishedOrder } = globalThis.window;

const titles = (items, sort) => [...items].sort(finishedOrder(sort)).map((d) => d.title);

test("newest puts the last finished file first and falls back to when it was added", () => {
  const items = [{ title: "old", finished: 10, created: 9 }, { title: "no finish time", created: 20 }, { title: "new", finished: 30, created: 1 }];
  assert.deepEqual(titles(items, "newest"), ["new", "no finish time", "old"]);
});

test("name ignores case and reads numbers as numbers", () => {
  const items = ["part 10", "Zebra", "Part 2", "apple"].map((title) => ({ title, finished: 1 }));
  assert.deepEqual(titles(items, "name"), ["apple", "Part 2", "part 10", "Zebra"]);
});

test("name goes by the title the row shows, not the file on disk", () => {
  const items = [
    { title: "Zebra Documentary", filename: "alpha.mp4", finished: 1 },
    { title: "Demo - intro", filename: "Demo - intro (1080p).mp4", finished: 2 },
    { title: "Demo", filename: "Demo (1080p).mp4", finished: 3 },
  ];
  assert.deepEqual(titles(items, "name"), ["Demo", "Demo - intro", "Zebra Documentary"]);
});

test("name uses the filename when there is no title", () => {
  const items = [{ title: "c", finished: 1 }, { title: "", filename: "b.bin", finished: 1 }, { title: "a", finished: 1 }];
  assert.deepEqual(titles(items, "name"), ["a", "", "c"]);
});

test("largest puts files with no known size last", () => {
  const items = [{ title: "unknown", finished: 9 }, { title: "small", expected: 5, finished: 1 }, { title: "big", expected: 50, finished: 1 }];
  assert.deepEqual(titles(items, "largest"), ["big", "small", "unknown"]);
});

test("files with the same name or size go newest first", () => {
  const items = [{ title: "a", id: 1, expected: 5, finished: 1 }, { title: "A", id: 2, expected: 5, finished: 2 }];
  for (const sort of ["name", "largest"]) assert.deepEqual([...items].sort(finishedOrder(sort)).map((d) => d.id), [2, 1], sort);
});
