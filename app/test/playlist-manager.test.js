const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { once } = require("events");
const { fileServer, randomBytes } = require("./helpers");
const { manager, savedRows, fakeFfmpeg, until } = require("./manager-helpers");
const { Manager } = require("../src/main/manager");
const { Settings } = require("../src/main/settings");

// Videos the fake YouTube knows. Each has video files at its heights and one audio file.
const VIDEOS = {
  aaaaaaaaaaa: { title: "Alpha", heights: [1080, 720, 360] },
  bbbbbbbbbbb: { title: "Bravo", heights: [360] },
  ddddddddddd: { title: "Delta", heights: [720] },
};

const entry = (id, title) => ({
  id, title, duration: 60, url: `https://www.youtube.com/watch?v=${id}`, thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
});
const LISTING = {
  id: "PLmix", title: "My: Mix?", url: "https://www.youtube.com/playlist?list=PLmix", channel: "Someone",
  entries: [
    entry("aaaaaaaaaaa", "Alpha"), entry("bbbbbbbbbbb", "Bravo"), entry("ccccccccccc", "Charlie, private"), entry("ddddddddddd", "Delta"),
  ],
};
const files = () => {
  const out = { "/a.m4a": { body: randomBytes(3000) } };
  for (const [id, v] of Object.entries(VIDEOS)) for (const h of v.heights) out[`/${id}.${h}.mp4`] = { body: randomBytes(4000 + h) };
  return out;
};

function info(base, id) {
  const v = VIDEOS[id];
  return {
    id, title: v.title, duration: 60, thumbnail: "",
    formats: [
      ...v.heights.map((h) => ({ format_id: `v${h}`, ext: "mp4", protocol: "https", url: `${base}/${id}.${h}.mp4`, vcodec: "avc1.64001f", acodec: "none", height: h, fps: 30, filesize: 4000 + h })),
      { format_id: "140", ext: "m4a", protocol: "https", url: `${base}/a.m4a`, vcodec: "none", acodec: "mp4a.40.2", abr: 128, filesize: 3000 },
    ],
  };
}

// `hold()` keeps every format lookup waiting until the function it returns is called.
function setup(t, base, { root } = {}) {
  const gets = [];
  let held = null;
  let release = () => {};
  const cache = {
    get: async (url) => {
      gets.push(url);
      if (held) await held;
      const id = new URL(url).searchParams.get("v");
      if (!VIDEOS[id]) throw new Error(`ERROR: [youtube] ${id}: Private video. Sign in if you've been granted access to this video`);
      return { info: info(base, id), file: "" };
    },
  };
  // Goes before the Manager's own cleanup, whose shutdown would wait for a lookup that is still held.
  t.after(() => release());
  const made = manager(t, { cache, root });
  const hold = () => {
    held = new Promise((resolve) => (release = resolve));
    return () => {
      held = null;
      release();
    };
  };
  return { ...made, gets, calls: fakeFfmpeg(t, made.m, "merged"), hold };
}

const statusOf = (m) => Object.fromEntries(m.list().map((d) => [d.title, d.status]));
const finishedAfter = (m, n) => new Promise((resolve) => {
  const done = [];
  m.on("finished", (d) => {
    done.push(d);
    if (done.length === n) resolve(done);
  });
});

