const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { once } = require("events");
const { ChecksumCheck, parseSha256 } = require("../src/main/checksum");
const { randomBytes, tempDir } = require("./helpers");

const MB = 1024 * 1024;
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

// A finished download of `body`, and a check that finds it by the id "a".
function finished(t, body) {
  const file = path.join(tempDir(t), "file.bin");
  fs.writeFileSync(file, body);
  const jobs = { a: { status: "done", filepath: file } };
  return { file, jobs, check: new ChecksumCheck((id) => jobs[id]) };
}

test("a checksum is 64 hex characters, in any case and with spaces around it", () => {
  const hash = sha256("x");
  assert.equal(parseSha256(hash), hash);
  assert.equal(parseSha256(`  ${hash.toUpperCase()}\r\n`), hash);
  const bad = ["", "   ", hash.slice(1), `${hash}0`, `g${hash.slice(1)}`, `${hash.slice(0, 32)} ${hash.slice(32)}`, `sha256:${hash}`, undefined, null, 5, [hash]];
  for (const value of bad) assert.throws(() => parseSha256(value), /64 characters/, String(value));
});

test("a file with the expected checksum matches", async (t) => {
  const body = randomBytes(3 * MB + 17); // more than one read
  const { check } = finished(t, body);
  const hash = sha256(body);
  assert.deepEqual(await check.verify("a", ` ${hash.toUpperCase()} `), { match: true, expected: hash, actual: hash });
});

test("an empty file has a checksum too", async (t) => {
  const { check } = finished(t, "");
  assert.equal((await check.verify("a", sha256(""))).match, true);
});

test("a file with another checksum does not match, and both values come back", async (t) => {
  const { check } = finished(t, "what arrived");
  const expected = sha256("what the page promised");
  assert.deepEqual(await check.verify("a", expected), { match: false, expected, actual: sha256("what arrived") });
});

test("a badly formed value is refused before the file is looked at", async () => {
  const check = new ChecksumCheck(() => assert.fail("looked for the download"));
  await assert.rejects(check.verify("a", "abc123"), /64 characters/);
});

test("a file that was moved or deleted gets a clear message", async (t) => {
  const { file, check } = finished(t, "x");
  fs.rmSync(file);
  await assert.rejects(check.verify("a", sha256("x")), { message: "The file was moved or deleted." });
});

test("a download that is a folder, unfinished or gone from the list is refused", async (t) => {
  const { file, jobs, check } = finished(t, "x");
  jobs.folder = { status: "done", filepath: path.dirname(file) };
  jobs.running = { status: "downloading", filepath: file };
  await assert.rejects(check.verify("folder", sha256("x")), /folder/);
  await assert.rejects(check.verify("running", sha256("x")), /not finished/);
  await assert.rejects(check.verify("gone", sha256("x")), /no longer in the list/);
});

// Resolves with the stream of the next file the check opens, once that file is open.
function nextRead(t) {
  const open = fs.createReadStream;
  return new Promise((resolve) => {
    t.mock.method(fs, "createReadStream", (...args) => {
      const stream = open(...args);
      stream.once("open", () => resolve(stream));
      return stream;
    }, { times: 1 });
  });
}

test("cancel stops a check and lets go of the file", async (t) => {
  const { file, check } = finished(t, randomBytes(8 * MB));
  const reading = nextRead(t);
  const running = assert.rejects(check.verify("a", sha256("x")), /stopped/);
  const stream = await reading;
  check.cancel();
  await running;
  if (!stream.closed) await once(stream, "close");
  assert.ok(stream.bytesRead < fs.statSync(file).size, "the rest of the file was not read");
  check.cancel(); // nothing is running, so this does nothing
});

test("a second check stops the first and still gets its own answer", async (t) => {
  const { file, jobs, check } = finished(t, randomBytes(8 * MB));
  jobs.b = { status: "done", filepath: `${file}.b` };
  fs.writeFileSync(jobs.b.filepath, "second");
  const reading = nextRead(t);
  const first = assert.rejects(check.verify("a", sha256("x")), /stopped/);
  await reading;
  const second = check.verify("b", sha256("second"));
  await first;
  assert.equal((await second).match, true);
});
