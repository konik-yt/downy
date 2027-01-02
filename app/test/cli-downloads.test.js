const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { EXIT } = require("../src/cli/errors");
const { sha256 } = require("./helpers");
const { parseSingleJson, startHarness } = require("./cli-helpers");

test("downy add --wait --json downloads with Range support and matching SHA-256", async (t) => {
  const { root, fixtures, runCli } = await startHarness(t);
  const customDir = path.join(root, "custom-out");
  fs.mkdirSync(customDir, { recursive: true });

  const res = await runCli([
    "add",
    `${fixtures.base}/fast.bin`,
    "--dir",
    customDir,
    "--name",
    "custom-fast.bin",
    "--connections",
    "4",
    "--limit",
    "2M",
    "--wait",
    "--json",
  ]);

  assert.equal(res.code, EXIT.OK, res.stderr);
  assert.equal(res.stderr, "");
  const json = parseSingleJson(res.stdout, "stdout");
  assert.equal(json.state, "done");
  assert.equal(json.bytesDone, fixtures.fastBuf.length);
  assert.equal(json.bytesTotal, fixtures.fastBuf.length);
  assert.equal(json.maxConnections, 4);
  assert.equal(json.limit, 2 * 1024 * 1024);
  assert.equal(json.resumable, true);
  assert.equal(json.filename, "custom-fast.bin");
  assert.ok(json.path);
  assert.equal(path.basename(json.path), "custom-fast.bin");
  assert.equal(path.dirname(path.resolve(json.path)), path.resolve(customDir));

  const fileBytes = fs.readFileSync(json.path);
  assert.equal(sha256(fileBytes), fixtures.fastHash);
  assert.ok(fixtures.log.some((r) => r.path === "/fast.bin" && r.range), "Expected Range requests for /fast.bin");
});

test("auto-JSON when stdout is piped, --no-json override, and list filtering", async (t) => {
  const { runCli, add } = await startHarness(t);
  const added = await add("fast.bin", "--name", "listed-fast.bin", "--wait");

  const listAuto = await runCli(["list"]);
  assert.equal(listAuto.code, EXIT.OK, listAuto.stderr);
  assert.equal(listAuto.stderr, "");
  const listJson = parseSingleJson(listAuto.stdout);
  assert.ok(Array.isArray(listJson));
  const entry = listJson.find((d) => d.id === added.id);
  assert.ok(entry);
  for (const key of ["state", "bytesDone", "bytesTotal", "speed", "eta", "path"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(entry, key), `Missing key ${key}`);
  }
  assert.equal(entry.state, "done");

  const statusAuto = await runCli(["status", added.id]);
  assert.equal(statusAuto.code, EXIT.OK, statusAuto.stderr);
  assert.equal(statusAuto.stderr, "");
  const statusJson = parseSingleJson(statusAuto.stdout);
  assert.equal(statusJson.id, added.id);
  assert.equal(statusJson.state, "done");

  const statusHuman = await runCli(["status", added.id, "--no-json"]);
  assert.equal(statusHuman.code, EXIT.OK, statusHuman.stderr);
  assert.equal(statusHuman.stderr, "");
  assert.match(statusHuman.stdout, /^ID:/m);
  assert.match(statusHuman.stdout, /^State:/m);
  assert.match(statusHuman.stdout, /^Progress:/m);
  assert.match(statusHuman.stdout, /^Path:/m);

  const doneFiltered = await runCli(["list", "--status", "done", "--limit", "1", "--json"]);
  assert.equal(doneFiltered.code, EXIT.OK, doneFiltered.stderr);
  const doneRows = parseSingleJson(doneFiltered.stdout);
  assert.equal(doneRows.length, 1);
  assert.equal(doneRows[0].state, "done");

  const pausedFiltered = await runCli(["list", "--status", "paused", "--json"]);
  assert.equal(pausedFiltered.code, EXIT.OK, pausedFiltered.stderr);
  const pausedRows = parseSingleJson(pausedFiltered.stdout);
  assert.deepEqual(pausedRows, []);
});

test("pause, resume, and wait complete a slow download with matching SHA-256", async (t) => {
  const { fixtures, runCli, add, status, downloading } = await startHarness(t);
  const { id } = await add("slow.bin", "--connections", "2");
  await downloading(id);

  const pauseRes = await runCli(["pause", id, "--json"]);
  assert.equal(pauseRes.code, EXIT.OK, pauseRes.stderr);
  assert.equal(parseSingleJson(pauseRes.stdout).state, "paused");
  assert.equal((await status(id)).state, "paused");

  fixtures.release("/slow.bin");
  const resumeRes = await runCli(["resume", id, "--json"]);
  assert.equal(resumeRes.code, EXIT.OK, resumeRes.stderr);
  assert.equal(parseSingleJson(resumeRes.stdout).id, id);

  const waitRes = await runCli(["wait", id, "--timeout", "30", "--json"]);
  assert.equal(waitRes.code, EXIT.OK, waitRes.stderr);
  const done = parseSingleJson(waitRes.stdout);
  assert.equal(done.state, "done");
  assert.equal(done.bytesDone, fixtures.slowBuf.length);

  assert.equal(sha256(fs.readFileSync(done.path)), fixtures.slowHash);
  const ranges = fixtures.log.filter((r) => r.path === "/slow.bin").map((r) => r.range);
  assert.ok(ranges.some((r) => !r.startsWith("bytes=0-")), `Expected a non-zero Range resume header, got ${ranges.join(", ")}`);
});
