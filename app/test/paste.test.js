// Several links pasted into the composer at once: finding them in the text, sorting them into
// YouTube videos and files, and adding the picked ones as one batch.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { once } = require("events");
const { extractUrls, parsePaste, MAX_LINKS } = require("../src/main/grab");
const { fileServer, randomBytes } = require("./helpers");
const { manager } = require("./manager-helpers");
const { Manager } = require("../src/main/manager");
const { Settings } = require("../src/main/settings");

test("extractUrls finds links on lines, between spaces and commas, and in brackets and lists", () => {
  const text = [
    "https://a.example/one.zip",
    "https://a.example/two.zip https://a.example/three.zip,https://a.example/four.zip, https://a.example/five.zip",
    "<https://b.example/angle.pdf>",
    "- https://b.example/bullet.pdf",
    "1. https://b.example/numbered.pdf",
    "See [the file](https://c.example/md.iso) and [https://c.example/md2.iso](https://c.example/md2.iso).",
    "ftp://nope.example/x.zip mailto:a@b.c javascript:alert(1) https://",
  ].join("\n");
  assert.deepEqual(extractUrls(text), [
    "https://a.example/one.zip", "https://a.example/two.zip", "https://a.example/three.zip", "https://a.example/four.zip",
    "https://a.example/five.zip", "https://b.example/angle.pdf", "https://b.example/bullet.pdf", "https://b.example/numbered.pdf",
    "https://c.example/md.iso", "https://c.example/md2.iso",
  ]);
});

test("extractUrls trims punctuation after a link but keeps brackets the link opened", () => {
  assert.deepEqual(extractUrls("Get https://a.example/x.zip. Or https://a.example/y.zip! (https://a.example/z.zip)?"), [
    "https://a.example/x.zip", "https://a.example/y.zip", "https://a.example/z.zip",
  ]);
  assert.deepEqual(extractUrls("https://en.wikipedia.org/wiki/Foo_(bar), https://a.example/q?k=[1]"), [
    "https://en.wikipedia.org/wiki/Foo_(bar)", "https://a.example/q?k=[1]",
  ]);
  // A link inside a link's query stays part of it, while a colon or period before a link still starts one.
  assert.deepEqual(extractUrls("https://r.example/go?to=https://a.example/x.zip"), ["https://r.example/go?to=https://a.example/x.zip"]);
  assert.deepEqual(extractUrls("Mirror:https://a.example/x.zip 1.https://a.example/y.zip"), [
    "https://a.example/x.zip", "https://a.example/y.zip",
  ]);
  assert.deepEqual(extractUrls("ダウンロード：https://a.example/x.zip。次「https://a.example/y.zip」"), [
    "https://a.example/x.zip", "https://a.example/y.zip",
  ]);
});

test("extractUrls drops #parts and repeats and caps the list", () => {
  assert.deepEqual(extractUrls("https://a.example/x.zip#top https://a.example/x.zip HTTPS://A.example/x.zip"), ["https://a.example/x.zip"]);
  const many = Array.from({ length: MAX_LINKS + 5 }, (_, i) => `https://x.example/${i}.bin`).join("\n");
  assert.equal(extractUrls(many).length, MAX_LINKS);
  assert.deepEqual(extractUrls(""), []);
  assert.deepEqual(extractUrls(null), []);
});

test("parsePaste keeps every link and takes the ones that are not YouTube videos as files", () => {
  const p = parsePaste("https://www.files.example/dl/Setup%20v2.EXE\nhttps://files.example/download?id=123\nhttps://files.example/");
  assert.equal(p.hasVideos, false);
  assert.equal(p.hasFiles, true);
  assert.deepEqual(p.entries.map((e) => [e.id, e.kind, e.name, e.ext, e.host]), [
    ["0", "file", "Setup v2.EXE", "exe", "files.example"],
    ["1", "file", "download", "", "files.example"],
    ["2", "file", "files.example", "", "files.example"],
  ]);
  assert.equal(p.entries[1].url, "https://files.example/download?id=123");
});

test("parsePaste shows a video once, however it was linked", () => {
  const id = "dQw4w9WgXcQ";
  const p = parsePaste([`https://youtu.be/${id}`, `https://www.youtube.com/watch?v=${id}&t=42`, `https://www.youtube.com/shorts/${id}`, 7]);
  assert.equal(p.entries.length, 1);
  assert.deepEqual(p.entries[0], {
    id: "0", kind: "video", url: `https://www.youtube.com/watch?v=${id}`, name: `youtube.com/watch?v=${id}`, host: "youtu.be",
    ext: "yt", videoId: id, thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
  });
  assert.equal(p.hasVideos, true);
  assert.equal(p.hasFiles, false);
});

test("parsePaste keeps a mixed list in the pasted order", () => {
  const p = parsePaste("https://a.example/one.zip, https://youtu.be/aaaaaaaaaaa https://www.youtube.com/playlist?list=PLx https://a.example/two.pdf");
  assert.deepEqual(p.entries.map((e) => e.kind), ["file", "video", "file", "file"]);
  assert.deepEqual(p.entries.map((e) => e.id), ["0", "1", "2", "3"]);
  assert.ok(p.hasVideos && p.hasFiles);
});

// A manager whose YouTube lookups fail at once: these tests only look at what was added.
function setup(t) {
  const gets = [];
  const cache = {
    get: async (url) => {
      gets.push(url);
      throw new Error("No YouTube in tests");
    },
  };
  return { ...manager(t, { cache }), gets };
}

