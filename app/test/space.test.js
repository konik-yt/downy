const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spaceNeeds, findShort, shortMessage, fullMessage, freeBytes, saysFull, sizes } = require("../src/main/space");
const { buildOptions } = require("../src/main/formats");
const { tempDir } = require("./helpers");

const MB = 1024 * 1024;

// Two folders that look like two drives, by the id fs.stat gives for them.
function drives(t) {
  const root = tempDir(t);
  const partsDir = path.join(root, "parts");
  const other = path.join(root, "other");
  fs.mkdirSync(partsDir);
  fs.mkdirSync(other);
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, "stat", async (p) => {
    const s = await stat(p);
    s.dev = String(p).startsWith(other) ? 2 : 1;
    return s;
  });
  return { partsDir, same: path.join(root, "Downy", "Downloads"), targetDir: path.join(other, "Downy", "Downloads"), other };
}

const file = (size, extra) => ({ kind: "file", mode: "segmented", streams: [{ size, path: "", segments: null, ...extra }] });
const bytes = (needs) => needs.map((n) => n.bytes);

test("a file is counted once on its own drive, and on both when the folder is on another drive", async (t) => {
  const { partsDir, same, targetDir, other } = drives(t);
  assert.deepEqual(bytes(await spaceNeeds(file(5 * MB), { partsDir, targetDir: same })), [5 * MB]);
  const needs = await spaceNeeds(file(5 * MB), { partsDir, targetDir });
  assert.deepEqual(needs, [{ dir: partsDir, bytes: 5 * MB, unfinished: true }, { dir: other, bytes: 5 * MB, unfinished: false }]);

  // The copy is what doesn't fit here, and it is found before the download starts.
  const short = await findShort(needs, async (dir) => (dir === other ? MB : 9 * MB));
  assert.equal(short.dir, other);
  assert.equal(await findShort(needs, async () => null), null);
});

test("a finished part file needs no more room, and only the copy to another drive counts", async (t) => {
  const { partsDir, targetDir } = drives(t);
  const part = path.join(partsDir, "x.bin");
  fs.writeFileSync(part, Buffer.alloc(MB));
  const job = file(MB, { path: part, segments: [{ start: 0, end: MB - 1, pos: MB }] });
  assert.deepEqual(bytes(await spaceNeeds(job, { partsDir, targetDir })), [0, MB]);
  fs.rmSync(part);
  assert.deepEqual(bytes(await spaceNeeds(job, { partsDir, targetDir })), [MB, MB], "a deleted part file is downloaded again");
});

test("the result counts for ZIP files, videos and clips, and not for audio that is encoded again", async (t) => {
  const { partsDir, same: targetDir } = drives(t);
  const need = async (job) => bytes(await spaceNeeds({ mode: "segmented", ...job }, { partsDir, targetDir }))[0];
  const st = (size, extra) => ({ size, path: "", ext: "m4a", ...extra });
  assert.equal(await need({ kind: "file", zip: { entries: [{ size: 300 }, { size: 500 }] }, streams: [st(100)] }), 900);
  assert.equal(await need({ kind: "video", streams: [st(900), st(100)] }), 1980);
  assert.equal(await need({ kind: "audio", streams: [st(100)] }), 198);
  assert.equal(await need({ kind: "audio", streams: [st(100, { ext: "webm" })] }), 100);
  assert.equal(await need({ kind: "mp3", streams: [st(100)] }), 100);
  // A tenth of a stream that is downloaded whole.
  assert.equal(await need({ kind: "video", duration: 100, clip: { start: 0, end: 10 }, streams: [st(1000)] }), 1098);
});

test("sizes that are only estimated never refuse a download", async (t) => {
  const { partsDir, same: targetDir } = drives(t);
  const { streams } = buildOptions({ formats: [{ format_id: "1", ext: "mp4", vcodec: "avc1", acodec: "mp4a", height: 720, filesize_approx: 5000 }] })[0];
  const http = { kind: "video", mode: "segmented", streams };
  const ytdlp = { kind: "video", mode: "ytdlp", expected: 5000, downloaded: 2000, streams };
  for (const job of [http, ytdlp]) assert.deepEqual(bytes(await spaceNeeds(job, { partsDir, targetDir })), [0]);
  // Once the drive is full, the estimate is good enough for the message.
  assert.deepEqual(bytes(await spaceNeeds(ytdlp, { partsDir, targetDir, estimates: true })), [3000]);
});

test("the message names the drive and two different numbers", { skip: process.platform !== "win32" && "drive letters" }, () => {
  const GB = 1024 * MB;
  const short = { dir: "D:\\Downy", bytes: Math.round(4.2 * GB), free: Math.round(1.1 * GB), unfinished: false };
  assert.equal(shortMessage(short), "Not enough space on drive D. This file needs 4.2 GB and 1.1 GB is free.");
  assert.equal(shortMessage({ ...short, dir: "c:\\x", unfinished: true }), "Not enough space on drive C. This file needs 4.2 GB and 1.1 GB is free. Downy keeps unfinished files there.");
  assert.equal(fullMessage([{ dir: "C:\\x" }, { dir: "D:\\y" }]), "Not enough space on drive C or drive D. Free some space, then try again.");
  assert.equal(shortMessage({ ...short, dir: "\\\\nas\\media\\x" }), "Not enough space on \\\\nas\\media. This file needs 4.2 GB and 1.1 GB is free.");
  assert.deepEqual(sizes(4 * GB + 5 * MB, 4 * GB), ["4101.0 MB", "4096.0 MB"]);
  assert.deepEqual(sizes(1001, 1000), ["1001 B", "1000 B"]);
  assert.deepEqual(sizes(GB, GB - 1), ["1073741824 B", "1073741823 B"]);
});

test("free space is read from the drive, and is null when the drive doesn't answer", async (t) => {
  const dir = tempDir(t);
  assert.ok((await freeBytes(dir)) > 0);
  assert.equal(await freeBytes(path.join(dir, "missing")), null);
});

test("ffmpeg and yt-dlp errors about a full drive are recognised", () => {
  assert.ok(saysFull("av_interleaved_write_frame(): No space left on device"));
  assert.ok(saysFull("ERROR: unable to write data: [Errno 28] No space left on device"));
  assert.ok(saysFull("ERROR: [WinError 112] Es steht nicht genug Speicherplatz auf dem Datenträger zur Verfügung"));
  assert.ok(!saysFull("ERROR: The server answered 500"));
});