test("the picked videos become one batch in the playlist's order, in a folder named after the playlist", async (t) => {
  const srv = await fileServer(t, files());
  const { m, values, gets, hold } = setup(t, srv.base);
  hold();
  const { batch, downloads } = m.addPlaylist(LISTING, ["ddddddddddd", "aaaaaaaaaaa", "not in the list"], "v720");

  // Listing order, not the order the ids came in, and only the picked ones.
  assert.deepEqual(downloads.map((d) => [d.title, d.batchIndex, d.batch]), [["Alpha", 1, batch], ["Delta", 2, batch]]);
  assert.deepEqual(downloads.map((d) => d.batchMode), ["one", "one"]);
  assert.deepEqual(m.batchJobs(batch).map((j) => j.title), ["Alpha", "Delta"]);
  assert.deepEqual(downloads.map((d) => [d.kind, d.folder, d.label, d.source]), Array(2).fill(["video", "720p", "MP4 file, quality 720p HD", "youtube"]));
  assert.equal(downloads[0].thumbnail, "https://i.ytimg.com/vi/aaaaaaaaaaa/mqdefault.jpg");

  // The first video starts, the second waits its turn, and nothing was read from YouTube for the rest.
  assert.deepEqual(gets, ["https://www.youtube.com/watch?v=aaaaaaaaaaa"]);
  assert.equal(m.get(downloads[1].id).status, "queued");

  const job = m.get(downloads[0].id);
  assert.equal(m.dirFor(job).rel, "YouTube/720p/My Mix");
  assert.equal(m.dirFor(job).abs, path.join(values.downloadDir, "YouTube", "720p", "My Mix"));
  values.organize = false;
  assert.equal(m.dirFor(job).rel, "YouTube/My Mix");
  assert.deepEqual(m.target(job), { dir: path.join(values.downloadDir, "YouTube", "My Mix"), name: "Alpha (720p).mp4" });
});

test("audio qualities keep their own format folder inside the playlist folder", (t) => {
  const { m } = setup(t, "http://unused");
  const draft = (quality) => m.draftEntry(entry("aaaaaaaaaaa", "Alpha"), quality, "My: Mix?");
  assert.equal(m.dirFor(draft("mp3")).rel, "YouTube/MP3/My Mix");
  assert.equal(m.dirFor(draft("m4a")).rel, "YouTube/M4A/My Mix");
  assert.equal(m.targetName(draft("mp3")), "Alpha.mp3");
  assert.throws(() => m.draftEntry(entry("aaaaaaaaaaa", "Alpha"), "v999", "x"), /not available/);
});

test("addPlaylist refuses a pick that matches no video", (t) => {
  const { m } = setup(t, "http://unused");
  assert.throws(() => m.addPlaylist(LISTING, [], "v720"), /Pick at least one video/);
  assert.throws(() => m.addPlaylist(LISTING, ["zzzzzzzzzzz"], "v720"), /Pick at least one video/);
  assert.throws(() => m.addPlaylist(LISTING, ["aaaaaaaaaaa"], "v999"), /not available/);
  assert.deepEqual(m.list(), []);
});

test("each video reads its formats when its turn comes and then downloads like any other file", async (t) => {
  const srv = await fileServer(t, files());
  const { m, values, gets, calls } = setup(t, srv.base);
  const finished = finishedAfter(m, 2);
  const ended = once(m, "batch-finished");
  m.addPlaylist(LISTING, ["aaaaaaaaaaa", "ddddddddddd"], "v720");
  const [alpha, delta] = await finished;

  assert.equal(alpha.status, "done");
  const folder = path.join(values.downloadDir, "YouTube", "720p", "My Mix");
  assert.deepEqual([alpha.filepath, delta.filepath], [path.join(folder, "Alpha (720p).mp4"), path.join(folder, "Delta (720p).mp4")]);
  assert.equal(fs.readFileSync(alpha.filepath, "utf8"), "merged");
  assert.equal(alpha.dir, "YouTube/720p/My Mix");
  assert.deepEqual(gets, ["aaaaaaaaaaa", "ddddddddddd"].map((id) => `https://www.youtube.com/watch?v=${id}`));
  assert.equal(calls.length, 2);

  // The 720p video and the audio of each video were fetched, and no other height.
  assert.deepEqual(srv.requested().sort(), ["/a.m4a", "/aaaaaaaaaaa.720.mp4", "/ddddddddddd.720.mp4"]);
  const [summary] = await ended;
  assert.deepEqual([summary.count, summary.saved, summary.failed], [2, 2, 0]);
});

test("a video without the height asked for takes the next height down and stays in the same folder", async (t) => {
  const srv = await fileServer(t, files());
  const { m, values } = setup(t, srv.base);
  const finished = finishedAfter(m, 2);
  m.addPlaylist(LISTING, ["aaaaaaaaaaa", "bbbbbbbbbbb"], "v720");
  const [, bravo] = await finished;

  // Bravo only has 360p. It keeps the 720p folder and says what it really is.
  assert.equal(bravo.filepath, path.join(values.downloadDir, "YouTube", "720p", "My Mix", "Bravo (360p).mp4"));
  assert.equal(bravo.label, "MP4 file, quality 360p");
  assert.ok(srv.requested().includes("/bbbbbbbbbbb.360.mp4"));
});

