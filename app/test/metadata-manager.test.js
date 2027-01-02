const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { once } = require("events");
const { Manager } = require("../src/main/manager");
const { Settings } = require("../src/main/settings");
const { AbortError } = require("../src/main/segmented");
const tools = require("../src/main/tools");
const { fileServer } = require("./helpers");

const FFMPEG = tools.find("ffmpeg");
const FFPROBE = tools.find("ffprobe");
const HAS_FFMPEG = !!(FFMPEG && FFPROBE);

function makeMedia(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const run = (args) => execFileSync(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", ...args], { windowsHide: true });
  const files = {
    video: path.join(dir, "video.mp4"),
    audio: path.join(dir, "audio.m4a"),
    combined: path.join(dir, "combined.mp4"),
    webm: path.join(dir, "video.webm"),
    opus: path.join(dir, "audio.opus"),
    mp3: path.join(dir, "audio.mp3"),
    pcm: path.join(dir, "audio.wav"),
    avi: path.join(dir, "video.avi"),
    jpg: path.join(dir, "cover.jpg"),
    png: path.join(dir, "cover.png"),
    webp: path.join(dir, "cover.webp"),
  };
  run(["-f", "lavfi", "-i", "color=c=blue:s=64x48:r=10:d=8", "-c:v", "mpeg4", "-pix_fmt", "yuv420p", files.video]);
  run(["-f", "lavfi", "-i", "sine=f=440:d=8", "-c:a", "aac", files.audio]);
  run(["-i", files.video, "-i", files.audio, "-c", "copy", files.combined]);
  run(["-f", "lavfi", "-i", "color=c=blue:s=64x48:r=10:d=4", "-c:v", "libvpx", "-f", "lavfi", "-i", "sine=f=440:d=4", "-c:a", "libopus", "-shortest", files.webm]);
  run(["-f", "lavfi", "-i", "sine=f=440:d=4", "-c:a", "libopus", files.opus]);
  run(["-f", "lavfi", "-i", "sine=f=440:d=4", "-c:a", "libmp3lame", "-q:a", "4", "-metadata", "title=Existing Title", files.mp3]);
  run(["-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "2", "-c:a", "pcm_u8", files.pcm]);
  run(["-i", files.video, "-i", files.audio, "-c", "copy", files.avi]);
  run(["-f", "lavfi", "-i", "color=c=red:s=32x32:d=1", "-frames:v", "1", files.jpg]);
  run(["-f", "lavfi", "-i", "color=c=green:s=32x32:d=1", "-frames:v", "1", files.png]);
  run(["-f", "lavfi", "-i", "color=c=yellow:s=32x32:d=1", "-frames:v", "1", files.webp]);
  return Object.fromEntries(Object.entries(files).map(([k, p]) => [k, fs.readFileSync(p)]));
}

function probe(file) {
  const out = execFileSync(FFPROBE, [
    "-v", "error",
    "-show_entries", "format=duration:format_tags=title,artist,comment:stream=codec_type,codec_name:stream_disposition=attached_pic:stream_tags=artist:chapter=start_time,end_time:chapter_tags=title",
    "-of", "json",
    file,
  ], { encoding: "utf8", windowsHide: true });
  return JSON.parse(out);
}

function setup(t, infoFn, extraSettings = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "downy-meta-mgr-"));
  const dataDir = path.join(root, "data");
  const settings = new Settings(dataDir);
  settings.set({ downloadDir: path.join(root, "Downy"), connections: 2, maxActive: 3, organize: true, ...extraSettings });
  const cache = { get: async () => ({ info: infoFn(), file: "" }) };
  const m = new Manager({ dataDir, cache, settings });
  t.after(async () => {
    await m.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { m, settings, root, dataDir };
}

let media;
if (HAS_FFMPEG) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "downy-meta-media-"));
  try {
    media = makeMedia(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const CHAPTERS = [
  { start_time: 0, end_time: 2, title: "Intro" },
  { start_time: 2, end_time: 5, title: "Main=Part; #1" },
  { start_time: 5, end_time: 8, title: "Outro" },
];

function baseInfo(base, extra = {}) {
  return {
    id: "vid",
    title: "Test Media",
    duration: 8,
    thumbnail: "",
    formats: [
      { format_id: "v1", ext: "mp4", protocol: "https", url: `${base}/v.mp4`, vcodec: "mp4v", acodec: "none", height: 720, filesize: media.video.length, http_headers: {} },
      { format_id: "a1", ext: "m4a", protocol: "https", url: `${base}/a.m4a`, vcodec: "none", acodec: "mp4a", abr: 128, filesize: media.audio.length, http_headers: {} },
    ],
    ...extra,
  };
}

test("segmented MP3 converts WebP cover to JPEG, sets artist fallback to channel, and cleans up temp files", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, {
    "/v.mp4": { body: media.video },
    "/a.m4a": { body: media.audio },
    "/cover.webp": { body: media.webp },
  });
  const { m } = setup(t, () => baseInfo(srv.base, {
    thumbnail: `${srv.base}/cover.webp`,
    channel: "Channel Artist",
    uploader: "Uploader Name",
  }));

  const finished = once(m, "finished");
  await m.add("http://video.test/watch", "mp3");
  const [done] = await finished;

  assert.equal(done.status, "done");
  assert.deepEqual(fs.readdirSync(m.partsDir()), []);
  const info = probe(done.filepath);
  assert.equal(info.streams.find((s) => s.codec_type === "audio")?.codec_name, "mp3");
  const cover = info.streams.find((s) => s.disposition?.attached_pic === 1);
  assert.ok(cover, "cover stream is attached_pic");
  assert.equal(cover.codec_name, "mjpeg");
  assert.equal(info.format.tags.artist, "Channel Artist");
  assert.equal(info.format.tags.title, "Test Media");
  assert.equal(info.format.tags.comment, "http://video.test/watch");
});

test("segmented M4A embeds PNG cover directly, joins artists, and handles trimmed clips", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, {
    "/v.mp4": { body: media.video },
    "/a.m4a": { body: media.audio },
    "/cover.png": { body: media.png },
  });
  const { m } = setup(t, () => baseInfo(srv.base, {
    thumbnail: `${srv.base}/cover.png`,
    artists: ["Alice", "Bob"],
    channel: "Ignored Channel",
  }));

  const finished = once(m, "finished");
  await m.add("http://video.test/watch", "m4a", {}, { start: 2, end: 5 });
  const [done] = await finished;

  const info = probe(done.filepath);
  assert.equal(info.streams.find((s) => s.codec_type === "audio")?.codec_name, "aac");
  const cover = info.streams.find((s) => s.disposition?.attached_pic === 1);
  assert.ok(cover);
  assert.equal(cover.codec_name, "png");
  assert.equal(info.format.tags.artist, "Alice, Bob");
  assert.ok(Number(info.format.duration) >= 2.5 && Number(info.format.duration) <= 3.6);
});

