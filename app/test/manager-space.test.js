const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { once } = require("events");
const tools = require("../src/main/tools");
const { fileServer, randomBytes, waitFor } = require("./helpers");
const { manager } = require("./manager-helpers");

const MB = 1024 * 1024;

const noSpace = () => Object.assign(new Error("ENOSPC: no space left on device, ftruncate"), { code: "ENOSPC" });

test("a file that just fits downloads", async (t) => {
  const body = randomBytes(2 * MB);
  const { base } = await fileServer(t, { "/a.bin": { body } });
  const { m } = manager(t, { freeBytes: async () => body.length });
  const finished = once(m, "finished");
  await m.addFile({ url: `${base}/a.bin` });
  const [done] = await finished;
  assert.ok(fs.readFileSync(done.filepath).equals(body));
});

test("a file that doesn't fit fails before any bytes arrive, and Retry works once there is room", async (t) => {
  const body = randomBytes(2 * MB);
  const { base, log } = await fileServer(t, { "/a.bin": { body } });
  let free = 1.5 * MB;
  const { m, dataDir } = manager(t, { freeBytes: async () => free });
  const failed = once(m, "failed");
  const { id } = await m.addFile({ url: `${base}/a.bin`, cookies: "sid=1" });
  const [job] = await failed;
  assert.match(job.error, /^Not enough space on .+\. This file needs 2\.0 MB and 1\.5 MB is free\.$/);
  assert.equal(log.filter((r) => r.range !== "bytes=0-0").length, 0, "only the probe reached the server");
  assert.deepEqual(fs.readdirSync(path.join(dataDir, "parts")), []);

  const again = once(m, "failed");
  await m.runtime.get(id)?.done;
  m.resume(id);
  assert.match((await again)[0].error, /1\.5 MB is free/);

  free = 3 * MB;
  await m.runtime.get(id)?.done;
  const finished = once(m, "finished");
  m.resume(id);
  const [done] = await finished;
  assert.equal(done.error, "");
  assert.ok(fs.readFileSync(done.filepath).equals(body));
  assert.equal(log.at(-1).headers.cookie, "sid=1");
});

test("a file of unknown size and a drive that doesn't tell its free space skip the check", async (t) => {
  const { base } = await fileServer(t, { "/a.bin": { body: randomBytes(1000) } });
  let asked = 0;
  const { m } = manager(t, { freeBytes: async () => (asked++, 1) });
  const draft = await m.draftFile({ url: `${base}/a.bin` });
  draft.streams[0].size = 0;
  delete draft.streams[0].ranges;
  let finished = once(m, "finished");
  m.commit(draft);
  await finished;
  assert.equal(asked, 0);

  m.freeBytes = async () => null;
  finished = once(m, "finished");
  await m.addFile({ url: `${base}/a.bin` });
  await finished;
});

test("a resumed download only needs the room its part file does not hold yet", { skip: process.platform !== "win32" && "NTFS gives a part file its space at once" }, async (t) => {
  const body = randomBytes(6 * MB);
  const { base } = await fileServer(t, { "/a.bin": { body } }, { rate: { "127.0.0.1": MB } });
  let free = 6 * MB;
  const { m } = manager(t, { freeBytes: async () => free });
  const { id } = await m.addFile({ url: `${base}/a.bin` });
  await waitFor(() => m.runtime.get(id)?.bytes, "the first bytes arrived");
  const { done } = m.runtime.get(id);
  m.pause(id);
  await done;
  assert.equal(m.get(id).status, "paused");

  free = 0; // the part file took all of it
  const finished = once(m, "finished");
  m.resume(id);
  assert.ok(fs.readFileSync((await finished)[0].filepath).equals(body));
});

test("a drive that fills up on the way shows the same message, and Retry finishes the file", async (t) => {
  const body = randomBytes(2 * MB);
  const { base } = await fileServer(t, { "/a.bin": { body } });
  let free = 3 * MB;
  const { m } = manager(t, { freeBytes: async () => free });
  const open = fs.promises.open;
  const mock = t.mock.method(fs.promises, "open", async (...args) => {
    const fh = await open(...args);
    fh.truncate = async () => {
      free = MB; // another program took the space after the check
      throw noSpace();
    };
    return fh;
  });
  const failed = once(m, "failed");
  const { id } = await m.addFile({ url: `${base}/a.bin` });
  assert.match((await failed)[0].error, /This file needs 2\.0 MB and 1\.0 MB is free\.$/);

  // Space came back before Downy looked, so there are no numbers to show.
  await m.runtime.get(id)?.done;
  mock.mock.mockImplementation(async (...args) => Object.assign(await open(...args), { truncate: async () => { throw noSpace(); } }));
  free = 9 * MB;
  const again = once(m, "failed");
  m.resume(id);
  assert.match((await again)[0].error, /^Not enough space on .+\. Free some space, then try again\.$/);

  await m.runtime.get(id)?.done;
  mock.mock.restore();
  const finished = once(m, "finished");
  m.resume(id);
  assert.ok(fs.readFileSync((await finished)[0].filepath).equals(body));
});

test("a video needs room for the joined file next to its parts, and a full drive is not tried again as MKV", async (t) => {
  const { base } = await fileServer(t, { "/v": { body: randomBytes(2 * MB) }, "/a": { body: randomBytes(MB) } });
  t.mock.method(tools, "find", () => "ffmpeg");
  let free = 5 * MB; // the parts take 3 MB and the joined file about as much
  const { m } = manager(t, { freeBytes: async () => free });
  const out = [];
  m.ffmpeg = async (args) => {
    out.push(path.extname(args.at(-1)));
    free = 0;
    throw noSpace();
  };
  const st = (role, p, size) => ({ role, ext: "mp4", url: base + p, headers: {}, size, path: "", segments: null });
  const job = { id: "vid", kind: "video", mode: "segmented", title: "Clip", url: base, folder: "720p", height: 720, status: "queued", created: 1, downloaded: 0, expected: 3 * MB, streams: [st("video", "/v", 2 * MB), st("audio", "/a", MB)] };
  const failed = once(m, "failed");
  m.commit(job);
  assert.match((await failed)[0].error, /needs 5\.9 MB and 5\.0 MB is free/);
  assert.deepEqual(out, []);

  free = 6 * MB;
  await m.runtime.get("vid")?.done;
  const again = once(m, "failed");
  m.resume("vid");
  assert.match((await again)[0].error, /needs 2\.9 MB and 0 B is free/);
  assert.deepEqual(out, [".mp4"]);
});

test("a drive that is full before a playlist video's formats are read shows the message too", async (t) => {
  t.mock.method(tools, "find", () => "ffmpeg");
  const { m } = manager(t, { cache: { get: async () => { throw noSpace(); } } });
  const failed = once(m, "failed");
  m.commit(m.draftEntry({ id: "v", url: "https://www.youtube.com/watch?v=v", title: "One" }, "v720", ""));
  assert.match((await failed)[0].error, /^Not enough space on .+\. Free some space, then try again\.$/);
});