test("a video that cannot be read fails alone and the batch goes on with the next file", async (t) => {
  const srv = await fileServer(t, files());
  const { m } = setup(t, srv.base);
  const ended = once(m, "batch-finished", { signal: AbortSignal.timeout(5000) });
  const { batch } = m.addPlaylist(LISTING, ["aaaaaaaaaaa", "ccccccccccc", "ddddddddddd"], "v720");
  const [summary] = await ended;

  assert.deepEqual(summary, { id: batch, count: 3, saved: 2, failed: 1 });
  assert.deepEqual(statusOf(m), { Alpha: "done", "Charlie, private": "error", Delta: "done" });
  const failed = m.list().find((d) => d.title === "Charlie, private");
  assert.match(failed.error, /Private video/);
  assert.equal(srv.requested().some((p) => p.startsWith("/ccc")), false);
});

test("pausing a video while its formats are read stops it, and resuming starts it over", async (t) => {
  const srv = await fileServer(t, files());
  const { m, hold } = setup(t, srv.base);
  const release = hold();
  const { downloads } = m.addPlaylist(LISTING, ["aaaaaaaaaaa"], "v720");
  const id = downloads[0].id;
  m.pause(id);
  release();
  await until(m, (s) => s[id] === "paused");
  assert.deepEqual(srv.requested(), [], "nothing was downloaded");

  m.resume(id);
  await until(m, (s) => s[id] === "done");
  assert.ok(srv.requested().includes("/aaaaaaaaaaa.720.mp4"));
});

test("a playlist video that was waiting when Downy closed reads its formats when Downy starts again", async (t) => {
  const srv = await fileServer(t, files());
  const before = setup(t, srv.base);
  const release = before.hold();
  before.m.addPlaylist(LISTING, ["aaaaaaaaaaa", "ddddddddddd"], "v720");
  const stopped = before.m.shutdown({ resume: true }); // an update restarts Downy
  release();
  await stopped;
  assert.deepEqual(savedRows(before.dataDir).map((r) => [r.title, r.pick, r.sub, r.status]), [["Alpha", "v720", "My Mix", "queued"], ["Delta", "v720", "My Mix", "queued"]]);

  const { m, values } = setup(t, srv.base, { root: before.root });
  const finished = finishedAfter(m, 2);
  m.schedule();
  const done = await finished;
  assert.deepEqual(done.map((d) => path.basename(d.filepath)).sort(), ["Alpha (720p).mp4", "Delta (720p).mp4"]);
  assert.equal(path.dirname(done[0].filepath), path.join(values.downloadDir, "YouTube", "720p", "My Mix"));
});

test("a scheduled playlist waits for the schedule and reads nothing until released", async (t) => {
  const srv = await fileServer(t, files());
  const { m, dataDir, gets } = setup(t, srv.base);
  const { batch, downloads } = m.addPlaylist(LISTING, ["aaaaaaaaaaa", "ddddddddddd"], "v720", { schedule: true });

  assert.deepEqual(downloads.map((d) => [d.status, d.scheduled, d.batch]), [
    ["scheduled", true, batch],
    ["scheduled", true, batch],
  ]);
  assert.deepEqual(gets, []);
  assert.deepEqual(savedRows(dataDir).map((r) => [r.status, r.onSchedule]), [
    ["scheduled", true],
    ["scheduled", true],
  ]);

  const finished = finishedAfter(m, 2);
  m.releaseScheduled();
  const done = await finished;
  assert.deepEqual(done.map((d) => path.basename(d.filepath)), ["Alpha (720p).mp4", "Delta (720p).mp4"]);
  assert.deepEqual(gets, ["aaaaaaaaaaa", "ddddddddddd"].map((id) => `https://www.youtube.com/watch?v=${id}`));
});

