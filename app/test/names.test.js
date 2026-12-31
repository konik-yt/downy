
const test = require("node:test");
const assert = require("node:assert/strict");

globalThis.window = {};
require("../src/renderer/names.js");
const { stripExt, batchName } = globalThis.window;

test("stripExt removes a supported file extension", () => {
  assert.equal(stripExt("Game.part01.rar"), "Game.part01");
  assert.equal(stripExt("Movie.MKV"), "Movie");
  assert.equal(stripExt("README"), "README");
});

test("batchName names a single file after its extension is removed", () => {
  assert.deepEqual(batchName([{ title: "Movie.mkv" }]), {
    label: "Movie",
    cut: 0,
  });
});

test("batchName uses the shared name for numbered parts", () => {
  assert.deepEqual(batchName([
    { title: "Game.part01.rar" },
    { title: "Game.part02.rar" },
  ]), {
    label: "Game",
    cut: 5,
  });
});

test("batchName falls back when files do not share a useful name", () => {
  assert.deepEqual(batchName([
    { title: "alpha.zip" },
    { title: "beta.zip" },
    { title: "gamma.zip" },
  ]), {
    label: "Batch of 3",
    cut: 0,
  });
});

test("batchName falls back when the shared part name is shorter than three characters", () => {
  assert.deepEqual(batchName([
    { title: "ab.part01.rar" },
    { title: "ab.part02.rar" },
  ]), {
    label: "Batch of 2",
    cut: 0,
  });
});