test("segmented MP4 video embeds chapters and shifts them for a trimmed clip", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, {
    "/v.mp4": { body: media.video },
    "/a.m4a": { body: media.audio },
  });
  const { m } = setup(t, () => baseInfo(srv.base, { chapters: CHAPTERS }));

  const f1 = once(m, "finished");
  await m.add("http://video.test/full", "v720");
  const [full] = await f1;
  const fullInfo = probe(full.filepath);
  assert.deepEqual(fullInfo.streams.filter((s) => s.codec_type === "video" || s.codec_type === "audio").map((s) => s.codec_type), ["video", "audio"]);
  assert.deepEqual(fullInfo.chapters.map((c) => c.tags.title), ["Intro", "Main=Part; #1", "Outro"]);

  const f2 = once(m, "finished");
  await m.add("http://video.test/clip", "v720", {}, { start: 3, end: 6 });
  const [clip] = await f2;
  const clipInfo = probe(clip.filepath);
  assert.deepEqual(clipInfo.chapters.map((c) => ({
    start: Number(c.start_time),
    end: Number(c.end_time),
    title: c.tags.title,
  })), [
    { start: 0, end: 2, title: "Main=Part; #1" },
    { start: 2, end: 3, title: "Outro" },
  ]);
  assert.deepEqual(fs.readdirSync(m.partsDir()), []);
});

