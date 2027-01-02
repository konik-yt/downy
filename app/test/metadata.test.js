const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const metadata = require("../src/main/metadata");
const { AbortError } = require("../src/main/segmented");
const { tempDir, fileServer, rawServer } = require("./helpers");

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.from("VP8 ")]);
const GIF = Buffer.from("GIF89a\x01\x00");
const BMP = Buffer.from("BM\x00\x00\x00\x00");

test("artistOf prefers artist, then artists, then channel, then uploader", () => {
  assert.equal(metadata.artistOf({ artist: "  Ada  ", artists: ["Bob"], channel: "Chan", uploader: "Up" }), "Ada");
  assert.equal(metadata.artistOf({ artist: "   ", artists: ["Bob", "  ", "Carol", 7], channel: "Chan" }), "Bob, Carol");
  assert.equal(metadata.artistOf({ artists: [], channel: "  Chan  ", uploader: "Up" }), "Chan");
  assert.equal(metadata.artistOf({ uploader: "  Up  " }), "Up");
  assert.equal(metadata.artistOf({}), "");
  assert.equal(metadata.artistOf(null), "");
});

test("thumbnailUrl uses info.thumbnail or falls back to the last http(s) entry in thumbnails", () => {
  assert.equal(metadata.thumbnailUrl({ thumbnail: "https://img.test/a.jpg", thumbnails: [{ url: "https://img.test/b.jpg" }] }), "https://img.test/a.jpg");
  assert.equal(metadata.thumbnailUrl({ thumbnail: "ftp://bad", thumbnails: [{ url: "https://img.test/low.jpg" }, { url: "https://img.test/high.webp" }, { url: "file:///x" }] }), "https://img.test/high.webp");
  assert.equal(metadata.thumbnailUrl({ thumbnail: "" }), "");
  assert.equal(metadata.thumbnailUrl(null), "");
});

test("chaptersOf normalizes, sorts and fills missing end times", () => {
  const out = metadata.chaptersOf({
    duration: 120,
    chapters: [
      { start_time: 30, title: "  Middle  " },
      { start_time: 0, end_time: 30, title: "Intro" },
      { start_time: 90, title: "Outro" },
      { start_time: -5, end_time: 10, title: "Bad negative" },
      { start_time: 50, end_time: 50, title: "Zero" },
      { start_time: null, end_time: 10, title: "Null start" },
      { start_time: "", end_time: 10, title: "Empty start" },
      { start_time: false, end_time: 10, title: "Bool start" },
      { start_time: 10, end_time: false, title: "Bool end" },
      null,
    ],
  });
  assert.deepEqual(out, [
    { start: 0, end: 30, title: "Intro" },
    { start: 30, end: 90, title: "Middle" },
    { start: 90, end: 120, title: "Outro" },
  ]);
  assert.deepEqual(metadata.chaptersOf({ chapters: null }), []);
  assert.deepEqual(metadata.chaptersOf({}), []);
});

test("shiftChapters shifts overlapping chapters to the clip and drops ones outside", () => {
  const chapters = [
    { start: 0, end: 30, title: "Intro" },
    { start: 30, end: 45, title: "Touching start" },
    { start: 45, end: 90, title: "Main" },
    { start: 90, end: 120, title: "Middle" },
    { start: 120, end: 150, title: "Touching end" },
    { start: 150, end: 200, title: "Outro" },
  ];
  assert.deepEqual(metadata.shiftChapters(chapters, { start: 45, end: 120 }), [
    { start: 0, end: 45, title: "Main" },
    { start: 45, end: 75, title: "Middle" },
  ]);
  // Clip starts and ends inside chapters
  assert.deepEqual(metadata.shiftChapters([{ start: 0, end: 100, title: "One" }], { start: 20, end: 60 }), [
    { start: 0, end: 40, title: "One" },
  ]);
  // Partial overlap on both sides
  assert.deepEqual(metadata.shiftChapters(chapters, { start: 40, end: 100 }), [
    { start: 0, end: 5, title: "Touching start" },
    { start: 5, end: 50, title: "Main" },
    { start: 50, end: 60, title: "Middle" },
  ]);
  // No chapters overlap
  assert.deepEqual(metadata.shiftChapters(chapters, { start: 200, end: 220 }), []);
  // No clip keeps all valid chapters
  assert.equal(metadata.shiftChapters(chapters, null).length, 6);
  // Zero-length after ms rounding is dropped
  assert.deepEqual(metadata.shiftChapters([{ start: 10, end: 10.0004, title: "Tiny" }], { start: 10, end: 20 }), []);
});

test("ffmetadata escapes FFMETADATA1 special characters and uses millisecond timebase", () => {
  const doc = metadata.ffmetadata([
    { start: 0, end: 12.345, title: "A=B; #C \\ D\r\nLine2" },
    { start: 15, end: 15, title: "Empty" },
  ]);
  assert.equal(doc, [
    ";FFMETADATA1",
    "[CHAPTER]",
    "TIMEBASE=1/1000",
    "START=0",
    "END=12345",
    "title=A\\=B\\; \\#C \\\\ D\\\nLine2",
  ].join("\n") + "\n");
  assert.equal(metadata.ffmetadata([]), "");
  assert.equal(metadata.ffmetadata([{ start: 5, end: 3, title: "Bad" }]), "");
});

