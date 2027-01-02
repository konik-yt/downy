const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseRules, savedRules, matchRule, ruleDir, MAX_RULES } = require("../src/main/rules");
const { TYPE_IDS } = require("../src/main/grab");
const { Settings } = require("../src/main/settings");
const { fileServer, rawServer, randomBytes } = require("./helpers");
const { manager, savedNames } = require("./manager-helpers");

const DIR = path.resolve(os.tmpdir(), "rules");
const rule = (by, value, dir = DIR) => ({ by, value, dir });
const valueOf = (by, value) => parseRules([rule(by, value)])[0].value;
const fits = (by, value, name, ...urls) => !!matchRule(parseRules([rule(by, value)]), { name, urls });

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "downy-rules-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a website can be typed, pasted as a link or written with a star", () => {
  for (const text of ["github.com", " GitHub.com ", "www.github.com", "*.github.com", "https://github.com/a/b?c", "github.com:443/x"]) {
    assert.equal(valueOf("site", text), "github.com");
  }
  assert.equal(valueOf("site", "https://www.npmjs.com/package/@types/node"), "npmjs.com");
  assert.equal(valueOf("site", "https://medium.com/@user/post"), "medium.com");
  assert.equal(valueOf("site", "www.com"), "www.com");
  for (const text of ["", "  ", "two words", "a*b.com", "me@github.com", "https://me@github.com/x", "ftp://github.com", "www.", null]) {
    assert.throws(() => valueOf("site", text), /Enter a website/, String(text));
  }
});

test("extensions lose their dots, stars and repeats", () => {
  assert.equal(valueOf("ext", ".PDF, *.epub;pdf tar.gz"), "pdf, epub, tar.gz");
  for (const text of ["", " , ", "a/b", "p?f", "..", undefined]) assert.throws(() => valueOf("ext", text), /Enter file extensions/, String(text));
});

test("a rule needs a known kind, a known type and an absolute folder", () => {
  assert.throws(() => parseRules([rule("type", "other")]), /Pick which files/);
  assert.throws(() => parseRules([rule("size", "5")]), /Pick which files/);
  assert.throws(() => parseRules([null]), /Pick which files/);
  for (const dir of ["", "Documents", "..", undefined]) assert.throws(() => parseRules([{ by: "type", value: "image", dir }]), /Choose a folder/);
  if (process.platform === "win32") {
    for (const dir of ["\\Docs", "/Docs", "\\\\server", "\\\\.\\CON", "\\\\?\\C:\\Docs"]) {
      assert.throws(() => parseRules([{ by: "type", value: "image", dir }]), /Choose a folder/, dir);
    }
    assert.equal(parseRules([{ by: "type", value: "image", dir: "\\\\server\\share\\Docs" }])[0].dir, "\\\\server\\share\\Docs");
  }
  assert.throws(() => parseRules("junk"), /must be a list/);
  assert.throws(() => parseRules(Array(MAX_RULES + 1).fill(rule("type", "image"))), /up to 50/);
});

test("rules match by type, extension and website", () => {
  assert.ok(fits("type", "document", "Report.PDF"));
  assert.ok(!fits("type", "document", "song.mp3"));
  assert.ok(!fits("type", "document", "README"));
  assert.ok(fits("ext", "tar.gz", "a.tar.gz"));
  assert.ok(!fits("ext", "tar.gz", "a.gz"));
  assert.ok(!fits("ext", "pdf", "pdf"));
  assert.ok(fits("site", "github.com", "a.zip", "https://github.com/a.zip"));
  assert.ok(fits("site", "github.com", "a.zip", "https://api.github.com/a.zip"));
  assert.ok(!fits("site", "github.com", "a.zip", "https://notgithub.com/a.zip"));
  assert.ok(!fits("site", "github.com", "a.zip", "https://github.com.evil.test/a.zip"));
  // The file sits on another host, and the page it was clicked on is on the site.
  assert.ok(fits("site", "github.com", "a.zip", "https://cdn.test/a.zip", undefined, "https://github.com/a/releases"));
  assert.ok(fits("site", "github.com", "a.zip", "blob:https://github.com/0b1c"));
  assert.ok(!fits("site", "github.com", "a.zip", "data:text/plain", "junk", ""));
});

