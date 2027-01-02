const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  isYoutubeUrl, isHttpUrl, singleVideoId, isSingleVideo, playlistUrl, parseListing, pickOption, QUALITIES, publicQualities,
  humanSize, buildOptions, publicOptions, cookieFile, storyboard, InfoCache, TTL,
} = require("../src/main/formats");
const { tempDir } = require("./helpers");

test("isYoutubeUrl accepts YouTube hosts and nothing that only looks like one", () => {
  for (const url of [
    "https://www.youtube.com/watch?v=abc",
    "https://m.youtube.com/watch?v=abc",
    "https://youtu.be/abc",
    "http://youtube.com/shorts/abc",
    "https://www.youtube-nocookie.com/embed/abc",
  ]) assert.equal(isYoutubeUrl(url), true, url);

  for (const url of [
    "https://youtube.com.evil.example/watch?v=abc",
    "https://notyoutube.com/watch?v=abc",
    "ftp://youtube.com/x",
    "javascript:alert(1)//youtube.com",
    "not a url",
    null,
    42,
  ]) assert.equal(isYoutubeUrl(url), false, String(url));
});

test("isHttpUrl only accepts http and https", () => {
  assert.equal(isHttpUrl("https://vimeo.com/1"), true);
  assert.equal(isHttpUrl("http://127.0.0.1/x"), true);
  for (const url of ["file:///C:/Windows/win.ini", "javascript:alert(1)", "data:text/html,x", "-o evil", "", undefined]) {
    assert.equal(isHttpUrl(url), false, String(url));
  }
});

test("humanSize picks the unit and precision", () => {
  assert.equal(humanSize(0), "");
  assert.equal(humanSize(undefined), "");
  assert.equal(humanSize(500), "500 B");
  assert.equal(humanSize(2048), "2 KB");
  assert.equal(humanSize(5.5 * 1024 * 1024), "5.5 MB");
  assert.equal(humanSize(3 * 1024 ** 3), "3.0 GB");
  assert.equal(humanSize(5 * 1024 ** 4), "5120.0 GB");
});