test("imageFormat detects image types from magic bytes", () => {
  assert.equal(metadata.imageFormat(JPG), "jpg");
  assert.equal(metadata.imageFormat(PNG), "png");
  assert.equal(metadata.imageFormat(WEBP), "webp");
  assert.equal(metadata.imageFormat(GIF), "gif");
  assert.equal(metadata.imageFormat(BMP), "bmp");
  assert.equal(metadata.imageFormat(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypavif")])), "avif");
  assert.equal(metadata.imageFormat(Buffer.from("<html>")), "");
  assert.equal(metadata.imageFormat(Buffer.from([0xff])), "");
});

test("container capability checks match supported cover and chapter formats", () => {
  assert.equal(metadata.canEmbedCover(".mp3"), true);
  assert.equal(metadata.canEmbedCover("M4A"), true);
  assert.equal(metadata.canEmbedCover(".opus"), false);
  assert.equal(metadata.canEmbedCover(".ogg"), false);
  assert.equal(metadata.canEmbedCover(".wav"), false);
  assert.equal(metadata.canEmbedChapters(".mp4"), true);
  assert.equal(metadata.canEmbedChapters(".mkv"), true);
  assert.equal(metadata.canEmbedChapters(".webm"), true);
  assert.equal(metadata.canEmbedChapters(".mov"), true);
  assert.equal(metadata.canEmbedChapters(".m4v"), true);
  assert.equal(metadata.canEmbedChapters(".avi"), false);
});

test("fetchCover saves JPEG and PNG directly, converts WebP, and handles failures quietly", async (t) => {
  const srv = await fileServer(t, {
    "/a.jpg": { body: JPG },
    "/b.png": { body: PNG },
    "/c.webp": { body: WEBP },
    "/d.webp": { body: WEBP },
    "/playlist.m3u8": { body: Buffer.from("#EXTM3U\nhttps://evil.test/secret\n") },
    "/empty.jpg": { body: Buffer.alloc(0) },
    "/slow.jpg": { body: JPG, hold: true },
  });
  const hugeSrv = await rawServer(t, (req, res) => {
    res.writeHead(200, { "Content-Length": String(25 * 1024 * 1024), "Content-Type": "image/jpeg" });
    res.end(JPG);
  });
  const chunkedHugeSrv = await rawServer(t, (req, res) => {
    res.writeHead(200, { "Content-Type": "image/jpeg", "Transfer-Encoding": "chunked" });
    const chunk = Buffer.alloc(1024 * 1024, 0xaa);
    for (let i = 0; i < 22; i++) res.write(chunk);
    res.end();
  });
  const parts = tempDir(t);
  let converted = 0;

  assert.equal(await metadata.fetchCover("", parts, "j0"), "");
  assert.equal(await metadata.fetchCover("file:///nope.jpg", parts, "j0"), "");

  const jpg = await metadata.fetchCover(`${srv.base}/a.jpg`, parts, "j1", {
    runFfmpeg: async () => { throw new Error("should not convert jpg"); },
  });
  assert.equal(path.basename(jpg), "j1.cover.jpg");
  assert.deepEqual(fs.readFileSync(jpg), JPG);

  const png = await metadata.fetchCover(`${srv.base}/b.png`, parts, "j2", {
    runFfmpeg: async () => { throw new Error("should not convert png"); },
  });
  assert.equal(path.basename(png), "j2.cover.png");
  assert.deepEqual(fs.readFileSync(png), PNG);

  const webp = await metadata.fetchCover(`${srv.base}/c.webp`, parts, "j3", {
    runFfmpeg: async (args) => {
      converted++;
      assert.deepEqual(args.slice(0, 3), ["-protocol_whitelist", "file", "-i"]);
      assert.match(args[3], /j3\.cover\.webp$/);
      fs.writeFileSync(args.at(-1), JPG);
    },
  });
  assert.equal(converted, 1);
  assert.equal(path.basename(webp), "j3.cover.jpg");
  assert.equal(fs.existsSync(path.join(parts, "j3.cover.webp")), false, "raw webp is cleaned up");

  // Failed ffmpeg conversion returns "" and leaves no temp files.
  const badConv = await metadata.fetchCover(`${srv.base}/d.webp`, parts, "j4", {
    runFfmpeg: async () => { throw new Error("decode failed"); },
  });
  assert.equal(badConv, "");
  assert.equal(fs.existsSync(path.join(parts, "j4.cover.webp")), false);
  assert.equal(fs.existsSync(path.join(parts, "j4.cover.jpg")), false);

  // Unrecognized payload (e.g. HLS playlist) is rejected without calling ffmpeg.
  let ffmpegCalled = false;
  assert.equal(await metadata.fetchCover(`${srv.base}/playlist.m3u8`, parts, "j9", {
    runFfmpeg: async () => { ffmpegCalled = true; },
  }), "");
  assert.equal(ffmpegCalled, false);

  // 404, oversized (header and chunked stream) and empty responses return "".
  assert.equal(await metadata.fetchCover(`${srv.base}/missing.jpg`, parts, "j5"), "");
  assert.equal(await metadata.fetchCover(`${hugeSrv.base}/huge.jpg`, parts, "j6"), "");
  assert.equal(await metadata.fetchCover(`${chunkedHugeSrv.base}/chunked.jpg`, parts, "j6b"), "");
  assert.equal(await metadata.fetchCover(`${srv.base}/empty.jpg`, parts, "j7"), "");

  // Abort propagates AbortError.
  const ctrl = new AbortController();
  const pending = metadata.fetchCover(`${srv.base}/slow.jpg`, parts, "j8", { signal: ctrl.signal });
  await srv.asked("/slow.jpg", 1);
  ctrl.abort();
  await assert.rejects(pending, (e) => e instanceof AbortError);
});