test("the first rule that fits wins", () => {
  const rules = parseRules([rule("site", "github.com", path.join(DIR, "dev")), rule("type", "archive", path.join(DIR, "zips"))]);
  const file = { name: "a.zip", urls: ["https://github.com/a.zip"] };
  assert.equal(matchRule(rules, file).value, "github.com");
  assert.equal(matchRule([...rules].reverse(), file).value, "archive");
  assert.equal(matchRule(undefined, file), null);
});

test("a rule for a drive that isn't connected, a blocked path or a slow root is left out", async (t) => {
  assert.equal(await ruleDir([rule("ext", "pdf")], { name: "a.pdf" }), DIR);
  assert.equal(await ruleDir([rule("ext", "pdf")], { name: "a.txt" }), "");
  const root = tempDir(t);
  const blocker = path.join(root, "blocked");
  fs.writeFileSync(blocker, "not a folder");
  assert.equal(await ruleDir([rule("ext", "pdf", path.join(blocker, "sub"))], { name: "a.pdf" }), "");
  assert.equal(await ruleDir([rule("ext", "pdf", path.join(root, "new", "sub"))], { name: "a.pdf" }), path.join(root, "new", "sub"));
  t.mock.method(fs.promises, "access", async () => {
    throw new Error("ENOENT");
  });
  assert.equal(await ruleDir([rule("ext", "pdf")], { name: "a.pdf" }), "");
});

test("a rule check times out after 2 seconds and falls back to Downloads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(fs.promises, "access", () => new Promise(() => {}));
  const pending = ruleDir([rule("ext", "pdf")], { name: "a.pdf" });
  t.mock.timers.tick(2000);
  assert.equal(await pending, "");
});

test("settings save tidy rules, refuse bad ones and drop damaged ones on load", (t) => {
  const dir = tempDir(t);
  const s = new Settings(dir);
  assert.deepEqual(s.get().folderRules, []);
  s.set({ folderRules: [{ ...rule("site", "https://GitHub.com/x"), extra: 1 }] });
  const saved = [rule("site", "github.com")];
  assert.deepEqual(new Settings(dir).get().folderRules, saved);
  assert.throws(() => s.set({ folderRules: [rule("site", "")], maxActive: 7 }), /Enter a website/);
  assert.deepEqual(new Settings(dir).get().folderRules, saved);
  assert.equal(s.get().maxActive, 3);

  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ folderRules: [null, "x", saved[0], { by: "ext", value: "pdf" }] }));
  assert.deepEqual(new Settings(dir).get().folderRules, saved);
  assert.deepEqual(savedRules({ length: 1 }), []);
});

test("a download follows its rule, other files go into Downloads, and a picked folder wins", async (t) => {
  const { base } = await fileServer(t, Object.fromEntries(["/a.pdf", "/b.bin", "/c.pdf"].map((p) => [p, { body: randomBytes(2048) }])));
  const { m, root, values } = manager(t);
  const docs = path.join(root, "Documents");
  values.folderRules = parseRules([rule("type", "document", docs)]);

  const draft = await m.draftFile({ url: `${base}/a.pdf` });
  assert.deepEqual(m.target(draft), { dir: docs, name: "a.pdf" }, "the confirm window shows the rule's folder");
  values.folderRules = [];
  const saved = savedNames(m, 3);
  m.commit(draft);
  values.folderRules = parseRules([rule("type", "document", docs)]);
  await m.addFile({ url: `${base}/b.bin` });
  await m.addFile({ url: `${base}/c.pdf` }, { dir: path.join(root, "Picked") });
  await saved;
  assert.ok(fs.existsSync(path.join(docs, "a.pdf")), "a rule removed later doesn't move the file");
  assert.ok(fs.existsSync(path.join(values.downloadDir, "Downloads", "b.bin")));
  assert.ok(fs.existsSync(path.join(root, "Picked", "c.pdf")));
});