test("segmented MKV fallback keeps chapters and streams intact", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, {
    "/v.mp4": { body: media.video },
    "/p.wav": { body: media.pcm },
  });
  const { m } = setup(t, () => baseInfo(srv.base, {
    chapters: CHAPTERS,
    formats: [
      { format_id: "v1", ext: "mp4", protocol: "https", url: `${srv.base}/v.mp4`, vcodec: "mp4v", acodec: "none", height: 720, filesize: media.video.length, http_headers: {} },
      { format_id: "a1", ext: "wav", protocol: "https", url: `${srv.base}/p.wav`, vcodec: "none", acodec: "pcm_u8", abr: 128, filesize: media.pcm.length, http_headers: {} },
    ],
  }));

  const finished = once(m, "finished");
  await m.add("http://video.test/mkv", "v720");
  const [done] = await finished;

  assert.ok(done.filepath.endsWith(".mkv"));
  const info = probe(done.filepath);
  assert.deepEqual(info.streams.map((s) => s.codec_type), ["video", "audio"]);
  assert.deepEqual(info.chapters.map((c) => c.tags.title), ["Intro", "Main=Part; #1", "Outro"]);
});

test("segmented MP4 keeps both embedded subtitles and chapters", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, {
    "/v.mp4": { body: media.video },
    "/a.m4a": { body: media.audio },
    "/en.srt": { body: Buffer.from("1\n00:00:00,500 --> 00:00:02,000\nHello\n") },
  });
  const { m } = setup(t, () => baseInfo(srv.base, {
    chapters: CHAPTERS,
    subtitles: { en: [{ ext: "srt", name: "English", url: `${srv.base}/en.srt` }] },
  }));

  const finished = once(m, "finished");
  await m.add("http://video.test/subs", "v720", {}, null, ["en"]);
  const [done] = await finished;

  const info = probe(done.filepath);
  assert.ok(info.streams.some((s) => s.codec_type === "subtitle"));
  assert.equal(info.chapters.length, 3);
});

test("single-stream combined segmented video embeds chapters cleanly", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, { "/c.mp4": { body: media.combined } });
  const { m } = setup(t, () => ({
    id: "comb",
    title: "Combined",
    duration: 8,
    thumbnail: "",
    chapters: CHAPTERS,
    formats: [
      { format_id: "c1", ext: "mp4", protocol: "https", url: `${srv.base}/c.mp4`, vcodec: "mp4v", acodec: "mp4a", height: 720, filesize: media.combined.length, http_headers: {} },
    ],
  }));

  const finished = once(m, "finished");
  await m.add("http://video.test/combined", "v720");
  const [done] = await finished;

  const info = probe(done.filepath);
  assert.deepEqual(info.streams.filter((s) => s.codec_type === "video" || s.codec_type === "audio").map((s) => s.codec_type), ["video", "audio"]);
  assert.deepEqual(info.chapters.map((c) => c.tags.title), ["Intro", "Main=Part; #1", "Outro"]);
});

test("embedMetadata false skips cover, artist and chapters and never fetches the thumbnail", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, {
    "/v.mp4": { body: media.video },
    "/a.m4a": { body: media.audio },
    "/cover.jpg": { body: media.jpg },
  });
  const { m } = setup(t, () => baseInfo(srv.base, {
    thumbnail: `${srv.base}/cover.jpg`,
    artist: "Should Skip",
    chapters: CHAPTERS,
  }), { embedMetadata: false });

  const f1 = once(m, "finished");
  await m.add("http://video.test/no-audio-tags", "mp3");
  const [mp3] = await f1;
  const mp3Info = probe(mp3.filepath);
  assert.equal(mp3Info.streams.some((s) => s.disposition?.attached_pic === 1), false);
  assert.equal(mp3Info.format.tags.artist, undefined);
  assert.equal(srv.log.some((r) => r.path === "/cover.jpg"), false);

  const f2 = once(m, "finished");
  await m.add("http://video.test/no-chapters", "v720");
  const [mp4] = await f2;
  assert.equal(probe(mp4.filepath).chapters.length, 0);
});