// A trimmed-down yt-dlp -J result for a YouTube video.
function youtubeInfo() {
  const v = (id, height, vcodec, ext, extra = {}) => ({
    format_id: id, height, vcodec, acodec: "none", ext, protocol: "https", url: `https://v/${id}`, filesize: 1000 * height, fps: 30, tbr: height, ...extra,
  });
  return {
    title: "Clip",
    formats: [
      { format_id: "sb0", ext: "mhtml", height: 90, vcodec: "none", acodec: "none", protocol: "mhtml" },
      { format_id: "140-drc", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", abr: 129, protocol: "https", url: "https://a/drc", filesize: 900 },
      { format_id: "140", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", abr: 129, protocol: "https", url: "https://a/140", filesize: 1000, format_note: "medium, original (default)" },
      { format_id: "251", ext: "webm", vcodec: "none", acodec: "opus", abr: 140, protocol: "https", url: "https://a/251", filesize: 1100 },
      v("137", 1080, "avc1.640028", "mp4"),
      v("248", 1080, "vp9", "webm", { tbr: 5000 }),
      v("299", 1080, "avc1.64002a", "mp4", { fps: 60 }),
      v("136", 720, "avc1.4d401f", "mp4"),
      v("hls-720", 720, "avc1.4d401f", "mp4", { protocol: "m3u8_native", tbr: 9999 }),
      v("313", 2160, "vp9", "webm"),
      { format_id: "18", ext: "mp4", height: 360, vcodec: "avc1.42001E", acodec: "mp4a.40.2", protocol: "https", url: "https://c/18", filesize: 5000 },
    ],
  };
}

test("buildOptions offers one option per height, best first, then audio", () => {
  const options = buildOptions(youtubeInfo());
  assert.deepEqual(options.map((o) => o.id), ["v2160", "v1080", "v720", "v360", "m4a", "mp3"]);
  assert.equal(options[0].label, "MP4 file, quality 2160p 4K");
  assert.equal(options[2].label, "MP4 file, quality 720p HD");
  assert.equal(options[0].folder, "2160p");
});

test("buildOptions prefers HTTP H.264 MP4 video at the highest frame rate", () => {
  const v1080 = buildOptions(youtubeInfo()).find((o) => o.id === "v1080");
  assert.deepEqual(v1080.streams.map((s) => [s.role, s.formatId]), [["video", "299"], ["audio", "140"]]);
  assert.equal(v1080.label, "MP4 file, quality 1080p 60fps HD");
  assert.equal(v1080.size, 1080 * 1000 + 1000);

  // An HLS stream at the same height loses to a plain HTTP one, whatever its bitrate.
  const v720 = buildOptions(youtubeInfo()).find((o) => o.id === "v720");
  assert.equal(v720.streams[0].formatId, "136");
});

test("buildOptions takes the original m4a track over the DRC one", () => {
  const audio = buildOptions(youtubeInfo()).find((o) => o.id === "m4a");
  assert.equal(audio.streams[0].formatId, "140");
  assert.equal(audio.streams[0].url, "https://a/140");
});

test("buildOptions falls back to the combined stream when there is no separate audio", () => {
  const info = { formats: [{ format_id: "18", ext: "mp4", height: 360, vcodec: "avc1", acodec: "mp4a", protocol: "https", url: "https://c/18", filesize: 5000 }] };
  const options = buildOptions(info);
  assert.deepEqual(options.map((o) => o.id), ["v360"]);
  assert.deepEqual(options[0].streams.map((s) => s.role), ["combined"]);
});

test("buildOptions offers every height of a video that has no sound at all", () => {
  const v = (id, height) => ({ format_id: id, ext: "mp4", height, vcodec: "avc1", acodec: "none", protocol: "https", url: `https://v/${id}` });
  const silent = buildOptions({ formats: [v("a", 1080), v("b", 720)] });
  assert.deepEqual(silent.map((o) => [o.id, o.streams.map((s) => s.formatId)]), [["v1080", ["a"]], ["v720", ["b"]]]);

  // When some format has sound, a taller one without it is not offered in silence.
  const mixed = buildOptions({ formats: [v("a", 1080), { ...v("c", 360), acodec: "mp4a" }] });
  assert.deepEqual(mixed.map((o) => o.id), ["v360"]);
});

test("buildOptions offers no video for an audio page whose only pictures are storyboards", () => {
  const audio = { format_id: "140", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", protocol: "https", url: "https://a/140" };
  const board = { format_id: "sb0", ext: "mhtml", protocol: "mhtml" };
  assert.deepEqual(buildOptions({ formats: [board, audio] }).map((o) => o.id), ["m4a", "mp3"]);
});

test("buildOptions lets yt-dlp choose when formats have no height", () => {
  const info = { formats: [{ format_id: "hls", ext: "mp4", vcodec: "avc1", acodec: "mp4a", protocol: "m3u8_native" }] };
  const [best] = buildOptions(info);
  assert.equal(best.id, "best");
  assert.equal(best.selector, "bv*+ba/b");
  assert.deepEqual(best.streams, []);
});

test("buildOptions returns nothing for a page without formats", () => {
  assert.deepEqual(buildOptions({}), []);
});

test("publicOptions leaves out stream links and headers", () => {
  const options = publicOptions(buildOptions(youtubeInfo()));
  assert.equal(options.length, buildOptions(youtubeInfo()).length);
  assert.doesNotMatch(JSON.stringify(options), /https:\/\/|"streams"|"headers"/);
});

test("cookieFile writes the Netscape format yt-dlp reads", () => {
  const text = cookieFile([
    { name: "sid", value: "abc", domain: ".vimeo.com", path: "/", secure: true, expirationDate: 1900000000.4 },
    { name: "host", value: "1", domain: "www.vimeo.com", hostOnly: true },
  ]);
  assert.equal(text, [
    "# Netscape HTTP Cookie File",
    ".vimeo.com\tTRUE\t/\tTRUE\t1900000000\tsid\tabc",
    "www.vimeo.com\tFALSE\t/\tFALSE\t0\thost\t1",
    "",
  ].join("\n"));
});

test("cookieFile keeps a cookie on one line and skips broken entries", () => {
  const text = cookieFile([
    null,
    { name: "", value: "x", domain: "a.com" },
    { name: "x", value: "y" },
    { name: "evil", value: "a\nb.com\tTRUE\t/\tFALSE\t0\tinjected\tz", domain: "a.com\r" },
  ]);
  const lines = text.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[1].split("\t").length, 7);
  assert.doesNotMatch(text, /\r/);
});

test("storyboard picks the biggest frames up to 320 px and counts the frames the video has", () => {
  const sb = (id, width, height, rows, columns, sheets) => ({
    format_id: id, format_note: "storyboard", ext: "mhtml", protocol: "mhtml", width, height, rows, columns, fps: 0.2,
    fragments: Array.from({ length: sheets }, (_, i) => ({ url: `https://i.ytimg.com/sb/x/${id}/M${i}.jpg`, duration: 45 })),
  });
  const info = { duration: 635, formats: [sb("sb3", 48, 27, 10, 10, 1), sb("sb1", 160, 90, 5, 5, 6), sb("sb0", 320, 180, 3, 3, 15), sb("big", 640, 360, 2, 2, 40)] };
  const board = storyboard(info);
  assert.deepEqual({ ...board, sheets: board.sheets.length }, { width: 320, height: 180, rows: 3, cols: 3, fps: 0.2, count: 127, sheets: 15 });
  assert.equal(board.sheets[0], "https://i.ytimg.com/sb/x/sb0/M0.jpg");
  assert.equal(storyboard({ duration: 10, formats: [{ format_id: "18", vcodec: "avc1" }] }), null);
  assert.equal(storyboard({ duration: 10, formats: [{ ...sb("sb0", 320, 180, 3, 3, 1), fragments: [{ url: "http://plain/x.jpg" }] }] }), null, "https only");
});

test("InfoCache keeps sourceAddress entries separate from the plain URL entry", async (t) => {
  const cache = new InfoCache(tempDir(t));
  const seen = [];
  cache.extract = async (url, _cookies, sourceAddress) => {
    seen.push({ url, sourceAddress });
    return { id: sourceAddress || "default", formats: [] };
  };

  const url = "https://www.youtube.com/watch?v=abc";
  const plain = await cache.get(url);
  const viaRoute = await cache.get(url, { fresh: true, sourceAddress: "10.0.0.2" });
  const plainAgain = await cache.get(url);

  assert.equal(plain.info.id, "default");
  assert.equal(viaRoute.info.id, "10.0.0.2");
  assert.notEqual(plain.file, viaRoute.file);
  assert.equal(plainAgain.info.id, "default");
  assert.equal(plainAgain.file, plain.file);
  assert.deepEqual(seen, [
    { url, sourceAddress: undefined },
    { url, sourceAddress: "10.0.0.2" },
  ]);
});

test("a page sent with an empty cookie list drops the cookies kept for it", async (t) => {
  const cache = new InfoCache(tempDir(t));
  const sent = [];
  cache.extract = async (_url, cookies) => {
    sent.push(cookies);
    return { id: "x" };
  };
  const url = "https://a.example/v";
  await cache.get(url, { cookies: [{ name: "sid", value: "secret", domain: "a.example" }] });
  await cache.get(url, { fresh: true, cookies: [] }); // an incognito tab, or the user signed out
  await cache.get(url, { fresh: true });
  assert.deepEqual(sent.slice(1), [undefined, undefined]);
});

test("page cookies are forgotten after an hour, or a day after a download last used them", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cache = new InfoCache(tempDir(t));
  let sent;
  cache.extract = async (_url, cookies) => {
    sent = cookies;
    return { formats: [] };
  };
  const cookies = [{ name: "sid", value: "secret", domain: "a.example" }];
  const read = (url) => cache.get(url, { fresh: true }).then(() => sent);

  await cache.get("https://a.example/hovered", { cookies });
  assert.equal(sent, cookies);
  t.mock.timers.tick(TTL);
  assert.equal(cache.cookies.size, 0, "nothing is left in memory");
  assert.equal(await read("https://a.example/hovered"), undefined);

  const url = "https://a.example/downloaded";
  await cache.get(url, { cookies });
  await cache.get(url); // starting the download reads the formats again, without cookies
  await cache.get(url, { cookies }); // and the user hovers over the video once more
  t.mock.timers.tick(TTL * 5);
  assert.equal(await read(url), cookies, "a long download can still refresh its links");
  t.mock.timers.tick(TTL * 24);
  assert.equal(cache.cookies.size, 0);
});

test("prune deletes cookie files a crash left behind, but not one a running yt-dlp may still read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir(t);
  const cache = new InfoCache(dir);
  const old = path.join(dir, "cookies-1-2-abc.txt");
  const recent = path.join(dir, "cookies-1-3-def.txt");
  const other = path.join(dir, "notes.txt");
  for (const f of [old, recent, other]) fs.writeFileSync(f, "x");
  const hourAgo = new Date(Date.now() - TTL);
  for (const f of [old, other]) fs.utimesSync(f, hourAgo, hourAgo);

  cache.prune(new Set());
  assert.equal(fs.existsSync(old), false);
  t.mock.timers.tick(2 * 60 * 1000); // yt-dlp's time limit
  assert.equal(fs.existsSync(recent), true);
  t.mock.timers.tick(2 * 60 * 1000);
  for (let i = 0; i < 1000 && fs.existsSync(recent); i++) await new Promise(setImmediate);
  assert.equal(fs.existsSync(recent), false, "gone without another start");
  assert.equal(fs.existsSync(other), true);
});

