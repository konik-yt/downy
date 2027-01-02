// Shared pieces for the manager tests: a Manager on a temp folder, saved rows, stand-ins and waits.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { Manager, cleanName } = require("../src/main/manager");
const tools = require("../src/main/tools");
const { randomBytes, sleep } = require("./helpers");

// Every Manager made on a folder shuts down, which stops its downloads, before the folder is deleted.
const managersIn = new Map();

// With `root` the Manager opens the data of an earlier one, like Downy does when it starts again.
function manager(t, extra = {}) {
  let root = extra.root;
  if (!root) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "downy-manager-"));
    managersIn.set(root, []);
    t.after(async () => {
      for (const m of managersIn.get(root)) await m.shutdown();
      managersIn.delete(root);
      fs.rmSync(root, { recursive: true, force: true });
    });
  }
  const dataDir = path.join(root, "data");
  const values = { downloadDir: path.join(root, "Downy"), connections: 4, maxActive: 3, organize: true, ...extra.settings };
  if (extra.saved) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "downloads.json"), JSON.stringify(extra.saved));
  }
  const m = new Manager({
    dataDir,
    cache: extra.cache || {},
    settings: { get: () => values },
    freeBytes: extra.freeBytes || (async () => null),
    ...(extra.checkOnline ? { checkOnline: extra.checkOnline } : {}),
    ...(extra.netPollMs != null ? { netPollMs: extra.netPollMs } : {}),
  });
  managersIn.get(root).push(m);
  return { m, root, dataDir, values, downloads: path.join(values.downloadDir, "Downloads") };
}

// A Manager for one run of a property test, over downloads.json holding `saved` (a string is written as is).
async function withManager(saved, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "downy-props-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir);
  if (saved !== undefined) fs.writeFileSync(path.join(dataDir, "downloads.json"), typeof saved === "string" ? saved : JSON.stringify(saved));
  const values = { downloadDir: path.join(root, "Downy"), connections: 4, maxActive: 3, organize: true };
  const m = new Manager({ dataDir, cache: {}, settings: { get: () => values } });
  try {
    return await fn(m, dataDir);
  } finally {
    await m.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Replaces ffmpeg with a stand-in that writes `text` to the output file. Returns the list of its calls.
function fakeFfmpeg(t, m, text) {
  const calls = [];
  m.ffmpeg = async (args) => {
    calls.push(args);
    fs.writeFileSync(args.at(-1), text);
  };
  t.mock.method(tools, "find", () => "ffmpeg");
  return calls;
}

// Stands in for what the manager gives zip.extract. `marked` lists the files it marked.
function place() {
  const marked = [];
  return {
    marked,
    clean: cleanName,
    unique: (p) => {
      let q = p;
      for (let k = 2; fs.existsSync(q); k++) q = p.replace(/(\.[^.\\/]*)?$/, ` (${k})$1`);
      return q;
    },
    mark: (f) => marked.push(f),
  };
}

const savedRows = (dataDir) => JSON.parse(fs.readFileSync(path.join(dataDir, "downloads.json"), "utf8"));

// Saved downloads for small files on the test server. Rows without an order are how an
// older Downy saved them.
const rowsFor = (base, ids, extra = {}) => ids.map((id, k) => ({
  id, title: `${id}.bin`, filename: `${id}.bin`, kind: "file", source: "web", ext: "bin", status: "queued", mode: "segmented",
  streams: [{ role: "file", formatId: "", ext: "bin", protocol: "http", url: `${base}/${id}.bin`, headers: {}, size: 0, path: "", segments: null, index: 0 }],
  downloaded: 0, expected: 0, created: 1000 + k, ...extra,
}));

// One saved download for a test that never fetches it.
const row = (id, extra) => rowsFor("https://example.com", [id], extra)[0];

const filesFor = (ids, extra = {}) => Object.fromEntries(ids.map((id) => [`/${id}.bin`, { body: randomBytes(2048), ...extra }]));

const at = (id) => `/${id}.bin`;

const statuses = (m) => Object.fromEntries(m.list().map((d) => [d.id, d.status]));

// Ids in the order the server was first asked for their file.
const askedFor = (srv) => srv.requested().map((p) => path.basename(p, ".bin"));

// Gives a request that should not happen the time to arrive.
const settle = () => sleep(100);

// Resolves with the names of the next n saved files, in the order they were saved.
function savedNames(m, n) {
  const names = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      m.off("finished", onFinished);
      reject(new Error(`Only ${names.length} of ${n} files were saved: ${names.join(", ")}`));
    }, 5000);
    const onFinished = (d) => {
      names.push(path.basename(d.filepath));
      if (names.length < n) return;
      clearTimeout(timer);
      m.off("finished", onFinished);
      resolve(names);
    };
    m.on("finished", onFinished);
  });
}

// Resolves once the statuses the list shows pass check.
function until(m, check) {
  return new Promise((resolve, reject) => {
    const onUpdate = () => {
      if (!check(statuses(m))) return;
      clearTimeout(timer);
      m.off("update", onUpdate);
      resolve();
    };
    const timer = setTimeout(() => {
      m.off("update", onUpdate);
      reject(new Error(`The list stayed at ${JSON.stringify(statuses(m))}`));
    }, 5000);
    m.on("update", onUpdate);
    onUpdate();
  });
}

module.exports = { manager, withManager, fakeFfmpeg, place, savedRows, rowsFor, row, filesFor, at, statuses, askedFor, settle, savedNames, until };