test("failed thumbnail download and failed ffmpeg cover/chapter pass never fail the download", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, {
    "/v.mp4": { body: media.video },
    "/a.m4a": { body: media.audio },
    "/bad.webp": { body: Buffer.from("not an image") },
    "/ok.jpg": { body: media.jpg },
  });
  const { m } = setup(t, () => baseInfo(srv.base, {
    thumbnail: `${srv.base}/missing.jpg`,
    artist: "Safe Artist",
    chapters: CHAPTERS,
  }));

  // 404 thumbnail
  const f1 = once(m, "finished");
  await m.add("http://video.test/404", "m4a");
  const [d1] = await f1;
  assert.equal(d1.status, "done");
  assert.equal(probe(d1.filepath).format.tags.artist, "Safe Artist");
  assert.equal(probe(d1.filepath).streams.some((s) => s.disposition?.attached_pic === 1), false);

  // Corrupt cover bytes that fail ffmpeg conversion
  const { m: m2 } = setup(t, () => baseInfo(srv.base, { thumbnail: `${srv.base}/bad.webp`, artist: "Safe Artist" }));
  const f2 = once(m2, "finished");
  await m2.add("http://video.test/bad", "mp3");
  const [d2] = await f2;
  assert.equal(d2.status, "done");
  assert.equal(probe(d2.filepath).format.tags.artist, "Safe Artist");
  assert.deepEqual(fs.readdirSync(m2.partsDir()), []);

  // Simulate ffmpeg rejecting a cover mux on the first try; retry without cover succeeds.
  const { m: m3 } = setup(t, () => baseInfo(srv.base, { thumbnail: `${srv.base}/ok.jpg`, artist: "Fallback Artist" }));
  const realFfmpeg = m3.ffmpeg.bind(m3);
  let audioTries = 0;
  m3.ffmpeg = async (args, j, rt) => {
    audioTries++;
    if (audioTries === 1 && args.includes("attached_pic")) throw new Error("cover rejected");
    return realFfmpeg(args, j, rt);
  };
  const f3 = once(m3, "finished");
  await m3.add("http://video.test/retry-cover", "mp3");
  const [d3] = await f3;
  assert.equal(d3.status, "done");
  assert.equal(audioTries, 2);
  assert.equal(probe(d3.filepath).format.tags.artist, "Fallback Artist");

  // Simulate ffmpeg rejecting MP4 with chapters; retry MP4 without chapters succeeds.
  const { m: m4 } = setup(t, () => baseInfo(srv.base, { chapters: CHAPTERS }));
  const realFfmpeg4 = m4.ffmpeg.bind(m4);
  let videoTries = 0;
  m4.ffmpeg = async (args, j, rt) => {
    videoTries++;
    if (videoTries === 1 && args.includes("-map_chapters")) throw new Error("chapters rejected");
    return realFfmpeg4(args, j, rt);
  };
  const f4 = once(m4, "finished");
  await m4.add("http://video.test/retry-chapters", "v720");
  const [d4] = await f4;
  assert.equal(d4.status, "done");
  assert.ok(d4.filepath.endsWith(".mp4"), "keeps MP4 container instead of switching to MKV");
  assert.equal(videoTries, 2);
  assert.equal(probe(d4.filepath).chapters.length, 0);
});