test("reading a video again leaves the info file a running yt-dlp may be reading alone", async (t) => {
  const cache = new InfoCache(tempDir(t));
  let title = "first";
  cache.extract = async () => ({ title });
  const url = "https://a.example/v";
  const { file } = await cache.get(url);
  title = "second";
  const again = await cache.get(url, { fresh: true });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).title, "first");
  assert.equal(JSON.parse(fs.readFileSync(again.file, "utf8")).title, "second");
});

// ------------------------------------------------------------------ playlists

const PL = "PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI";
const LIST_URL = `https://www.youtube.com/playlist?list=${PL}`;

test("playlistUrl names the playlist or the channel tab a link points at", () => {
  const channel = "https://www.youtube.com/@3blue1brown";
  const cases = [
    [LIST_URL, LIST_URL],
    [`https://m.youtube.com/playlist?list=${PL}&si=abc`, LIST_URL],
    [`https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=${PL}&index=3`, LIST_URL],
    [`https://youtu.be/dQw4w9WgXcQ?list=${PL}`, LIST_URL],
    [`https://www.youtube.com/shorts/dQw4w9WgXcQ?list=${PL}`, LIST_URL],
    ["https://www.youtube.com/@3blue1brown", `${channel}/videos`],
    ["https://www.youtube.com/@3blue1brown/", `${channel}/videos`],
    ["http://youtube.com/@3blue1brown/videos", `${channel}/videos`],
    ["https://www.youtube.com/@3blue1brown/shorts", `${channel}/shorts`],
    ["https://www.youtube.com/@3blue1brown/streams?view=2", `${channel}/streams`],
    ["https://www.youtube.com/channel/UCYO_jab_esuFRV4b17AJtAw", "https://www.youtube.com/channel/UCYO_jab_esuFRV4b17AJtAw/videos"],
    ["https://www.youtube.com/channel/UCYO_jab_esuFRV4b17AJtAw/shorts", "https://www.youtube.com/channel/UCYO_jab_esuFRV4b17AJtAw/shorts"],
    ["https://www.youtube.com/c/3blue1brown/videos", "https://www.youtube.com/c/3blue1brown/videos"],
    ["https://www.youtube.com/user/3blue1brown", "https://www.youtube.com/user/3blue1brown/videos"],
    ["https://www.youtube.com/@%E3%83%86%E3%82%B9%E3%83%88", "https://www.youtube.com/@%E3%83%86%E3%82%B9%E3%83%88/videos"],
    // Not a playlist, or not a tab that lists videos.
    ["https://www.youtube.com/@3blue1brown/about", null],
    ["https://www.youtube.com/@3blue1brown/playlists", null],
    ["https://www.youtube.com/@3blue1brown/community", null],
    ["https://www.youtube.com/@3blue1brown/videos/extra", null],
    ["https://www.youtube.com/channel/UCYO_jab_esuFRV4b17AJtAw/about", null],
    ["https://www.youtube.com/channel", null],
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", null],
    ["https://youtu.be/dQw4w9WgXcQ", null],
    ["https://www.youtube.com/playlist", null],
    [`https://www.youtube.com/playlist?list=${PL}%26x`, null],
    ["https://www.youtube.com/playlist?list=a/b", null],
    ["https://www.youtube.com/", null],
    ["https://youtu.be/@3blue1brown", null],
    // Other sites and junk.
    [`https://vimeo.com/playlist?list=${PL}`, null],
    [`https://youtube.com.evil.example/playlist?list=${PL}`, null],
    ["https://example.com/@3blue1brown", null],
    ["not a url", null],
    ["", null],
    [undefined, null],
  ];
  for (const [url, want] of cases) assert.equal(playlistUrl(url), want, String(url));
});

