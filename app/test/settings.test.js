const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Settings } = require("../src/main/settings");
const { tempDir } = require("./helpers");

test("a first start uses the defaults and still needs the welcome screen", (t) => {
  const s = new Settings(tempDir(t));
  const v = s.get();
  assert.equal(v.onboarded, false);
  assert.equal(v.theme, "original");
  assert.equal(v.connections, 8);
  assert.equal(v.maxActive, 3);
  assert.ok(path.isAbsolute(v.downloadDir));
});

test("settings from a version without the welcome screen count as onboarded", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ connections: 4 }));
  const v = new Settings(dir).get();
  assert.equal(v.onboarded, true);
  assert.equal(v.connections, 4);
});

test("a blank saved download folder falls back to the default", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ downloadDir: "   ", onboarded: true }));
  assert.ok(path.isAbsolute(new Settings(dir).get().downloadDir));
});

test("a broken settings file falls back to the defaults", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "settings.json"), "{ not json");
  const v = new Settings(dir).get();
  assert.equal(v.connections, 8);
  assert.equal(v.theme, "original");
});

test("a selected theme survives restart", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  for (const theme of ["ice", "rose"]) {
    s.set({ theme });
    assert.equal(new Settings(dir).get().theme, theme);
  }
});

test("unknown or malformed saved themes fall back to original", (t) => {
  const dir = tempDir(t);
  for (const theme of ["emerald", "   ", null, 7, { name: "ice" }]) {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ theme }));
    assert.equal(new Settings(dir).get().theme, "original");
  }
});

test("set ignores a theme Downy doesn't have and keeps the current one", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  s.set({ theme: "rose" });
  for (const theme of ["emerald", "", null, 7, { name: "ice" }]) {
    assert.equal(s.set({ theme }).theme, "rose");
  }
  assert.equal(new Settings(dir).get().theme, "rose");
});

test("set clamps numbers, coerces booleans and drops unknown keys", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  // Parsed, because an object literal would set the prototype instead of a key named __proto__.
  const odd = JSON.parse('{ "evil": "x", "toString": "x", "__proto__": { "polluted": true } }');
  const next = s.set({ connections: 100, maxActive: "0", notify: 0, closeToTray: "yes", ...odd });
  assert.equal(next.connections, 32);
  assert.equal(next.maxActive, 1);
  assert.equal(next.notify, false);
  assert.equal(next.closeToTray, true);
  for (const k of ["evil", "toString", "__proto__"]) assert.equal(Object.hasOwn(next, k), false, k);
  assert.equal(next.polluted, undefined);
  assert.equal(s.set({ connections: 4.6 }).connections, 5);
  assert.equal(s.set({ connections: "lots" }).connections, 5);
});

test("set ignores a blank or non-string folder and trims a real one", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  const before = s.get().downloadDir;
  assert.equal(s.set({ downloadDir: "  " }).downloadDir, before);
  assert.equal(s.set({ downloadDir: 5 }).downloadDir, before);
  assert.equal(s.set({ downloadDir: "  D:\\Videos  " }).downloadDir, "D:\\Videos");
});

test("set saves to disk and tells listeners", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  let seen = null;
  s.on("change", (v) => (seen = v));
  s.set({ maxActive: 5 });
  assert.equal(seen.maxActive, 5);
  assert.equal(new Settings(dir).get().maxActive, 5);
});

test("allNetworks defaults to false and saves as a boolean", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  assert.equal(s.get().allNetworks, false);
  assert.equal(s.set({ allNetworks: 1 }).allNetworks, true);
  assert.equal(new Settings(dir).get().allNetworks, true);
  assert.equal(s.set({ allNetworks: 0 }).allNetworks, false);
  assert.equal(new Settings(dir).get().allNetworks, false);
});

test("subtitle settings start as embedded and with no remembered languages", (t) => {
  const v = new Settings(tempDir(t)).get();
  assert.equal(v.subtitleFiles, false);
  assert.deepEqual(v.subtitleLangs, []);
});

test("embedMetadata defaults to true and persists as a boolean", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  assert.equal(s.get().embedMetadata, true);
  assert.equal(s.set({ embedMetadata: 0 }).embedMetadata, false);
  assert.equal(new Settings(dir).get().embedMetadata, false);
  assert.equal(s.set({ embedMetadata: 1 }).embedMetadata, true);
  assert.equal(new Settings(dir).get().embedMetadata, true);
});

test("set keeps only strings in a list, the newest 20, and ignores anything that is not a list", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  assert.deepEqual(s.set({ subtitleLangs: ["de", 5, null, "en", { a: 1 }] }).subtitleLangs, ["de", "en"]);
  const many = Array.from({ length: 25 }, (_, i) => `l${i}`);
  assert.deepEqual(s.set({ subtitleLangs: many }).subtitleLangs, many.slice(5));
  assert.deepEqual(s.set({ subtitleLangs: "de" }).subtitleLangs, many.slice(5));
  assert.deepEqual(s.set({ subtitleLangs: { length: 1, 0: "de" } }).subtitleLangs, many.slice(5));
  assert.deepEqual(new Settings(dir).get().subtitleLangs, many.slice(5), "saved to disk");
  assert.deepEqual(s.set({ subtitleLangs: [] }).subtitleLangs, []);
  assert.equal(s.set({ subtitleFiles: 1 }).subtitleFiles, true);
});

test("a hand-edited file keeps every usable value and repairs the rest", (t) => {
  const dir = tempDir(t);
  const saved = {
    connections: 0, maxActive: "4", speedLimit: null, subtitleLangs: "en", limitUnit: "TB",
    downloadDir: "D:\\Videos", theme: "ice", notify: false, confirm: false, onboarded: false, fromNewerDowny: { a: 1 },
  };
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(saved));
  const s = new Settings(dir);
  const { connections, maxActive, speedLimit, subtitleLangs, limitUnit, ...kept } = s.get();
  assert.deepEqual({ connections, maxActive, speedLimit, subtitleLangs, limitUnit },
    { connections: 1, maxActive: 4, speedLimit: 5 * 1024 * 1024, subtitleLangs: [], limitUnit: "MB" });
  for (const k of ["downloadDir", "theme", "notify", "confirm", "onboarded", "fromNewerDowny"]) assert.deepEqual(kept[k], saved[k], k);

  assert.equal(s.set({ limitUnit: "KB" }).limitUnit, "KB");
  assert.equal(s.set({ limitUnit: "TB" }).limitUnit, "KB");
});

test("a settings file that is not an object counts as a first start", (t) => {
  const dir = tempDir(t);
  const defaults = new Settings(dir).get();
  for (const text of ['"abc"', '["x"]', "7", "null"]) {
    fs.writeFileSync(path.join(dir, "settings.json"), text);
    assert.deepEqual(new Settings(dir).get(), defaults, text);
  }
});

test("lastQuality defaults to 1080p, survives restart, and ignores invalid values", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  assert.equal(s.get().lastQuality, "v1080");
  for (const q of ["v720", "v2160", "mp3", "m4a"]) {
    s.set({ lastQuality: q });
    assert.equal(new Settings(dir).get().lastQuality, q);
  }
  for (const bad of ["v999", "best", "", null, 7, { id: "v720" }]) {
    assert.equal(s.set({ lastQuality: bad }).lastQuality, "m4a");
  }
  for (const bad of ["v999", "best", "", null, 7, { id: "v720" }]) {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ lastQuality: bad }));
    assert.equal(new Settings(dir).get().lastQuality, "v1080");
  }
});