test("yt-dlp path tags mp3, m4a, mp4 clip, mkv and webm, skips unsupported containers, and survives errors", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, {
    "/cover.webp": { body: media.webp },
    "/cover.jpg": { body: media.jpg },
  });
  const { m, root, settings } = setup(t, () => ({}));
  const outDir = path.join(root, "yt");
  fs.mkdirSync(outDir, { recursive: true });
  const rt = () => ({ ctrl: new AbortController(), proc: null });

  // MP3 with WebP cover + artist, keeps existing title
  const mp3File = path.join(outDir, "song.mp3");
  fs.writeFileSync(mp3File, media.mp3);
  await m.tagYtdlp({ id: "y1", kind: "mp3", filepath: mp3File, thumbnail: `${srv.base}/cover.webp`, artist: "YT Artist" }, rt());
  const mp3Info = probe(mp3File);
  assert.equal(mp3Info.streams.find((s) => s.disposition?.attached_pic === 1)?.codec_name, "mjpeg");
  assert.equal(mp3Info.format.tags.artist, "YT Artist");
  assert.equal(mp3Info.format.tags.title, "Existing Title");

  // M4A with JPEG cover
  const m4aFile = path.join(outDir, "song.m4a");
  fs.writeFileSync(m4aFile, media.audio);
  await m.tagYtdlp({ id: "y2", kind: "audio", filepath: m4aFile, thumbnail: `${srv.base}/cover.jpg`, artist: "YT Uploader" }, rt());
  const m4aInfo = probe(m4aFile);
  assert.equal(m4aInfo.streams.find((s) => s.disposition?.attached_pic === 1)?.codec_name, "mjpeg");
  assert.equal(m4aInfo.format.tags.artist, "YT Uploader");

  // MP4 trimmed clip with shifted chapters
  const mp4File = path.join(outDir, "clip.mp4");
  fs.writeFileSync(mp4File, media.combined);
  await m.tagYtdlp({
    id: "y3", kind: "video", filepath: mp4File, clip: { start: 3, end: 6 },
    chapters: [{ start: 0, end: 2, title: "Intro" }, { start: 2, end: 5, title: "Main" }, { start: 5, end: 8, title: "Outro" }],
  }, rt());
  const mp4Info = probe(mp4File);
  assert.deepEqual(mp4Info.chapters.map((c) => ({ start: Number(c.start_time), end: Number(c.end_time), title: c.tags.title })), [
    { start: 0, end: 2, title: "Main" },
    { start: 2, end: 3, title: "Outro" },
  ]);

  // WebM with chapters
  const webmFile = path.join(outDir, "clip.webm");
  fs.writeFileSync(webmFile, media.webm);
  await m.tagYtdlp({
    id: "y4", kind: "video", filepath: webmFile,
    chapters: [{ start: 0, end: 2, title: "First" }, { start: 2, end: 4, title: "Second" }],
  }, rt());
  assert.deepEqual(probe(webmFile).chapters.map((c) => c.tags.title), ["First", "Second"]);

  // Opus skips cover download quietly and still tags artist
  const opusFile = path.join(outDir, "song.opus");
  fs.writeFileSync(opusFile, media.opus);
  const hitsBefore = srv.log.length;
  await m.tagYtdlp({ id: "y5", kind: "audio", filepath: opusFile, thumbnail: `${srv.base}/cover.jpg`, artist: "Opus Artist" }, rt());
  assert.equal(srv.log.length, hitsBefore, "no thumbnail fetched for unsupported cover container");
  const opusInfo = probe(opusFile);
  assert.equal(opusInfo.streams.some((s) => s.disposition?.attached_pic === 1), false);
  const opusArtist = opusInfo.format?.tags?.artist || opusInfo.streams.find((s) => s.codec_type === "audio")?.tags?.artist;
  assert.equal(opusArtist, "Opus Artist");

  // AVI skips chapters quietly and keeps original bytes intact
  const aviFile = path.join(outDir, "video.avi");
  fs.writeFileSync(aviFile, media.avi);
  await m.tagYtdlp({ id: "y6", kind: "video", filepath: aviFile, chapters: [{ start: 0, end: 2, title: "Skip" }] }, rt());
  assert.deepEqual(fs.readFileSync(aviFile), media.avi);

  // Failed tagging keeps original file intact and leaves no temp files
  const badFile = path.join(outDir, "safe.mp4");
  fs.writeFileSync(badFile, media.combined);
  const origFfmpeg = m.ffmpeg.bind(m);
  m.ffmpeg = async () => { throw new Error("boom"); };
  await m.tagYtdlp({ id: "y7", kind: "video", filepath: badFile, chapters: [{ start: 0, end: 2, title: "Fail" }] }, rt());
  assert.deepEqual(fs.readFileSync(badFile), media.combined);
  assert.equal(fs.readdirSync(outDir).some((n) => n.includes("tagtmp")), false);

  // Setting off leaves file untouched
  m.ffmpeg = origFfmpeg;
  settings.set({ embedMetadata: false });
  const offFile = path.join(outDir, "off.mp3");
  fs.writeFileSync(offFile, media.mp3);
  await m.tagYtdlp({ id: "y8", kind: "mp3", filepath: offFile, thumbnail: `${srv.base}/cover.jpg`, artist: "No" }, rt());
  assert.deepEqual(fs.readFileSync(offFile), media.mp3);

  // Failed cover embed retries with artist only
  settings.set({ embedMetadata: true });
  const retryFile = path.join(outDir, "retry.mp3");
  fs.writeFileSync(retryFile, media.mp3);
  let calls = 0;
  m.ffmpeg = async (args, j, r) => {
    calls++;
    if (calls === 1) throw new Error("cover failed");
    return origFfmpeg(args, j, r);
  };
  await m.tagYtdlp({ id: "y9", kind: "mp3", filepath: retryFile, thumbnail: `${srv.base}/cover.jpg`, artist: "Kept Artist" }, rt());
  assert.equal(calls, 2);
  assert.equal(probe(retryFile).format.tags.artist, "Kept Artist");
  assert.deepEqual(fs.readdirSync(m.partsDir()), []);

  // Full run() wiring for mode "ytdlp" calls tagYtdlp after runYtdlp finishes.
  const wired = path.join(outDir, "wired.mp3");
  m.ffmpeg = origFfmpeg;
  m.runYtdlp = async (j) => {
    fs.writeFileSync(wired, media.mp3);
    j.filepath = wired;
  };
  const job = {
    id: "y10", mode: "ytdlp", kind: "mp3", url: "https://video.test/yt", title: "Wired",
    streams: [], downloaded: 0, expected: 0, thumbnail: `${srv.base}/cover.jpg`, artist: "Wired Artist",
  };
  m.jobs.set(job.id, job);
  await m.run(job, rt());
  assert.equal(job.status, "done");
  assert.equal(probe(wired).format.tags.artist, "Wired Artist");
  assert.equal(probe(wired).streams.find((s) => s.disposition?.attached_pic === 1)?.codec_name, "mjpeg");

  // tagYtdlp preserves existing embedded subtitles when adding chapters.
  const subSrt = path.join(outDir, "en.srt");
  fs.writeFileSync(subSrt, "1\n00:00:00,500 --> 00:00:02,000\nHello\n");
  const withSub = path.join(outDir, "with-sub.mp4");
  execFileSync(FFMPEG, [
    "-y", "-hide_banner", "-loglevel", "error",
    "-i", path.join(outDir, "clip.mp4"), "-i", subSrt,
    "-map", "0:v:0", "-map", "0:a:0", "-map", "1:0",
    "-c", "copy", "-c:s", "mov_text", "-metadata:s:s:0", "language=eng", withSub,
  ], { windowsHide: true });
  await m.tagYtdlp({ id: "y11", kind: "video", filepath: withSub, chapters: [{ start: 0, end: 2, title: "Part 1" }] }, rt());
  const subInfo = probe(withSub);
  assert.ok(subInfo.streams.some((s) => s.codec_type === "subtitle"));
  assert.deepEqual(subInfo.chapters.map((c) => c.tags.title), ["Part 1"]);
});