test("singleVideoId reads the id from every kind of video link", () => {
  const id = "dQw4w9WgXcQ";
  for (const url of [
    `https://youtu.be/${id}`, `https://youtu.be/watch?v=${id}`, `https://youtu.be/shorts/${id}`,
    `https://www.youtube.com/embed/${id}?start=5`, `https://www.youtube-nocookie.com/embed/${id}`,
  ]) assert.equal(singleVideoId(url), id, url);
  for (const url of [
    `https://youtu.be/playlist?list=${PL}`, `https://www.youtube.com/embed/videoseries?list=${PL}`,
    "https://www.youtube.com/embed/live_stream?channel=UCYO_jab_esuFRV4b17AJtAw", "https://youtu.be/watch",
  ]) assert.equal(singleVideoId(url), "", url);
});

test("isSingleVideo is true for one video and false for everything else", () => {
  for (const url of [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    `https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=${PL}`,
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ",
    `https://youtu.be/dQw4w9WgXcQ?list=${PL}`,
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://www.youtube.com/live/dQw4w9WgXcQ",
  ]) assert.equal(isSingleVideo(url), true, url);
  for (const url of [
    LIST_URL,
    `https://www.youtube.com/watch?list=${PL}`,
    "https://www.youtube.com/watch",
    "https://www.youtube.com/@3blue1brown",
    "https://www.youtube.com/@3blue1brown/live",
    "https://www.youtube.com/channel/UCYO_jab_esuFRV4b17AJtAw/videos",
    "https://youtu.be/",
    "https://vimeo.com/watch?v=12345",
    "not a url",
    undefined,
  ]) assert.equal(isSingleVideo(url), false, String(url));
});

