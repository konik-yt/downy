const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const cp = require("child_process");
// Stands in for ffmpeg and yt-dlp, which fail after printing `prints`. The manager takes spawn when it loads.
let prints = [];
cp.spawn = () => {
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: 1 });
  setImmediate(() => {
    for (const s of prints) proc.stderr.emit("data", s);
    proc.emit("close", 1);
  });
  return proc;
};
const { Manager } = require("../src/main/manager");
const tools = require("../src/main/tools");
const { spaceNeeds, findShort, shortMessage, fullMessage, freeBytes, sizes } = require("../src/main/space");
const { buildOptions } = require("../src/main/formats");
const { tempDir } = require("./helpers");

const MB = 1024 * 1024;

// Two folders that look like two drives, by the id fs.stat gives for them.
function drives(t) {
  const root = fs.realpathSync(tempDir(t)); // the drives come back with links followed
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
  // A clip is cut out of streams that hold more than the clip, whether they are whole or only its fragments.
  const clip = { kind: "video", duration: 100, clip: { start: 0, end: 10 } };
  assert.equal(await need({ ...clip, streams: [st(1000)] }), 1000);
  assert.equal(await need({ ...clip, streams: [st(10, { part: "init" }), st(500, { part: "data" })] }), 510);
});

test("sizes that are only estimated never refuse a download", async (t) => {
  const { partsDir, same: targetDir } = drives(t);
  const { streams } = buildOptions({ formats: [{ format_id: "1", ext: "mp4", vcodec: "avc1", acodec: "mp4a", height: 720, filesize_approx: 5000 }] })[0];
  const http = { kind: "video", mode: "segmented", streams };
  const ytdlp = { kind: "video", mode: "ytdlp", expected: 5000, downloaded: 2000, streams };
  for (const job of [http, ytdlp]) assert.deepEqual(bytes(await spaceNeeds(job, { partsDir, targetDir })), [0]);
  // Once the drive is full, the estimate is good enough for the message.
  assert.deepEqual(bytes(await spaceNeeds(ytdlp, { partsDir, targetDir, estimates: true })), [3000]);
  const joined = { ...ytdlp, selector: "137+140", downloaded: 5000 };
  assert.deepEqual(bytes(await spaceNeeds(joined, { partsDir, targetDir, estimates: true })), [4900]);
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

test("a folder that links to another place is named by where it leads", { skip: process.platform !== "win32" && "junctions" }, async (t) => {
  const root = fs.realpathSync(tempDir(t));
  fs.mkdirSync(path.join(root, "real"));
  fs.symlinkSync(path.join(root, "real"), path.join(root, "link"), "junction");
  const [need] = await spaceNeeds(file(1), { partsDir: path.join(root, "link", "parts"), targetDir: root });
  assert.equal(need.dir, path.join(root, "real"));
  assert.match(shortMessage({ dir: "\\\\?\\D:\\Downy", bytes: 2, free: 1 }), /on drive D\./);
});

test("ffmpeg and yt-dlp say the drive is full in any line they print", async (t) => {
  const root = tempDir(t);
  const m = new Manager({ dataDir: path.join(root, "data"), cache: {}, settings: { get: () => ({ downloadDir: root, connections: 1, maxActive: 1 }) } });
  t.after(() => m.shutdown());
  t.mock.method(tools, "find", () => "tool");
  const job = { id: "y", kind: "video", mode: "ytdlp", title: "x", url: "https://x/", selector: "b", streams: [] };
  const code = async (run, ...lines) => {
    prints = lines;
    return run().then(() => "no error", (e) => e.code);
  };
  const rt = () => ({ ctrl: new AbortController() });
  const ffmpeg = () => m.ffmpeg([], job, rt());
  const ytdlp = () => m.runYtdlp(job, rt());
  assert.equal(await code(ffmpeg, "av_interleaved_write_frame(): No space left on device\n", "Conversion failed!\n"), "ENOSPC");
  assert.equal(await code(ffmpeg, "Invalid data found\n"), undefined);
  assert.equal(await code(ytdlp, "av_interleaved_write_frame(): No space left on device\n", "ERROR: Postprocessing: Conversion failed!\n"), "ENOSPC");
  assert.equal(await code(ytdlp, "ERROR: [WinError 112] Es steht nicht genug Speicherplatz auf dem Datenträger zur Verfügung\n"), "ENOSPC");
  assert.equal(await code(ytdlp, "ERROR: The server answered 500\n"), undefined);
});

test("a failed yt-dlp shows its ERROR line, however its output is split up", async (t) => {
  const root = tempDir(t);
  const m = new Manager({ dataDir: path.join(root, "data"), cache: {}, settings: { get: () => ({ downloadDir: root, connections: 1, maxActive: 1 }) } });
  t.after(() => m.shutdown());
  t.mock.method(tools, "find", () => "tool");
  const job = { id: "y", kind: "video", mode: "ytdlp", title: "x", url: "https://x/", selector: "b", streams: [] };
  const message = (...chunks) => {
    prints = chunks;
    return m.runYtdlp(job, { ctrl: new AbortController() }).then(() => "no error", (e) => e.message);
  };
  assert.equal(await message("frame dropped\r\nERROR: The server answered 500\r\n"), "ERROR: The server answered 500");
  assert.equal(await message("frame dropped\nERR", "OR: The server answered 500\n", "\n"), "ERROR: The server answered 500");
  assert.equal(await message("Traceback:\n  it broke\n", "\n"), "it broke");
  assert.equal(await message(), "yt-dlp failed");
});