test("abort during tagYtdlp propagates AbortError and marks cancelled instead of done", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, { "/slow.jpg": { body: media.jpg, hold: true } });
  const { m, root } = setup(t, () => ({}));
  const outDir = path.join(root, "yt-abort");
  fs.mkdirSync(outDir, { recursive: true });

  // Abort while fetching cover in tagYtdlp
  const f1 = path.join(outDir, "a.mp3");
  fs.writeFileSync(f1, media.mp3);
  const ctrl1 = new AbortController();
  const job1 = { id: "ab1", mode: "ytdlp", kind: "mp3", filepath: f1, thumbnail: `${srv.base}/slow.jpg`, artist: "A", streams: [], cancelling: true };
  m.runYtdlp = async (j) => { j.filepath = f1; };
  const p1 = m.run(job1, { ctrl: ctrl1, proc: null });
  await srv.asked("/slow.jpg", 1);
  ctrl1.abort();
  await p1;
  assert.equal(job1.status, "cancelled");

  // Abort while ffmpeg remuxes in tagYtdlp
  const f2 = path.join(outDir, "b.mp4");
  fs.writeFileSync(f2, media.combined);
  const ctrl2 = new AbortController();
  const job2 = { id: "ab2", mode: "ytdlp", kind: "video", filepath: f2, chapters: [{ start: 0, end: 2, title: "One" }], streams: [] };
  m.ffmpeg = async () => {
    ctrl2.abort();
    throw new AbortError();
  };
  await assert.rejects(m.tagYtdlp(job2, { ctrl: ctrl2, proc: null }), (e) => e instanceof AbortError);
  assert.equal(job2.status, "merging");
  assert.equal(fs.readdirSync(outDir).some((n) => n.includes("tagtmp")), false);
  assert.deepEqual(fs.readdirSync(m.partsDir()), []);
});

