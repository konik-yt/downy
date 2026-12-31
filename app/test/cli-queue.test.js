const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { EXIT } = require("../src/cli/errors");
const { sha256 } = require("./helpers");
const { parseSingleJson, assertErrorJson, startHarness } = require("./cli-helpers");

const listedIds = async (runCli) => parseSingleJson((await runCli(["list", "--json"])).stdout).map((d) => d.id);

test("downy pause --all and downy resume --all pause and finish active downloads", async (t) => {
  const { fixtures, runCli, add, status } = await startHarness(t);

  const added = await add("slow.bin", "--name", "slow-all.bin");

  const pauseAllRes = await runCli(["pause", "--all", "--json"]);
  assert.equal(pauseAllRes.code, EXIT.OK, pauseAllRes.stderr);
  const pauseAll = parseSingleJson(pauseAllRes.stdout);
  assert.equal(pauseAll.ok, true);
  assert.equal(pauseAll.action, "pause");
  assert.equal(pauseAll.all, true);
  assert.ok(pauseAll.count >= 1);

  assert.equal((await status(added.id)).state, "paused");

  fixtures.release("/slow.bin");
  const resumeAllRes = await runCli(["resume", "--all", "--json"]);
  assert.equal(resumeAllRes.code, EXIT.OK, resumeAllRes.stderr);
  const resumeAll = parseSingleJson(resumeAllRes.stdout);
  assert.equal(resumeAll.ok, true);
  assert.equal(resumeAll.action, "resume");
  assert.equal(resumeAll.all, true);
  assert.ok(resumeAll.count >= 1);

  const waitRes = await runCli(["wait", added.id, "--timeout", "30", "--json"]);
  assert.equal(waitRes.code, EXIT.OK, waitRes.stderr);
  const done = parseSingleJson(waitRes.stdout);
  assert.equal(done.state, "done");
  assert.equal(sha256(fs.readFileSync(done.path)), fixtures.slowHash);
});

test("downy cancel cancels a download and wait reports DOWNLOAD_FAILED", async (t) => {
  const { runCli, add, status } = await startHarness(t);

  const added = await add("slow.bin", "--name", "slow-cancel.bin");

  const cancelRes = await runCli(["cancel", added.id, "--json"]);
  assert.equal(cancelRes.code, EXIT.OK, cancelRes.stderr);
  assert.equal(parseSingleJson(cancelRes.stdout).state, "cancelled");

  assert.equal((await status(added.id)).state, "cancelled");

  const waitRes = await runCli(["wait", added.id, "--json"]);
  const errPayload = assertErrorJson(waitRes, EXIT.DOWNLOAD_FAILED, "DOWNLOAD_FAILED");
  assert.equal(errPayload.download.state, "cancelled");
});

test("downy remove takes finished and paused downloads off the list and refuses a running one", async (t) => {
  const { runCli, add } = await startHarness(t);

  const done = await add("fast.bin", "--name", "remove-done.bin", "--wait");
  const slow = await add("slow.bin", "--name", "remove-slow.bin");

  const removeDone = await runCli(["remove", done.id, "--json"]);
  assert.equal(removeDone.code, EXIT.OK, removeDone.stderr);
  assert.equal(parseSingleJson(removeDone.stdout).id, done.id);
  assert.ok(fs.existsSync(done.path), "The finished file must stay on disk");
  assert.deepEqual(await listedIds(runCli), [slow.id]);

  assertErrorJson(await runCli(["remove", slow.id, "--json"]), EXIT.GENERAL, "DOWNLOAD_ACTIVE");
  assert.deepEqual(await listedIds(runCli), [slow.id]);

  assert.equal((await runCli(["pause", slow.id, "--json"])).code, EXIT.OK);
  const removeSlow = await runCli(["remove", slow.id, "--no-json"]);
  assert.equal(removeSlow.code, EXIT.OK, removeSlow.stderr);
  assert.equal(removeSlow.stdout, `Removed ${slow.id}.\n`);
  assert.deepEqual(await listedIds(runCli), []);
});

test("downy clear clears finished and failed downloads off the list and counts them", async (t) => {
  const { runCli, add } = await startHarness(t);

  const done1 = await add("fast.bin", "--name", "clear-done-1.bin", "--wait");
  const done2 = await add("fast.bin", "--name", "clear-done-2.bin", "--wait");
  const cancelled = await add("slow.bin", "--name", "clear-cancelled.bin");
  assert.equal((await runCli(["cancel", cancelled.id, "--json"])).code, EXIT.OK);
  const paused = await add("slow.bin", "--name", "clear-paused.bin");
  assert.equal((await runCli(["pause", paused.id, "--json"])).code, EXIT.OK);

  const clearDone = await runCli(["clear", "--status", "done", "--json"]);
  assert.equal(clearDone.code, EXIT.OK, clearDone.stderr);
  assert.deepEqual(parseSingleJson(clearDone.stdout), { ok: true, action: "clear", status: "done", count: 2 });
  assert.ok(fs.existsSync(done1.path), "The finished file must stay on disk");
  assert.ok(fs.existsSync(done2.path), "The finished file must stay on disk");
  assert.deepEqual((await listedIds(runCli)).sort(), [cancelled.id, paused.id].sort());

  const clearFailed = await runCli(["clear", "--status", "failed", "--no-json"]);
  assert.equal(clearFailed.code, EXIT.OK, clearFailed.stderr);
  assert.equal(clearFailed.stdout, "Cleared 1 failed download from the list.\n");
  assert.deepEqual(await listedIds(runCli), [paused.id]);

  const clearBoth = await runCli(["clear", "--json"]);
  assert.equal(clearBoth.code, EXIT.OK, clearBoth.stderr);
  assert.deepEqual(parseSingleJson(clearBoth.stdout), { ok: true, action: "clear", status: null, count: 0 });
  assert.deepEqual(await listedIds(runCli), [paused.id]);

  assertErrorJson(await runCli(["clear", "--status", "paused", "--json"]), EXIT.USAGE, "INVALID_OPTION");
  assert.deepEqual(await listedIds(runCli), [paused.id]);
});

test("status reflects updated targetPath when downloadDir changes while paused", async (t) => {
  const { root, settings, runCli, add, status } = await startHarness(t);
  const otherDir = path.join(root, "other-downloads");
  fs.mkdirSync(otherDir, { recursive: true });

  const added = await add("slow.bin", "--name", "moved-dir.bin");
  assert.equal((await runCli(["pause", added.id, "--json"])).code, EXIT.OK);

  settings.set({ downloadDir: otherDir });

  const { targetPath } = await status(added.id);
  assert.notEqual(path.resolve(targetPath), path.resolve(added.targetPath));
  const rel = path.relative(path.resolve(otherDir), path.resolve(targetPath));
  assert.ok(rel && !rel.startsWith("..") && !path.isAbsolute(rel), `Expected ${targetPath} to be inside ${otherDir}`);
  assert.equal(path.basename(targetPath), "moved-dir.bin");
});
