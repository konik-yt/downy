const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { EXIT } = require("../src/cli/errors");
const { COMMANDS } = require("../src/cli/parse");
const PKG_VERSION = require("../package.json").version;
const { sha256, freePort } = require("./helpers");
const { parseSingleJson, assertErrorJson, startHarness } = require("./cli-helpers");

test("distinct exit codes cover usage, unreachable, bad URL, download failed, and not found", async (t) => {
  const { root, fixtures, runCli, add } = await startHarness(t);

  // Exit 2: usage errors
  const usageCases = [
    ["unknown-cmd"],
    ["add"],
    ["status"],
    ["pause", "abc", "--all"],
    ["add", `${fixtures.base}/fast.bin`, "--connections", "99"],
    ["add", `${fixtures.base}/fast.bin`, "--limit", "10"],
    ["add", `${fixtures.base}/fast.bin`, "--name", "a/b"],
    ["add", `${fixtures.base}/fast.bin`, "--name", "***"],
  ];
  for (const args of usageCases) {
    const res = await runCli([...args, "--json"]);
    assert.equal(res.code, EXIT.USAGE, `Expected exit 2 for ${args.join(" ")}, got ${res.code} (${res.stderr})`);
    assert.equal(res.stdout, "", `Expected empty stdout for ${args.join(" ")}`);
    const payload = parseSingleJson(res.stderr);
    assert.equal(payload.exitCode, EXIT.USAGE);
  }

  // Exit 3: unreachable port and wrong token
  const unusedPort = await freePort();
  const unreachableRes = await runCli(["list", "--no-start", "--port", String(unusedPort), "--json"]);
  assertErrorJson(unreachableRes, EXIT.APP_UNREACHABLE, "APP_UNREACHABLE");

  const wrongTokenDir = path.join(root, "wrong-token-data");
  fs.mkdirSync(wrongTokenDir, { recursive: true });
  fs.writeFileSync(path.join(wrongTokenDir, "api-token"), "bad-token-value", "utf8");
  const wrongTokenRes = await runCli(["list", "--json"], {
    env: { DOWNY_USER_DATA: wrongTokenDir },
  });
  assertErrorJson(wrongTokenRes, EXIT.APP_UNREACHABLE, "APP_UNREACHABLE");

  // Exit 4: bad URL
  for (const badUrl of ["ftp://example.com/a.bin", "not-a-url"]) {
    const res = await runCli(["add", badUrl, "--json"]);
    assertErrorJson(res, EXIT.BAD_URL, "BAD_URL");
  }

  // Exit 5: 404 and HTML webpage; Exit 7: wait timeout on a paused download
  assertErrorJson(await runCli(["add", `${fixtures.base}/missing`, "--json"]), EXIT.DOWNLOAD_FAILED, "DOWNLOAD_FAILED");
  assertErrorJson(await runCli(["add", `${fixtures.base}/webpage`, "--json"]), EXIT.DOWNLOAD_FAILED, "DOWNLOAD_FAILED");

  const slowId = (await add("slow.bin")).id;
  assert.equal((await runCli(["pause", slowId, "--json"])).code, EXIT.OK);
  assertErrorJson(await runCli(["wait", slowId, "--timeout", "0.1", "--json"]), EXIT.TIMEOUT, "WAIT_TIMEOUT");

  // Exit 6: not found across all id-taking commands
  for (const cmd of ["status", "pause", "resume", "cancel", "remove", "wait"]) {
    const res = await runCli([cmd, "nonexistent", "--json"]);
    assertErrorJson(res, EXIT.NOT_FOUND, "NOT_FOUND");
  }
});

test("help and version flags output expected documentation and package version", async (t) => {
  const { runCli } = await startHarness(t);

  const rootHelp = await runCli(["--help"]);
  assert.equal(rootHelp.code, EXIT.OK, rootHelp.stderr);
  assert.equal(rootHelp.stderr, "");
  for (const cmd of COMMANDS.keys()) {
    assert.match(rootHelp.stdout, new RegExp(`\\b${cmd}\\b`), `Root help missing command ${cmd}`);
  }
  assert.match(rootHelp.stdout, /--json/);
  assert.match(rootHelp.stdout, /Rate format/i);
  for (const code of ["0", "1", "2", "3", "4", "5", "6", "7"]) {
    assert.match(rootHelp.stdout, new RegExp(`^\\s*${code}\\s+`, "m"), `Root help missing exit code ${code}`);
  }

  for (const cmd of ["add", "list", "status", "pause", "resume", "cancel", "remove", "clear", "wait", "completion"]) {
    const cmdHelp = await runCli([cmd, "--help"]);
    assert.equal(cmdHelp.code, EXIT.OK, `Help failed for ${cmd}: ${cmdHelp.stderr}`);
    assert.equal(cmdHelp.stderr, "");
    assert.match(cmdHelp.stdout, new RegExp(`downy ${cmd}\\b`));
  }

  const verRes = await runCli(["--version", "--json"]);
  assert.equal(verRes.code, EXIT.OK, verRes.stderr);
  assert.equal(verRes.stderr, "");
  assert.deepEqual(parseSingleJson(verRes.stdout), { version: PKG_VERSION });
});

test("wait timeout exits 7 while active download keeps running to completion", async (t) => {
  const { fixtures, runCli, add, downloading } = await startHarness(t);

  const added = await add("slow.bin");
  await downloading(added.id);

  const timedOutRes = await runCli(["wait", added.id, "--timeout", "0.1", "--json"]);
  const errPayload = assertErrorJson(timedOutRes, EXIT.TIMEOUT, "WAIT_TIMEOUT");
  assert.equal(errPayload.download.id, added.id);

  fixtures.release("/slow.bin");
  const finalWaitRes = await runCli(["wait", added.id, "--timeout", "30", "--json"]);
  assert.equal(finalWaitRes.code, EXIT.OK, finalWaitRes.stderr);
  const done = parseSingleJson(finalWaitRes.stdout);
  assert.equal(done.state, "done");
  assert.equal(sha256(fs.readFileSync(done.path)), fixtures.slowHash);
});