test("cleanup removes leftover cover and chapter temp files only inside partsDir", (t) => {
  const { m } = setup(t, () => ({}));
  const parts = m.partsDir();
  const cover = path.join(parts, "jclean.cover.jpg");
  const chap = path.join(parts, "jclean.chapters.ffmeta");
  const outside = path.join(path.dirname(parts), "jclean.cover.jpg");
  fs.writeFileSync(cover, "x");
  fs.writeFileSync(chap, "y");
  fs.writeFileSync(outside, "keep");
  m.cleanup({ id: "jclean", thumbnail: "https://img.test/a.jpg", chapters: [{ start: 0, end: 2, title: "A" }] });
  assert.equal(fs.existsSync(cover), false);
  assert.equal(fs.existsSync(chap), false);
  assert.equal(fs.existsSync(outside), true);
});

test("sweepParts protects cover, chapters and subtitle temp files for unfinished jobs and sweeps leftovers", (t) => {
  const { m, root } = setup(t, () => ({}));
  const parts = m.partsDir();
  const put = (name) => {
    const file = path.join(parts, name);
    fs.writeFileSync(file, "temp");
    return file;
  };

  // Unfinished jobs across active/waiting/paused/error states keep their temp files.
  const dlDir = path.join(root, "dl");
  fs.mkdirSync(dlDir, { recursive: true });
  const tagTmp = path.join(dlDir, ".run2.tagtmp.mp3");
  fs.writeFileSync(tagTmp, "remux");
  m.jobs.set("run1", { id: "run1", status: "merging", mode: "segmented", kind: "video", streams: [] });
  m.jobs.set("run2", { id: "run2", status: "downloading", mode: "ytdlp", kind: "mp3", title: "Track", filepath: path.join(dlDir, "Track.mp3"), streams: [] });
  m.jobs.set("err1", { id: "err1", status: "error", mode: "segmented", kind: "video", streams: [] });
  const keep = [
    put("run1.cover.jpg"),
    put("run1.chapters.ffmeta"),
    put("run1.sub.0.srt"),
    put("run2.cover.webp"),
    put("run2.chapters.ffmeta"),
    put("run2.sub.0.in.vtt"),
    put("err1.cover.png"),
  ];
  for (const status of ["queued", "scheduled", "paused"]) {
    m.jobs.set(status, { id: status, status, mode: "segmented", kind: "video", streams: [] });
    keep.push(put(`${status}.cover.jpg`), put(`${status}.chapters.ffmeta`), put(`${status}.sub.0.srt`));
  }

  // Finished, cancelled, removed and unrelated temp files are swept.
  m.jobs.set("done1", { id: "done1", status: "done", mode: "segmented", kind: "mp3", streams: [] });
  m.jobs.set("can1", { id: "can1", status: "cancelled", mode: "segmented", kind: "video", streams: [] });
  const drop = [
    put("done1.cover.jpg"),
    put("done1.chapters.ffmeta"),
    put("done1.sub.0.srt"),
    put("can1.cover.jpg"),
    put("can1.chapters.ffmeta"),
    put("can1.sub.0.srt"),
    put("gone1.cover.jpg"),
    put("gone1.chapters.ffmeta"),
    put("gone1.sub.0.srt"),
    put("stale.tmp"),
    put("run1.other.tmp"),
  ];

  // tagYtdlp temp file written beside the download is outside partsDir and untouched.
  m.sweepParts();

  for (const f of keep) assert.equal(fs.existsSync(f), true, `expected kept: ${path.basename(f)}`);
  for (const f of drop) assert.equal(fs.existsSync(f), false, `expected swept: ${path.basename(f)}`);
  assert.equal(fs.existsSync(tagTmp), true, "tagtmp beside download is untouched");
});

