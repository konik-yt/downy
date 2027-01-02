const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { EventEmitter } = require("events");
const { pathToFileURL } = require("url");

const PAGE = pathToFileURL(path.join(__dirname, "..", "src", "renderer", "prompt.html")).href;
const ipc = {};

class FakeWindow extends EventEmitter {
  constructor() {
    super();
    const mainFrame = { url: PAGE };
    this.webContents = { mainFrame, send() {}, setWindowOpenHandler() {} };
  }
  removeMenu() {}
  loadFile() {}
  close() {
    this.emit("closed");
  }
}

// In plain Node, requiring the Electron package can download the runtime.
const electron = require.resolve("electron");
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: {
    BrowserWindow: FakeWindow,
    screen: { getCursorScreenPoint: () => ({}), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920 } }) },
    ipcMain: { handle: (name, fn) => (ipc[name] = fn), on() {} },
    dialog: {},
  },
};
const { Prompts } = require("../src/main/prompt");

// A confirm window whose video drafts wait until finishVideo() is called.
function setup(t, items) {
  t.mock.timers.enable({ apis: ["setTimeout"] }); // a closed window forgets its downloads after ten minutes
  let finishVideo;
  const reading = new Promise((r) => (finishVideo = r));
  const committed = [];
  const drafted = [];
  const add = (job) => {
    committed.push(job.url);
    return { id: `d-${job.url}` };
  };
  const manager = {
    draftVideo: (url) => {
      drafted.push(url);
      return reading.then(() => {
        if (url === "broken") throw new Error("This video is private");
        return { url, kind: "video" };
      });
    },
    add: (url) => reading.then(() => add({ url })),
    commit: add,
    commitBatch: (jobs) => ({ downloads: jobs.map(add) }),
    rememberSubtitles() {},
  };
  const settings = Object.assign(new EventEmitter(), { get: () => ({ maxActive: 3, theme: "original", downloadDir: "C:\\d" }) });
  const prompts = new Prompts({ manager, settings, cache: {}, icon: null, reveal() {}, onStart() {} });
  const box = { entries: [], collecting: items.length > 1, site: "", busy: false };
  for (const { url, kind } of items) {
    const item = { id: url, url, kind, state: "open", draft: kind === "file" ? { url } : null, view: { optionId: "v720", targets: { file: { dir: "" } } } };
    prompts.items.set(item.id, item);
    box.entries.push(item);
  }
  prompts.window(box);
  const sender = box.win.webContents;
  const call = (name, ...args) => ipc[name]({ sender, senderFrame: sender.mainFrame }, ...args);
  return { prompts, committed, drafted, finishVideo, call };
}

for (const items of [[{ url: "v", kind: "video" }], [{ url: "v", kind: "video" }, { url: "f", kind: "file" }]]) {
  test(`closing a confirm window of ${items.length} while a video is read starts nothing`, async (t) => {
    const { prompts, committed, finishVideo, call } = setup(t, items);
    const answer = call("prompt:submit", {});
    await call("prompt:cancel");
    finishVideo();
    assert.equal((await answer).ok, false);
    assert.deepEqual(committed, []);
    for (const { url } of items) assert.equal(prompts.status(url).state, "cancelled");
  });
}

test("a row left out while a video is read is not downloaded, and the others are", async (t) => {
  const { prompts, committed, finishVideo, call } = setup(t, [{ url: "v", kind: "video" }, { url: "f", kind: "file" }, { url: "g", kind: "file" }]);
  const answer = call("prompt:submit", {});
  await call("prompt:remove", "f");
  finishVideo();
  assert.equal((await answer).ok, true);
  assert.deepEqual(committed, ["v", "g"]);
  assert.deepEqual(prompts.status("f"), { state: "cancelled", downloadId: null });
  assert.deepEqual(prompts.status("g"), { state: "started", downloadId: "d-g" });
});

test("a video left out while another is read is not read, and one that fails after it was left out stops nothing", async (t) => {
  const { committed, drafted, finishVideo, call } = setup(t, ["broken", "v", "late"].map((url) => ({ url, kind: "video" })));
  const answer = call("prompt:submit", {});
  await call("prompt:remove", "broken");
  await call("prompt:remove", "late");
  finishVideo();
  assert.equal((await answer).ok, true);
  assert.deepEqual(drafted, ["broken", "v"]);
  assert.deepEqual(committed, ["v"]);
});

test("Download starts the video", async (t) => {
  const { prompts, committed, finishVideo, call } = setup(t, [{ url: "v", kind: "video" }]);
  finishVideo();
  assert.equal((await call("prompt:submit", {})).ok, true);
  assert.deepEqual(committed, ["v"]);
  assert.deepEqual(prompts.status("v"), { state: "started", downloadId: "d-v" });
});

test("view summarizes shared, differing and mixed file folders", (t) => {
  const { prompts } = setup(t, []);
  const boxWith = (entries) => ({ collecting: entries.length > 1, entries });
  const file = (dir) => ({ id: dir, kind: "file", view: { targets: { file: { dir } } } });
  const video = { id: "v", kind: "video", view: { targets: { file: { dir: "" } } } };

  const same = prompts.view(boxWith([file("C:\\Docs"), file(process.platform === "win32" ? "c:\\docs" : "C:\\Docs")]));
  assert.equal(same.dir, "C:\\Docs");
  assert.equal(same.sortedDirs, false);

  const split = prompts.view(boxWith([file("C:\\Docs"), file("C:\\Pics")]));
  assert.equal(split.dir, "");
  assert.equal(split.sortedDirs, true);

  const mixed = prompts.view(boxWith([file("C:\\Docs"), video]));
  assert.equal(mixed.dir, "C:\\Docs");
  assert.equal(mixed.sortedDirs, false);
});