function setupWithSettings(t, base, infoById, extraSettings = {}) {
  const root = fs.mkdtempSync(path.join(require("os").tmpdir(), "downy-pl-set-"));
  const dataDir = path.join(root, "data");
  const settings = new Settings(dataDir);
  settings.set({ downloadDir: path.join(root, "Downy"), connections: 2, maxActive: 3, organize: true, ...extraSettings });
  const cache = {
    get: async (url) => {
      const id = new URL(url).searchParams.get("v");
      return { info: { ...info(base, id), ...(infoById[id] || {}) }, file: "" };
    },
  };
  const m = new Manager({ dataDir, cache, settings });
  t.after(async () => {
    await m.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { m, settings, dataDir, calls: fakeFfmpeg(t, m, "merged") };
}

test("playlist videos resolve subtitles by language and skip missing ones cleanly", async (t) => {
  const srv = await fileServer(t, {
    ...files(),
    "/en.srt": { body: Buffer.from("1\n00:00:00,000 --> 00:00:01,000\nHi\n") },
    "/de.vtt": { body: Buffer.from("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHallo\n") },
  });
  const subInfo = {
    aaaaaaaaaaa: {
      subtitles: { en: [{ ext: "srt", name: "English", url: `${srv.base}/en.srt` }] },
      automatic_captions: {
        "en-orig": [{ ext: "srt", name: "English (Original)", url: `${srv.base}/en.srt` }],
      },
    },
    bbbbbbbbbbb: {
      automatic_captions: { "de-orig": [{ ext: "vtt", name: "German (Original)", url: `${srv.base}/de.vtt` }] },
    },
    ddddddddddd: {},
  };
  const { m, settings, dataDir, calls } = setupWithSettings(t, srv.base, subInfo);
  const finished = finishedAfter(m, 3);
  m.addPlaylist(LISTING, ["aaaaaaaaaaa", "bbbbbbbbbbb", "ddddddddddd"], "v720", { subtitleLangs: ["en", "de"] });
  const [alpha, bravo, delta] = await finished;

  assert.deepEqual(m.get(alpha.id).subtitles.map((s) => s.id), ["en"]);
  assert.deepEqual(m.get(bravo.id).subtitles.map((s) => s.id), ["auto:de"]);
  assert.equal(m.get(delta.id).subtitles, undefined);
  assert.equal(alpha.note, "");
  assert.equal(bravo.note, "");
  assert.equal(delta.status, "done");
  assert.equal(delta.note, "");
  assert.ok(srv.requested().includes("/en.srt"), "en.srt was fetched");
  assert.ok(srv.requested().includes("/de.vtt"), "de.vtt was fetched");
  const muxCalls = calls.filter((args) => args.includes("-c:s"));
  assert.equal(muxCalls.length, 2, "only alpha and bravo muxed subtitles");
  assert.deepEqual(settings.get().subtitleLangs, ["en", "de"]);
  assert.deepEqual(new Settings(dataDir).get().subtitleLangs, ["en", "de"]);
  assert.equal(new Settings(dataDir).get().lastQuality, "v720");
});

test("a scheduled playlist keeps its subtitleLangs across a restart and resolves them on release", async (t) => {
  const srv = await fileServer(t, {
    ...files(),
    "/en.srt": { body: Buffer.from("1\n00:00:00,000 --> 00:00:01,000\nHi\n") },
  });
  const root = fs.mkdtempSync(path.join(require("os").tmpdir(), "downy-pl-sch-sub-"));
  const dataDir = path.join(root, "data");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = new Settings(dataDir);
  settings.set({ downloadDir: path.join(root, "Downy"), connections: 2, maxActive: 3, organize: true });
  let gets = 0;
  const cache = {
    get: async (url) => {
      gets++;
      const id = new URL(url).searchParams.get("v");
      return { info: { ...info(srv.base, id), subtitles: { en: [{ ext: "srt", name: "English", url: `${srv.base}/en.srt` }] } }, file: "" };
    },
  };
  const before = new Manager({ dataDir, cache, settings });
  before.addPlaylist(LISTING, ["aaaaaaaaaaa"], "v720", { schedule: true, subtitleLangs: ["en"] });
  await before.shutdown();
  assert.equal(gets, 0);
  assert.deepEqual(savedRows(dataDir).map((r) => [r.status, r.onSchedule, r.subtitleLangs]), [["scheduled", true, ["en"]]]);

  const after = new Manager({ dataDir, cache, settings: new Settings(dataDir) });
  t.after(() => after.shutdown());
  const calls = fakeFfmpeg(t, after, "merged");
  const finished = finishedAfter(after, 1);
  after.releaseScheduled();
  const [alpha] = await finished;
  assert.equal(alpha.status, "done");
  assert.equal(alpha.note, "");
  assert.deepEqual(after.get(alpha.id).subtitles.map((s) => s.id), ["en"]);
  assert.ok(srv.requested().includes("/en.srt"));
  assert.equal(calls.filter((args) => args.includes("-c:s")).length, 1);
});

test("addPlaylist ignores settings.set failures after committing and skips no-op writes", async (t) => {
  const srv = await fileServer(t, files());
  const root = fs.mkdtempSync(path.join(require("os").tmpdir(), "downy-pl-setfail-"));
  const dataDir = path.join(root, "data");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let setCalls = 0;
  const values = { downloadDir: path.join(root, "Downy"), connections: 2, maxActive: 3, organize: true, lastQuality: "v720", subtitleLangs: ["en"] };
  const settings = {
    get: () => values,
    set: () => {
      setCalls++;
      throw new Error("read-only settings");
    },
  };
  const cache = { get: async (url) => ({ info: info(srv.base, new URL(url).searchParams.get("v")), file: "" }) };
  const m = new Manager({ dataDir, cache, settings });
  t.after(() => m.shutdown());

  // Same quality and languages: does not call settings.set at all.
  m.addPlaylist(LISTING, ["aaaaaaaaaaa"], "v720", { schedule: true, subtitleLangs: ["en"] });
  assert.equal(setCalls, 0);

  // Changed quality: settings.set throws, but addPlaylist still succeeds because the batch is already committed.
  const res = m.addPlaylist(LISTING, ["ddddddddddd"], "mp3", { schedule: true });
  assert.equal(setCalls, 1);
  assert.equal(res.downloads[0].status, "scheduled");
});

test("playlist without explicit subtitles reuses remembered languages, and audio leaves them alone", async (t) => {
  const srv = await fileServer(t, {
    ...files(),
    "/en.srt": { body: Buffer.from("1\n00:00:00,000 --> 00:00:01,000\nHi\n") },
  });
  const subInfo = {
    aaaaaaaaaaa: { subtitles: { en: [{ ext: "srt", name: "English", url: `${srv.base}/en.srt` }] } },
    ddddddddddd: { subtitles: { en: [{ ext: "srt", name: "English", url: `${srv.base}/en.srt` }] } },
  };
  const { m, settings, dataDir } = setupWithSettings(t, srv.base, subInfo, { subtitleLangs: ["en"] });

  const first = finishedAfter(m, 1);
  m.addPlaylist(LISTING, ["aaaaaaaaaaa"], "v720");
  const [alpha] = await first;
  assert.deepEqual(m.get(alpha.id).subtitles.map((s) => s.id), ["en"]);

  // Explicit empty array clears remembered languages and attaches no subtitles.
  const second = finishedAfter(m, 1);
  m.addPlaylist(LISTING, ["ddddddddddd"], "v720", { subtitleLangs: [] });
  const [delta] = await second;
  assert.equal(m.get(delta.id).subtitles, undefined);
  assert.deepEqual(settings.get().subtitleLangs, []);

  // Audio playlists never attach subtitles and do not overwrite remembered languages.
  settings.set({ subtitleLangs: ["en"] });
  const audioDone = finishedAfter(m, 1);
  m.addPlaylist(LISTING, ["aaaaaaaaaaa"], "mp3", { subtitleLangs: [] });
  const [mp3] = await audioDone;
  assert.equal(m.get(mp3.id).subtitles, undefined);
  assert.deepEqual(settings.get().subtitleLangs, ["en"]);
  assert.equal(new Settings(dataDir).get().lastQuality, "mp3");
});