test("sweepParts during ffmpeg keeps cover, chapters and subtitles intact for a real segmented download", { skip: !HAS_FFMPEG && "ffmpeg/ffprobe not found" }, async (t) => {
  const srv = await fileServer(t, {
    "/v.mp4": { body: media.video },
    "/a.m4a": { body: media.audio },
    "/cover.jpg": { body: media.jpg },
    "/en.srt": { body: Buffer.from("1\n00:00:00,500 --> 00:00:02,000\nHello\n") },
  });
  const { m, settings } = setup(t, () => baseInfo(srv.base, {
    thumbnail: `${srv.base}/cover.jpg`,
    artist: "Sweep Artist",
    chapters: CHAPTERS,
    subtitles: { en: [{ ext: "srt", name: "English", url: `${srv.base}/en.srt` }] },
  }));
  // Mirror main.js wiring where every settings change calls sweepParts().
  settings.on("change", () => m.sweepParts());

  const realFfmpeg = m.ffmpeg.bind(m);
  m.ffmpeg = async (args, j, rt) => {
    settings.set({ maxActive: 2 });
    return realFfmpeg(args, j, rt);
  };

  const f1 = once(m, "finished");
  await m.add("http://video.test/audio-sweep", "mp3");
  const [mp3] = await f1;
  const mp3Info = probe(mp3.filepath);
  assert.equal(mp3Info.streams.find((s) => s.disposition?.attached_pic === 1)?.codec_name, "mjpeg");
  assert.equal(mp3Info.format.tags.artist, "Sweep Artist");

  const f2 = once(m, "finished");
  await m.add("http://video.test/video-sweep", "v720", {}, null, ["en"]);
  const [mp4] = await f2;
  const mp4Info = probe(mp4.filepath);
  assert.equal(mp4Info.chapters.length, 3);
  assert.ok(mp4Info.streams.some((s) => s.codec_type === "subtitle"));
  assert.deepEqual(fs.readdirSync(m.partsDir()), []);
});

test("draftVideo and resolvePick store artist on audio, chapters on video, and skip invalid thumbnail strings", async (t) => {
  const { m } = setup(t, () => ({
    id: "vid",
    title: "Track",
    duration: 10,
    artist: "The Artist",
    channel: "The Channel",
    thumbnail: "ftp://invalid",
    thumbnails: [{ url: "https://img.test/best.webp" }],
    chapters: CHAPTERS,
    formats: [
      { format_id: "v1", ext: "mp4", protocol: "https", url: "https://video.test/v.mp4", vcodec: "mp4v", acodec: "none", height: 720, http_headers: {} },
      { format_id: "a1", ext: "m4a", protocol: "https", url: "https://video.test/a.m4a", vcodec: "none", acodec: "mp4a", abr: 128, http_headers: {} },
    ],
  }));

  const vid = await m.draftVideo("http://video.test/watch", "v720");
  assert.equal(vid.artist, undefined);
  assert.equal(vid.chapters.length, 3);
  assert.equal(vid.thumbnail, "https://img.test/best.webp");

  const aud = await m.draftVideo("http://video.test/watch", "mp3");
  assert.equal(aud.artist, "The Artist");
  assert.equal(aud.chapters, undefined);
  assert.equal(aud.thumbnail, "https://img.test/best.webp");

  const plAud = m.draftEntry({ id: "vid", url: "http://video.test/watch", title: "Track", duration: 10, thumbnail: "" }, "mp3", "List");
  await m.resolvePick(plAud, { ctrl: new AbortController() });
  assert.equal(plAud.artist, "The Artist");
  assert.equal(plAud.thumbnail, "https://img.test/best.webp");

  const plVid = m.draftEntry({ id: "vid", url: "http://video.test/watch", title: "Track", duration: 10, thumbnail: "" }, "v720", "List");
  await m.resolvePick(plVid, { ctrl: new AbortController() });
  assert.equal(plVid.chapters.length, 3);
  assert.equal(plVid.thumbnail, "https://img.test/best.webp");
});