test("each file of a batch follows its own rule", async (t) => {
  const { base } = await fileServer(t, { "/a.pdf": { body: randomBytes(100) }, "/b.png": { body: randomBytes(100) } });
  const { m, root, values } = manager(t);
  values.folderRules = parseRules([rule("type", "document", path.join(root, "Docs")), rule("ext", "png", path.join(root, "Pics"))]);
  const saved = savedNames(m, 2);
  await m.addLinks([{ url: `${base}/a.pdf` }, { url: `${base}/b.png` }]);
  await saved;
  assert.ok(fs.existsSync(path.join(root, "Docs", "a.pdf")));
  assert.ok(fs.existsSync(path.join(root, "Pics", "b.png")));
});

test("the page a download was clicked on, the link before a redirect and the final URL count as its website", async (t) => {
  const { base } = await fileServer(t, { "/a.zip": { body: randomBytes(100) } });
  const redir = await rawServer(t, (req, res) => {
    res.writeHead(302, { Location: `${base}/a.zip` });
    res.end();
  });
  const { m, root, values } = manager(t);
  const dev = path.join(root, "Dev");
  values.folderRules = parseRules([rule("site", "github.com", dev)]);
  assert.equal(m.target(await m.draftFile({ url: `${base}/a.zip`, referrer: "https://github.com/x" })).dir, dev);
  assert.equal(m.target(await m.draftFile({ url: `${base}/a.zip`, fallbackUrl: "https://github.com/x" })).dir, dev);
  assert.equal(m.target(await m.draftFile({ url: `${base}/a.zip` })).dir, path.join(values.downloadDir, "Downloads"));

  values.folderRules = parseRules([rule("site", "127.0.0.1", dev)]);
  assert.equal(m.target(await m.draftFile({ url: `${redir.base.replace("127.0.0.1", "localhost")}/go` })).dir, dev);
});

test("a file Chrome had to finish itself moves into its rule's folder using referrer and fallbackUrl", async (t) => {
  const { m, root, values } = manager(t);
  const dev = path.join(root, "Dev");
  values.folderRules = parseRules([rule("site", "github.com", dev)]);
  for (const [name, spec] of [
    ["x.txt", { url: "blob:https://github.com/0b1c" }],
    ["y.txt", { url: "https://cdn.example.net/y.txt", referrer: "https://github.com/org/repo" }],
    ["z.txt", { url: "https://cdn.example.net/z.txt", fallbackUrl: "https://github.com/org/repo/releases/download/v1/z.txt" }],
  ]) {
    const src = path.join(root, name);
    fs.writeFileSync(src, "hello");
    const d = await m.importFile({ filepath: src, ...spec });
    assert.equal(d.filepath, path.join(dev, name), name);
    assert.equal(fs.readFileSync(d.filepath, "utf8"), "hello");
    assert.equal(fs.existsSync(src), false);
  }
});

test("a picked batch folder wins over folder rules, and an unreachable rule drive falls back to Downloads", async (t) => {
  const { base } = await fileServer(t, { "/a.pdf": { body: randomBytes(100) }, "/b.png": { body: randomBytes(100) } });
  const { m, root, values } = manager(t);
  const picked = path.join(root, "Picked");
  values.folderRules = parseRules([rule("type", "document", path.join(root, "Docs")), rule("ext", "png", path.join(root, "Pics"))]);
  const drafts = [await m.draftFile({ url: `${base}/a.pdf` }), await m.draftFile({ url: `${base}/b.png` })];
  const saved = savedNames(m, 2);
  m.commitBatch(drafts, { dir: picked }, "all");
  await saved;
  assert.ok(fs.existsSync(path.join(picked, "a.pdf")));
  assert.ok(fs.existsSync(path.join(picked, "b.png")));

  t.mock.method(fs.promises, "access", async () => {
    throw new Error("ENOENT");
  });
  const fallbackDraft = await m.draftFile({ url: `${base}/a.pdf` });
  assert.equal(m.target(fallbackDraft).dir, path.join(values.downloadDir, "Downloads"));
});

test("the rule window offers every file type", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "index.html"), "utf8");
  const select = html.match(/<select[^>]*name="ruleFor"[\s\S]*?<\/select>/)[0];
  const values = [...select.matchAll(/value="([^"]+)"/g)].map((x) => x[1]);
  assert.deepEqual(values, [...TYPE_IDS, "ext", "site"]);
});