// What `yt-dlp --flat-playlist -J` prints for a playlist, cut down to the keys Downy reads.
function flatVideo(id, title, duration, extra = {}) {
  return {
    title, thumbnails: [{ url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg?sqp=x`, height: 94, width: 168 }], duration, view_count: 1,
    channel_url: null, ie_key: "Youtube", id, _type: "url", url: `https://www.youtube.com/watch?v=${id}`, ...extra,
  };
}

function flatPlaylist() {
  return {
    id: PL, title: "Popular Music Videos", channel: "Music", uploader: "Music", webpage_url: LIST_URL, _type: "playlist",
    entries: [
      flatVideo("fOT0BUpITw8", "BELLAKEO", 235),
      flatVideo("priv00000001", "[Private video]", null),
      flatVideo("del000000001", "[Deleted video]", null),
      flatVideo("fOT0BUpITw8", "BELLAKEO again", 235),
      { title: "Channel - Live", id: "UCYO_jab_esuFRV4b17AJtAw", _type: "playlist", thumbnails: [] },
      { title: "Channel - Shorts", id: "UCYO_jab_esuFRV4b17AJtAw", _type: "url", ie_key: "YoutubeTab", url: "https://www.youtube.com/@x/shorts" },
      flatVideo("aaaaaaaaaaa", "", 0),
      flatVideo("short", "Id too short", 10),
      flatVideo("live00000001", "Premiere", null, { live_status: "is_upcoming" }),
      { id: "nokey0000001", title: "Watch link without a key", url: "https://www.youtube.com/watch?v=nokey0000001", duration: 61.4 },
      { id: "other0000001", title: "Not a YouTube link", url: "https://vimeo.com/1" },
      { id: "bad id/00001", title: "Slash in the id", ie_key: "Youtube" },
      null,
    ],
  };
}

test("parseListing keeps the videos Downy can download, once each, in order", () => {
  const listing = parseListing(flatPlaylist());
  assert.deepEqual(listing.entries.map((e) => e.id), ["fOT0BUpITw8", "aaaaaaaaaaa", "live00000001", "nokey0000001"]);
  assert.deepEqual(listing.entries[0], {
    id: "fOT0BUpITw8", url: "https://www.youtube.com/watch?v=fOT0BUpITw8", title: "BELLAKEO", duration: 235,
    thumbnail: "https://i.ytimg.com/vi/fOT0BUpITw8/mqdefault.jpg",
  });
  assert.equal(listing.entries[1].title, "aaaaaaaaaaa", "an empty title falls back to the id");
  assert.equal(listing.entries[2].duration, 0, "a premiere has no length yet");
  assert.equal(listing.entries[3].duration, 61);
  assert.deepEqual({ id: listing.id, title: listing.title, url: listing.url, channel: listing.channel }, {
    id: PL, title: "Popular Music Videos", url: LIST_URL, channel: "Music",
  });
});

test("parseListing survives output with nothing in it", () => {
  assert.deepEqual(parseListing({ id: "PLabc", entries: [] }), { id: "PLabc", title: "PLabc", url: "", channel: "", entries: [] });
  assert.deepEqual(parseListing({ title: "A channel", uploader: "Someone" }).entries, []);
  assert.equal(parseListing({ title: "A channel", uploader: "Someone" }).channel, "Someone");
  for (const junk of [null, undefined, "x", 42, { entries: "no" }]) assert.deepEqual(parseListing(junk).entries, []);
});

test("pickOption gives the video height asked for, the next one down, or the lowest", () => {
  const options = buildOptions(youtubeInfo()); // 2160, 1080, 720, 360 and the audio options
  const id = (q) => pickOption(options, q)?.id;
  assert.equal(id("v1080"), "v1080");
  assert.equal(id("v720"), "v720");
  assert.equal(id("v2160"), "v2160");
  assert.equal(id("v1440"), "v1080", "nothing at 1440, so the next height down");
  assert.equal(id("v480"), "v360");
  assert.equal(id("v144"), "v360", "every option is taller, so the lowest");
  assert.equal(id("m4a"), "m4a");
  assert.equal(id("mp3"), "mp3");
  assert.equal(id("v999"), undefined, "a quality Downy does not offer");
  assert.equal(id("best"), undefined);
});

test("pickOption works for pages without heights, without audio and without formats", () => {
  const unsized = buildOptions({ formats: [{ format_id: "hls", ext: "mp4", vcodec: "avc1", acodec: "mp4a", protocol: "m3u8_native" }] });
  assert.equal(pickOption(unsized, "v720").id, "best");
  assert.equal(pickOption(unsized, "m4a"), null);

  const silent = buildOptions({ formats: [{ format_id: "18", ext: "mp4", height: 360, vcodec: "avc1", acodec: "mp4a", protocol: "https", url: "https://c/18" }] });
  assert.equal(pickOption(silent, "v1080").id, "v360");
  assert.equal(pickOption(silent, "mp3"), null);

  const audioOnly = buildOptions({ formats: [{ format_id: "140", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", protocol: "https", url: "https://a/140" }] });
  assert.equal(pickOption(audioOnly, "v720"), null);
  assert.equal(pickOption(audioOnly, "m4a").id, "m4a");
  assert.equal(pickOption([], "v720"), null);
});

test("every quality in the table reads the way the single picker words it", () => {
  const options = new Map(buildOptions(youtubeInfo()).map((o) => [o.id, o]));
  assert.deepEqual(QUALITIES.map((q) => q.id), ["v2160", "v1440", "v1080", "v720", "v480", "v360", "v240", "v144", "m4a", "mp3"]);
  for (const q of QUALITIES) {
    const o = options.get(q.id);
    if (!o) continue;
    assert.equal(q.kind, o.kind, q.id);
    assert.equal(q.folder, o.folder, q.id);
    // 1080p in this fixture is a 60 fps format, which the single picker words differently.
    if (q.id !== "v1080") assert.equal(q.label, o.label, q.id);
  }
  assert.equal(QUALITIES.find((q) => q.id === "v1080").label, "MP4 file, quality 1080p HD");
  assert.deepEqual(publicQualities().find((q) => q.id === "mp3"), { id: "mp3", kind: "mp3", label: "MP3 audio only", folder: "MP3" });
  assert.equal(options.get("m4a").label, "M4A audio only");
});

test("listing reads a playlist once for the same link, also when asked together", async (t) => {
  const cache = new InfoCache(tempDir(t));
  const runs = [];
  cache.extract = async (url, _cookies, _address, flat) => {
    runs.push({ url, flat });
    return flatPlaylist();
  };
  const [a, b] = await Promise.all([cache.listing(LIST_URL), cache.listing(LIST_URL)]);
  assert.equal(a, b);
  assert.equal(a.entries.length, 4);
  assert.equal(await cache.listing(LIST_URL), a);
  assert.deepEqual(runs, [{ url: LIST_URL, flat: true }]);

  await cache.listing("https://www.youtube.com/@3blue1brown/videos");
  assert.equal(runs.length, 2);
  const again = await cache.listing(LIST_URL, { fresh: true });
  assert.equal(runs.length, 3);
  assert.notEqual(again, a);
  assert.equal(await cache.listing(LIST_URL), again);

  await assert.rejects(cache.listing("file:///C:/Windows/win.ini"), /http and https/);
});

test("a failed listing is not remembered", async (t) => {
  const cache = new InfoCache(tempDir(t));
  let fail = true;
  cache.extract = async () => {
    if (fail) throw new Error("Private playlist");
    return flatPlaylist();
  };
  await assert.rejects(cache.listing(LIST_URL), /Private playlist/);
  fail = false;
  assert.equal((await cache.listing(LIST_URL)).entries.length, 4);
});