const video = (id) => ({ kind: "video", url: `https://www.youtube.com/watch?v=${id}`, videoId: id, name: `youtube.com/watch?v=${id}`, thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` });

test("addPasted downloads the file links that work as one batch and lists the rest", async (t) => {
  const a = randomBytes(200 * 1024);
  const b = randomBytes(100 * 1024);
  const srv = await fileServer(t, {
    "/a.bin": { body: a },
    "/get": { body: b, name: 'attachment; filename="b.bin"' },
    "/page": { body: Buffer.from("<html>"), type: "text/html" },
  });
  const { m } = setup(t);
  const finished = once(m, "batch-finished");
  const res = await m.addPasted([
    { kind: "file", url: `${srv.base}/a.bin`, name: "a.bin" },
    { kind: "file", url: `${srv.base}/page`, name: "page" },
    { kind: "file", url: `${srv.base}/get`, name: "get" },
  ]);
  assert.equal(res.added, 2);
  assert.deepEqual(res.failed.map((f) => f.name), ["page"]);
  assert.match(res.failed[0].error, /web page/);
  const [done] = await finished;
  assert.equal(done.saved, 2);
  const files = m.list().filter((d) => d.batch === res.batch).sort((x, y) => x.batchIndex - y.batchIndex);
  assert.deepEqual(files.map((d) => d.title), ["a.bin", "b.bin"]);
  assert.equal(files[0].batchMode, "all");
  for (const d of files) assert.ok(fs.readFileSync(d.filepath).equals(d.title === "a.bin" ? a : b));
});

test("addPasted adds YouTube videos at the quality picked, in YouTube/<format> with no playlist folder", async (t) => {
  const { m, gets } = setup(t);
  const res = await m.addPasted([video("aaaaaaaaaaa"), video("bbbbbbbbbbb")], { qualityId: "v720", schedule: true });
  assert.equal(res.added, 2);
  assert.deepEqual(res.failed, []);
  const jobs = [...m.jobs.values()].filter((j) => j.batch === res.batch).sort((x, y) => x.batchIndex - y.batchIndex);
  assert.deepEqual(jobs.map((j) => j.videoId), ["aaaaaaaaaaa", "bbbbbbbbbbb"]);
  for (const j of jobs) {
    assert.equal(j.pick, "v720");
    assert.equal(j.sub, "");
    assert.equal(j.folder, "720p");
    assert.equal(j.source, "youtube");
    assert.equal(j.status, "scheduled");
  }
  // Adding the videos asks YouTube nothing; scheduled ones wait for the schedule.
  assert.deepEqual(gets, []);
});

test("addPasted keeps a mixed list in the pasted order and can schedule it", async (t) => {
  const srv = await fileServer(t, { "/a.bin": { body: randomBytes(1000) }, "/b.bin": { body: randomBytes(1000) } });
  const { m } = setup(t);
  const res = await m.addPasted([
    { kind: "file", url: `${srv.base}/a.bin`, name: "a.bin" },
    video("aaaaaaaaaaa"),
    { kind: "file", url: `${srv.base}/b.bin`, name: "b.bin" },
    video("bbbbbbbbbbb"),
  ], { qualityId: "mp3", schedule: true });
  assert.equal(res.added, 4);
  const jobs = [...m.jobs.values()].filter((j) => j.batch === res.batch).sort((x, y) => x.batchIndex - y.batchIndex);
  assert.deepEqual(jobs.map((j) => j.videoId || j.title), ["a.bin", "aaaaaaaaaaa", "b.bin", "bbbbbbbbbbb"]);
  assert.ok(jobs.every((j) => j.status === "scheduled" && j.batchMode === "all"));
  assert.deepEqual(jobs.filter((j) => j.source === "youtube").map((j) => j.pick), ["mp3", "mp3"]);
});

test("addPasted rejects a list where every link fails, and a quality that does not exist", async (t) => {
  const srv = await fileServer(t, { "/page": { body: Buffer.from("<html>"), type: "text/html" } });
  const { m } = setup(t);
  await assert.rejects(m.addPasted([{ kind: "file", url: `${srv.base}/page`, name: "page" }]), /web page/);
  await assert.rejects(
    m.addPasted([{ kind: "file", url: `${srv.base}/page`, name: "page" }, { kind: "file", url: `${srv.base}/missing`, name: "missing" }]),
    /None of the 2 links could be downloaded/,
  );
  await assert.rejects(m.addPasted([video("aaaaaaaaaaa")], { qualityId: "v9999" }), /quality is not available/);
  assert.equal(m.jobs.size, 0);
});

test("addPasted remembers lastQuality only when the batch includes videos", async (t) => {
  const os = require("os");
  const path = require("path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "downy-paste-q-"));
  const dataDir = path.join(root, "data");
  const settings = new Settings(dataDir);
  settings.set({ downloadDir: path.join(root, "Downy") });
  const srv = await fileServer(t, { "/a.bin": { body: randomBytes(1000) } });
  const m = new Manager({ dataDir, cache: {}, settings });
  t.after(async () => {
    await m.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await m.addPasted([video("aaaaaaaaaaa")], { qualityId: "v720", schedule: true });
  assert.equal(new Settings(dataDir).get().lastQuality, "v720");

  await m.addPasted([{ kind: "file", url: `${srv.base}/a.bin`, name: "a.bin" }], { qualityId: "mp3", schedule: true });
  assert.equal(new Settings(dataDir).get().lastQuality, "v720");
});
