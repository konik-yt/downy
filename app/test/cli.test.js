const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const { Manager } = require("../src/main/manager");
const { Settings } = require("../src/main/settings");
const { EXIT } = require("../src/cli/errors");
const { createClient, resolvePort } = require("../src/cli/client");
const { parseArgs, parseRate, COMMANDS, GLOBAL_OPTIONS } = require("../src/cli/parse");
const { run: runCliInProcess } = require("../src/cli/downy");

const APP_DIR = path.resolve(__dirname, "..");
const CLI_PATH = path.join(APP_DIR, "src", "cli", "downy.js");
const CMD_SHIM_PATH = path.join(APP_DIR, "bin", "downy.cmd");
const PS1_SHIM_PATH = path.join(APP_DIR, "bin", "downy.ps1");
const PKG_VERSION = require("../package.json").version;

let serverMod;
let apiPort;

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function deterministicBuffer(size, seed = 0x5a) {
  const buf = Buffer.allocUnsafe(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  return buf;
}

async function freePort() {
  const s = net.createServer();
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

function parseSingleJson(text, label = "output") {
  const trimmed = text.trim();
  assert.ok(trimmed.length > 0, `Expected non-empty JSON ${label}`);
  return JSON.parse(trimmed);
}

function assertErrorJson(res, expectedExit, expectedCode) {
  assert.equal(res.code, expectedExit, `Expected exit ${expectedExit}, got ${res.code} (stderr: ${res.stderr})`);
  assert.equal(res.stdout, "", `Expected empty stdout on failure, got: ${res.stdout}`);
  const payload = parseSingleJson(res.stderr, "stderr");
  assert.equal(payload.code, expectedCode);
  assert.equal(payload.exitCode, expectedExit);
  assert.equal(typeof payload.error, "string");
  assert.ok(payload.error.length > 0);
  return payload;
}

function runProcess(command, args, { env, cwd = APP_DIR, timeoutMs = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`Process timed out after ${timeoutMs}ms: ${command} ${args.join(" ")}`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => outChunks.push(chunk));
    child.stderr.on("data", (chunk) => errChunks.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

async function startFixtureServer() {
  const fastBuf = deterministicBuffer(512 * 1024, 17);
  const slowBuf = deterministicBuffer(512 * 1024, 99);
  const htmlBuf = Buffer.from("<html>hi</html>", "utf8");
  const fastHash = sha256(fastBuf);
  const slowHash = sha256(slowBuf);

  const requests = [];
  const fullUrls = [];
  const rangesByPath = new Map();

  function recordRequest(p, req) {
    requests.push({ method: req.method, path: p, url: req.url, range: req.headers.range || null });
    fullUrls.push(req.url);
    if (req.headers.range) {
      if (!rangesByPath.has(p)) rangesByPath.set(p, []);
      rangesByPath.get(p).push(req.headers.range);
    }
  }

  function sendThrottled(req, res, body, chunkSize, delayMs) {
    let offset = 0;
    let timer = null;
    const stop = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    req.on("close", stop);
    res.on("close", stop);

    const pump = () => {
      if (res.destroyed || res.writableEnded) return;
      const end = Math.min(offset + chunkSize, body.length);
      const chunk = body.subarray(offset, end);
      offset = end;
      if (offset >= body.length) {
        res.end(chunk);
        return;
      }
      res.write(chunk);
      timer = setTimeout(pump, delayMs);
    };
    pump();
  }

  function serveBuffer(req, res, buf, { type = "application/octet-stream", throttle = null } = {}) {
    const baseHeaders = {
      "Content-Type": type,
      "Accept-Ranges": "bytes",
    };

    const rangeHeader = req.headers.range;
    const match = typeof rangeHeader === "string" ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim()) : null;
    if (match && (match[1] !== "" || match[2] !== "")) {
      let start;
      let end;
      if (match[1] === "") {
        const suffix = Number(match[2]);
        start = Math.max(0, buf.length - suffix);
        end = buf.length - 1;
      } else {
        start = Number(match[1]);
        end = match[2] === "" ? buf.length - 1 : Math.min(Number(match[2]), buf.length - 1);
      }

      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= buf.length || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${buf.length}` });
        res.end();
        return;
      }

      const slice = buf.subarray(start, end + 1);
      res.writeHead(206, {
        ...baseHeaders,
        "Content-Range": `bytes ${start}-${end}/${buf.length}`,
        "Content-Length": slice.length,
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      if (throttle) {
        sendThrottled(req, res, slice, throttle.chunkSize, throttle.delayMs);
        return;
      }
      res.end(slice);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      "Content-Length": buf.length,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    if (throttle) {
      sendThrottled(req, res, buf, throttle.chunkSize, throttle.delayMs);
      return;
    }
    res.end(buf);
  }

  const server = http.createServer((req, res) => {
    const p = req.url.split("?")[0];
    recordRequest(p, req);

    if (p === "/fast.bin") {
      serveBuffer(req, res, fastBuf);
      return;
    }
    if (p === "/slow.bin") {
      serveBuffer(req, res, slowBuf, { throttle: { chunkSize: 16 * 1024, delayMs: 60 } });
      return;
    }
    if (p === "/webpage") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": htmlBuf.length,
      });
      res.end(req.method === "HEAD" ? undefined : htmlBuf);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(req.method === "HEAD" ? undefined : "Not Found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    base: `http://127.0.0.1:${port}`,
    fastBuf,
    slowBuf,
    fastHash,
    slowHash,
    requests,
    fullUrls,
    rangesFor: (p) => rangesByPath.get(p) || [],
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

async function startHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "downy-cli-test-"));
  const userDataDir = path.join(root, "userData");
  const downloadDir = path.join(root, "downloads");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  const token = crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(path.join(userDataDir, "api-token"), token, "utf8");

  const settings = new Settings(userDataDir);
  settings.set({
    downloadDir,
    connections: 4,
    maxActive: 3,
    organize: false,
    confirm: false,
    warnDuplicates: false,
    showOnStart: false,
  });

  const manager = new Manager({ dataDir: userDataDir, cache: {}, settings });
  const fixtures = await startFixtureServer();
  const apiServer = await serverMod.startServer({
    token,
    extensionVersion: "0.0.0",
    settings,
    tools: { status: () => ({ ytdlp: null, ffmpeg: null, jsRuntime: null }) },
    cache: {},
    manager,
    prompts: {},
    actions: {
      show: () => {},
      reveal: () => {},
      extensionSeen: () => {},
      playlist: () => {},
      grab: () => {},
    },
  });

  t.after(async () => {
    await new Promise((resolve) => {
      apiServer.closeAllConnections();
      apiServer.close(resolve);
    });
    await manager.shutdown();
    await fixtures.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const runCli = (args, { env = {}, cwd = APP_DIR } = {}) => {
    const childEnv = {
      ...process.env,
      DOWNY_PORT: String(apiPort),
      DOWNY_USER_DATA: userDataDir,
      DOWNY_NO_AUTOSTART: "1",
      ...env,
    };
    return runProcess(process.execPath, [CLI_PATH, ...args], { env: childEnv, cwd });
  };

  return { root, userDataDir, downloadDir, token, port: apiPort, manager, settings, fixtures, runCli };
}

test.before(async () => {
  apiPort = await freePort();
  process.env.DOWNY_PORT = String(apiPort);
  serverMod = require("../src/main/server");
});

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
  assert.ok(fixtures.rangesFor("/fast.bin").length >= 1, "Expected Range requests for /fast.bin");
});

test("auto-JSON when stdout is piped, --no-json override, and list filtering", async (t) => {
  const { fixtures, runCli } = await startHarness(t);

  const addRes = await runCli([
    "add",
    `${fixtures.base}/fast.bin`,
    "--name",
    "listed-fast.bin",
    "--wait",
    "--json",
  ]);
  assert.equal(addRes.code, EXIT.OK, addRes.stderr);
  const added = parseSingleJson(addRes.stdout);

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
  const { fixtures, runCli } = await startHarness(t);

  const addRes = await runCli([
    "add",
    `${fixtures.base}/slow.bin`,
    "--connections",
    "2",
    "--limit",
    "128K",
    "--json",
  ]);
  assert.equal(addRes.code, EXIT.OK, addRes.stderr);
  const added = parseSingleJson(addRes.stdout);

  let current = added;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const stRes = await runCli(["status", added.id, "--json"]);
    assert.equal(stRes.code, EXIT.OK, stRes.stderr);
    current = parseSingleJson(stRes.stdout);
    if (current.state === "downloading" && current.bytesDone > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(current.state, "downloading", `Expected downloading state, got ${current.state}`);

  const pauseRes = await runCli(["pause", added.id, "--json"]);
  assert.equal(pauseRes.code, EXIT.OK, pauseRes.stderr);
  const paused = parseSingleJson(pauseRes.stdout);
  assert.equal(paused.state, "paused");

  const statusPausedRes = await runCli(["status", added.id, "--json"]);
  assert.equal(statusPausedRes.code, EXIT.OK, statusPausedRes.stderr);
  assert.equal(parseSingleJson(statusPausedRes.stdout).state, "paused");

  const resumeRes = await runCli(["resume", added.id, "--json"]);
  assert.equal(resumeRes.code, EXIT.OK, resumeRes.stderr);
  const resumed = parseSingleJson(resumeRes.stdout);
  assert.equal(resumed.id, added.id);

  const waitRes = await runCli(["wait", added.id, "--timeout", "30", "--json"]);
  assert.equal(waitRes.code, EXIT.OK, waitRes.stderr);
  const done = parseSingleJson(waitRes.stdout);
  assert.equal(done.state, "done");
  assert.equal(done.bytesDone, fixtures.slowBuf.length);

  assert.equal(sha256(fs.readFileSync(done.path)), fixtures.slowHash);
  const slowRanges = fixtures.rangesFor("/slow.bin");
  assert.ok(slowRanges.length >= 2, `Expected multiple Range requests for /slow.bin, got ${slowRanges.join(", ")}`);
  assert.ok(slowRanges.some((r) => !r.startsWith("bytes=0-")), `Expected a non-zero Range resume header, got ${slowRanges.join(", ")}`);
});

test("downy pause --all and downy resume --all pause and finish active downloads", async (t) => {
  const { fixtures, runCli } = await startHarness(t);

  const addRes = await runCli([
    "add",
    `${fixtures.base}/slow.bin`,
    "--name",
    "slow-all.bin",
    "--json",
  ]);
  assert.equal(addRes.code, EXIT.OK, addRes.stderr);
  const added = parseSingleJson(addRes.stdout);

  const pauseAllRes = await runCli(["pause", "--all", "--json"]);
  assert.equal(pauseAllRes.code, EXIT.OK, pauseAllRes.stderr);
  const pauseAll = parseSingleJson(pauseAllRes.stdout);
  assert.equal(pauseAll.ok, true);
  assert.equal(pauseAll.action, "pause");
  assert.equal(pauseAll.all, true);
  assert.ok(pauseAll.count >= 1);

  const stPaused = await runCli(["status", added.id, "--json"]);
  assert.equal(stPaused.code, EXIT.OK, stPaused.stderr);
  assert.equal(parseSingleJson(stPaused.stdout).state, "paused");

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
  const { fixtures, runCli } = await startHarness(t);

  const addRes = await runCli([
    "add",
    `${fixtures.base}/slow.bin`,
    "--name",
    "slow-cancel.bin",
    "--json",
  ]);
  assert.equal(addRes.code, EXIT.OK, addRes.stderr);
  const added = parseSingleJson(addRes.stdout);

  const cancelRes = await runCli(["cancel", added.id, "--json"]);
  assert.equal(cancelRes.code, EXIT.OK, cancelRes.stderr);
  assert.equal(parseSingleJson(cancelRes.stdout).state, "cancelled");

  const statusRes = await runCli(["status", added.id, "--json"]);
  assert.equal(statusRes.code, EXIT.OK, statusRes.stderr);
  assert.equal(parseSingleJson(statusRes.stdout).state, "cancelled");

  const waitRes = await runCli(["wait", added.id, "--json"]);
  const errPayload = assertErrorJson(waitRes, EXIT.DOWNLOAD_FAILED, "DOWNLOAD_FAILED");
  assert.equal(errPayload.download.state, "cancelled");
});

test("downy remove takes finished and paused downloads off the list and refuses a running one", async (t) => {
  const { fixtures, runCli } = await startHarness(t);
  const add = async (file, name, ...rest) => {
    const res = await runCli(["add", `${fixtures.base}/${file}`, "--name", name, ...rest, "--json"]);
    assert.equal(res.code, EXIT.OK, res.stderr);
    return parseSingleJson(res.stdout);
  };
  const listedIds = async () => parseSingleJson((await runCli(["list", "--json"])).stdout).map((d) => d.id);

  const done = await add("fast.bin", "remove-done.bin", "--wait");
  const slow = await add("slow.bin", "remove-slow.bin");

  const removeDone = await runCli(["remove", done.id, "--json"]);
  assert.equal(removeDone.code, EXIT.OK, removeDone.stderr);
  assert.equal(parseSingleJson(removeDone.stdout).id, done.id);
  assert.ok(fs.existsSync(done.path), "The finished file must stay on disk");
  assert.deepEqual(await listedIds(), [slow.id]);

  assertErrorJson(await runCli(["remove", slow.id, "--json"]), EXIT.GENERAL, "DOWNLOAD_ACTIVE");
  assert.deepEqual(await listedIds(), [slow.id]);

  assert.equal((await runCli(["pause", slow.id, "--json"])).code, EXIT.OK);
  const removeSlow = await runCli(["remove", slow.id, "--no-json"]);
  assert.equal(removeSlow.code, EXIT.OK, removeSlow.stderr);
  assert.equal(removeSlow.stdout, `Removed ${slow.id}.\n`);
  assert.deepEqual(await listedIds(), []);
});

test("downy clear clears finished and failed downloads off the list and counts them", async (t) => {
  const { fixtures, runCli } = await startHarness(t);
  const add = async (file, name, ...rest) => {
    const res = await runCli(["add", `${fixtures.base}/${file}`, "--name", name, ...rest, "--json"]);
    assert.equal(res.code, EXIT.OK, res.stderr);
    return parseSingleJson(res.stdout);
  };
  const listedIds = async () => parseSingleJson((await runCli(["list", "--json"])).stdout).map((d) => d.id);

  const done1 = await add("fast.bin", "clear-done-1.bin", "--wait");
  const done2 = await add("fast.bin", "clear-done-2.bin", "--wait");
  const cancelled = await add("slow.bin", "clear-cancelled.bin");
  assert.equal((await runCli(["cancel", cancelled.id, "--json"])).code, EXIT.OK);
  const paused = await add("slow.bin", "clear-paused.bin");
  assert.equal((await runCli(["pause", paused.id, "--json"])).code, EXIT.OK);

  const clearDone = await runCli(["clear", "--status", "done", "--json"]);
  assert.equal(clearDone.code, EXIT.OK, clearDone.stderr);
  assert.deepEqual(parseSingleJson(clearDone.stdout), { ok: true, action: "clear", status: "done", count: 2 });
  assert.ok(fs.existsSync(done1.path), "The finished file must stay on disk");
  assert.ok(fs.existsSync(done2.path), "The finished file must stay on disk");
  assert.deepEqual((await listedIds()).sort(), [cancelled.id, paused.id].sort());

  const clearFailed = await runCli(["clear", "--status", "failed", "--no-json"]);
  assert.equal(clearFailed.code, EXIT.OK, clearFailed.stderr);
  assert.equal(clearFailed.stdout, "Cleared 1 failed download from the list.\n");
  assert.deepEqual(await listedIds(), [paused.id]);

  const clearBoth = await runCli(["clear", "--json"]);
  assert.equal(clearBoth.code, EXIT.OK, clearBoth.stderr);
  assert.deepEqual(parseSingleJson(clearBoth.stdout), { ok: true, action: "clear", status: null, count: 0 });
  assert.deepEqual(await listedIds(), [paused.id]);

  assertErrorJson(await runCli(["clear", "--status", "paused", "--json"]), EXIT.USAGE, "INVALID_OPTION");
  assert.deepEqual(await listedIds(), [paused.id]);
});

test("distinct exit codes cover usage, unreachable, bad URL, download failed, and not found", async (t) => {
  const { root, fixtures, runCli } = await startHarness(t);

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

  const addSlow = await runCli(["add", `${fixtures.base}/slow.bin`, "--name", "slow-timeout.bin", "--json"]);
  assert.equal(addSlow.code, EXIT.OK, addSlow.stderr);
  const slowId = parseSingleJson(addSlow.stdout).id;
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
  const { fixtures, runCli } = await startHarness(t);

  const addRes = await runCli([
    "add",
    `${fixtures.base}/slow.bin`,
    "--name",
    "slow-active-timeout.bin",
    "--limit",
    "128K",
    "--json",
  ]);
  assert.equal(addRes.code, EXIT.OK, addRes.stderr);
  const added = parseSingleJson(addRes.stdout);

  let current = added;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const stRes = await runCli(["status", added.id, "--json"]);
    assert.equal(stRes.code, EXIT.OK, stRes.stderr);
    current = parseSingleJson(stRes.stdout);
    if (current.state === "downloading" && current.bytesDone > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(current.state, "downloading", `Expected downloading state, got ${current.state}`);

  const timedOutRes = await runCli(["wait", added.id, "--timeout", "0.1", "--json"]);
  const errPayload = assertErrorJson(timedOutRes, EXIT.TIMEOUT, "WAIT_TIMEOUT");
  assert.equal(errPayload.download.id, added.id);

  const finalWaitRes = await runCli(["wait", added.id, "--timeout", "30", "--json"]);
  assert.equal(finalWaitRes.code, EXIT.OK, finalWaitRes.stderr);
  const done = parseSingleJson(finalWaitRes.stdout);
  assert.equal(done.state, "done");
  assert.equal(sha256(fs.readFileSync(done.path)), fixtures.slowHash);
});

test("status reflects updated targetPath when downloadDir changes while paused", async (t) => {
  const { root, settings, fixtures, runCli } = await startHarness(t);
  const otherDir = path.join(root, "other-downloads");
  fs.mkdirSync(otherDir, { recursive: true });

  const addRes = await runCli([
    "add",
    `${fixtures.base}/slow.bin`,
    "--name",
    "moved-dir.bin",
    "--json",
  ]);
  assert.equal(addRes.code, EXIT.OK, addRes.stderr);
  const added = parseSingleJson(addRes.stdout);
  assert.equal((await runCli(["pause", added.id, "--json"])).code, EXIT.OK);

  settings.set({ downloadDir: otherDir });

  const statusRes = await runCli(["status", added.id, "--json"]);
  assert.equal(statusRes.code, EXIT.OK, statusRes.stderr);
  const status = parseSingleJson(statusRes.stdout);
  assert.notEqual(path.resolve(status.targetPath), path.resolve(added.targetPath));
  const rel = path.relative(path.resolve(otherDir), path.resolve(status.targetPath));
  assert.ok(rel && !rel.startsWith("..") && !path.isAbsolute(rel), `Expected ${status.targetPath} to be inside ${otherDir}`);
  assert.equal(path.basename(status.targetPath), "moved-dir.bin");
});

test("createClient treats plain HTTP 404 without NOT_FOUND code as older Downy", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "downy-cli-old-api-"));
  const userDataDir = path.join(root, "userData");
  fs.mkdirSync(userDataDir, { recursive: true });
  const token = crypto.randomBytes(16).toString("hex");
  fs.writeFileSync(path.join(userDataDir, "api-token"), token, "utf8");
  const port = await freePort();

  const mockServer = http.createServer((req, res) => {
    if (req.url === "/api/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: 1, app: true }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({}));
  });
  await new Promise((resolve) => mockServer.listen(port, "127.0.0.1", resolve));

  const client = createClient({
    port,
    userDataDir,
    noStart: true,
    env: { ...process.env, DOWNY_NO_AUTOSTART: "1" },
  });

  t.after(async () => {
    client.close();
    await new Promise((resolve) => {
      mockServer.closeAllConnections();
      mockServer.close(resolve);
    });
    fs.rmSync(root, { recursive: true, force: true });
  });

  await assert.rejects(
    () => client.add({ url: "https://example.com/a.bin" }),
    (err) => err.exitCode === EXIT.GENERAL && /older than this CLI/i.test(err.message),
  );
});

test("createClient auto-starts Downy in tray, strips ELECTRON_RUN_AS_NODE, and reads fresh api-token", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "downy-cli-autostart-"));
  const userDataDir = path.join(root, "userData");
  fs.mkdirSync(userDataDir, { recursive: true });
  const port = await freePort();
  const freshToken = crypto.randomBytes(16).toString("hex");
  let receivedToken = null;
  let spawnCall = null;

  const mockServer = http.createServer((req, res) => {
    receivedToken = req.headers["x-downy-token"] || null;
    if (req.url === "/api/status" && receivedToken === freshToken) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: 2, app: true }));
      return;
    }
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
  });

  t.after(async () => {
    if (mockServer.listening) {
      await new Promise((resolve) => {
        mockServer.closeAllConnections();
        mockServer.close(resolve);
      });
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const client = createClient({
    port,
    userDataDir,
    pollMs: 25,
    startTimeoutMs: 5000,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      DOWNY_APP: process.execPath,
      DOWNY_USER_DATA: userDataDir,
    },
    spawnFn: (command, args, options) => {
      spawnCall = { command, args, options };
      setTimeout(() => {
        fs.writeFileSync(path.join(userDataDir, "api-token"), freshToken, "utf8");
        mockServer.listen(port, "127.0.0.1");
      }, 40);
      return {
        on: () => {},
        unref: () => {},
      };
    },
  });

  const status = await client.appStatus();
  assert.equal(status.ok, true);
  assert.ok(spawnCall, "Expected spawnFn to be invoked");
  assert.ok(spawnCall.args.includes("--tray"), `Expected --tray in args: ${spawnCall.args.join(" ")}`);
  assert.equal("ELECTRON_RUN_AS_NODE" in spawnCall.options.env, false);
  assert.equal(spawnCall.options.env.DOWNY_PORT, String(port));
  assert.equal(spawnCall.options.env.DOWNY_USER_DATA, userDataDir);
  assert.equal(receivedToken, freshToken);
});

test("parseRate and parseArgs validate rates, options, and commands", () => {
  assert.equal(parseRate("0"), 0);
  assert.equal(parseRate("1024"), 1024);
  assert.equal(parseRate("500K"), 500 * 1024);
  assert.equal(parseRate("2M"), 2 * 1024 * 1024);
  assert.equal(parseRate("1.5MB/s"), Math.round(1.5 * 1024 * 1024));
  assert.equal(parseRate("2MiB/s"), 2 * 1024 * 1024);
  assert.equal(parseRate("1G"), 1024 ** 3);

  for (const invalid of ["-1", "500", "abc", "2TB", "5Mbps", "100kbps"]) {
    assert.throws(() => parseRate(invalid), (err) => err.exitCode === EXIT.USAGE, `Expected ${invalid} to fail`);
  }

  assert.equal(resolvePort(undefined, { DOWNY_PORT: "" }), 9614);
  assert.equal(resolvePort(undefined, { DOWNY_PORT: "   " }), 9614);

  assert.throws(
    () => parseArgs(["add", "https://example.com/a.bin", "--timeout", "10"]),
    (err) => err.exitCode === EXIT.USAGE,
  );

  const fakeCwd = path.resolve(APP_DIR);
  const parsedAdd = parseArgs(
    ["--json", "--no-start", "--port", "9999", "add", "https://example.com/a.bin", "-d", "out", "-n", "a.bin", "-c", "4", "-l", "1.5MB/s", "-w", "--timeout", "12.5"],
    { cwd: fakeCwd },
  );
  assert.equal(parsedAdd.command, "add");
  assert.equal(parsedAdd.global.json, true);
  assert.equal(parsedAdd.global.noStart, true);
  assert.equal(parsedAdd.global.port, 9999);
  assert.equal(parsedAdd.options.url, "https://example.com/a.bin");
  assert.equal(parsedAdd.options.dir, path.resolve(fakeCwd, "out"));
  assert.equal(parsedAdd.options.name, "a.bin");
  assert.equal(parsedAdd.options.connections, 4);
  assert.equal(parsedAdd.options.limit, Math.round(1.5 * 1024 * 1024));
  assert.equal(parsedAdd.options.wait, true);
  assert.equal(parsedAdd.options.timeoutMs, 12500);

  const parsedPauseAll = parseArgs(["pause", "--all"]);
  assert.equal(parsedPauseAll.command, "pause");
  assert.equal(parsedPauseAll.options.all, true);
  assert.equal(parsedPauseAll.options.id, null);

  const parsedList = parseArgs(["list", "--status", "DONE", "--limit", "5"]);
  assert.equal(parsedList.command, "list");
  assert.deepEqual(parsedList.options.status, ["done"]);
  assert.equal(parsedList.options.limit, 5);
});

async function runCompletion(argv) {
  let stdout = "";
  let stderr = "";
  const code = await runCliInProcess(argv, {
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
    stdoutIsTTY: true,
    createClient: () => assert.fail("completion must not talk to Downy"),
  });
  return { code, stdout, stderr };
}

test("completion powershell prints every command with its options and never creates a client", async () => {
  const res = await runCompletion(["completion", "powershell"]);
  assert.equal(res.code, EXIT.OK, res.stderr);
  assert.match(res.stdout, /Register-ArgumentCompleter -Native/);
  // eslint-disable-next-line no-control-regex
  assert.match(res.stdout, /^[\x00-\x7f]*$/);

  const lines = res.stdout.split("\n");
  for (const [command, { options }] of COMMANDS) {
    const line = lines.find((l) => l.trim().startsWith(`'${command}' = `));
    assert.ok(line, `Script is missing command ${command}`);
    for (const name of options.flatMap((o) => o.names)) {
      assert.ok(line.includes(`'${name}'`), `Script is missing ${name} of ${command}`);
    }
  }
  const globals = lines.find((l) => l.includes("$globalOptions = "));
  for (const name of GLOBAL_OPTIONS.flatMap((o) => o.names)) {
    assert.ok(globals.includes(`'${name}'`), `Script is missing global option ${name}`);
  }

  assert.equal((await runCompletion(["completion", "powershell", "--json"])).stdout, res.stdout);
});

test("completion refuses a missing shell, an unknown shell and extra arguments", async () => {
  for (const argv of [["completion"], ["completion", "bash"], ["completion", "powershell", "x"], ["completion", "powershell", "--all"]]) {
    const res = await runCompletion(argv);
    assert.equal(res.code, EXIT.USAGE, argv.join(" "));
    assert.equal(res.stdout, "");
  }
});

if (process.platform === "win32") {
  // Windows PowerShell 5.1 comes with Windows. PowerShell 7 (pwsh) is tested where it is installed.
  for (const shell of ["powershell.exe", "pwsh.exe"]) {
    const missing = spawnSync("where.exe", [shell], { windowsHide: true }).status !== 0;
    test(`the completion script completes commands and options in ${shell}`, { skip: missing && `${shell} is not installed` }, async () => {
      const commands = [...COMMANDS.keys()];
      const globals = GLOBAL_OPTIONS.flatMap((o) => o.names);
      const optionsOf = (command) => COMMANDS.get(command).options.flatMap((o) => o.names);
      const cases = [
        ["downy ", commands],
        ["downy c", ["cancel", "clear", "completion"]],
        ["downy.cmd li", ["list"]],
        ["downy.ps1 li", ["list"]],
        ["downy --n", ["--no-json", "--no-start"]],
        ["downy add ", [...optionsOf("add"), ...globals]],
        ["downy add --l", ["--limit"]],
        ["downy.cmd list --s", ["--status"]],
        ["downy pause --a", ["--all"]],
        // A value is not a command or an argument, even when it looks like one.
        ["downy --port 9614 li", ["list"]],
        ["downy add --name list --c", ["--connections"]],
        ["downy help cl", ["clear"]],
        ["downy completion p", ["powershell"]],
        ["downy add --name -- --c", ["--connections"]],
        ["downy add --dir --l", []],
        ["downy --port --j", []],
        ["downy help add cl", []],
        // Options end at `--`.
        ["downy.cmd -- a", ["add"]],
        ["downy.cmd -- --j", []],
        ["downy.cmd add -- --l", []],
        // PowerShell takes the quotes off before downy gets the word.
        ['downy "add" --l', ["--limit"]],
        ["downy '--port' 9614 li", ["list"]],
        ["downy add '--dir' --l", []],
        // The CLI refuses a command in capitals.
        ["downy ADD --l", []],
        // No match of its own, so PowerShell looks for file names.
        ["downy add --dir zz-no-such-file", []],
        ["downy nonsense --j", []],
      ];
      const script = [
        "Set-StrictMode -Version Latest",
        "$ErrorActionPreference = 'Stop'",
        "function Complete($line) { @((TabExpansion2 $line $line.Length).CompletionMatches | ForEach-Object { $_.CompletionText }) -join ' ' }",
        "downy completion powershell | Out-String | Invoke-Expression",
        ...cases.map(([line]) => `Complete '${line.replace(/'/g, "''")}'`),
      ].join("\n");

      const env = { ...process.env, DOWNY_NO_AUTOSTART: "1" };
      const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
      env[pathKey] = `${path.join(APP_DIR, "bin")}${path.delimiter}${env[pathKey] || ""}`;
      const res = await runProcess(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
        env,
        timeoutMs: 120000,
      });
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stderr, "");
      const got = res.stdout.split(/\r?\n/);
      cases.forEach(([line, expected], i) => assert.equal(got[i], expected.join(" "), `Completing "${line}"`));
    });
  }

  test("Windows launcher shim downy.cmd runs --version and returns JSON", async () => {
    const res = await runProcess("cmd.exe", ["/c", CMD_SHIM_PATH, "--version"], {
      env: { ...process.env, DOWNY_NO_AUTOSTART: "1" },
      cwd: APP_DIR,
    });
    assert.equal(res.code, EXIT.OK, res.stderr);
    assert.equal(res.stderr, "");
    assert.deepEqual(parseSingleJson(res.stdout), { version: PKG_VERSION });
  });

  test("Windows shims preserve URLs containing & via downy.ps1 and downy.cmd --%", async (t) => {
    const { userDataDir, fixtures } = await startHarness(t);
    const childEnv = {
      ...process.env,
      DOWNY_PORT: String(apiPort),
      DOWNY_USER_DATA: userDataDir,
      DOWNY_NO_AUTOSTART: "1",
    };
    const ampUrl = `${fixtures.base}/fast.bin?a=1&b=2`;

    const beforePs1 = fixtures.fullUrls.length;
    const ps1Res = await runProcess(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        PS1_SHIM_PATH,
        "add",
        ampUrl,
        "--name",
        "amp-ps1.bin",
        "--wait",
        "--json",
      ],
      { env: childEnv, cwd: APP_DIR },
    );
    assert.equal(ps1Res.code, EXIT.OK, ps1Res.stderr);
    const ps1Json = parseSingleJson(ps1Res.stdout, "downy.ps1 stdout");
    assert.equal(ps1Json.state, "done");
    assert.equal(sha256(fs.readFileSync(ps1Json.path)), fixtures.fastHash);
    assert.ok(
      fixtures.fullUrls.slice(beforePs1).includes("/fast.bin?a=1&b=2"),
      `Expected fixture server to receive /fast.bin?a=1&b=2 for downy.ps1, got: ${fixtures.fullUrls.slice(beforePs1).join(", ")}`,
    );

    const beforeCmd = fixtures.fullUrls.length;
    const escapedCmdPath = CMD_SHIM_PATH.replace(/'/g, "''");
    const cmdRes = await runProcess(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `& '${escapedCmdPath}' --% add "${ampUrl}" --name amp-cmd.bin --wait --json`,
      ],
      { env: childEnv, cwd: APP_DIR },
    );
    assert.equal(cmdRes.code, EXIT.OK, cmdRes.stderr);
    const cmdJson = parseSingleJson(cmdRes.stdout, "downy.cmd stdout");
    assert.equal(cmdJson.state, "done");
    assert.equal(sha256(fs.readFileSync(cmdJson.path)), fixtures.fastHash);
    assert.ok(
      fixtures.fullUrls.slice(beforeCmd).includes("/fast.bin?a=1&b=2"),
      `Expected fixture server to receive /fast.bin?a=1&b=2 for downy.cmd --%, got: ${fixtures.fullUrls.slice(beforeCmd).join(", ")}`,
    );
  });

  test("downy.cmd --% works under PowerShell Restricted execution policy", async (t) => {
    const { userDataDir, fixtures } = await startHarness(t);
    const binDir = path.join(APP_DIR, "bin");
    const childEnv = {
      ...process.env,
      DOWNY_PORT: String(apiPort),
      DOWNY_USER_DATA: userDataDir,
      DOWNY_NO_AUTOSTART: "1",
    };
    const pathKey = Object.keys(childEnv).find((k) => k.toLowerCase() === "path") || "PATH";
    childEnv[pathKey] = `${binDir}${path.delimiter}${childEnv[pathKey] || ""}`;

    const ampUrl = `${fixtures.base}/fast.bin?a=1&b=2`;
    const before = fixtures.fullUrls.length;
    const res = await runProcess(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Restricted",
        "-Command",
        `downy.cmd --% add "${ampUrl}" --name restricted-amp.bin --wait --json`,
      ],
      { env: childEnv, cwd: APP_DIR },
    );
    assert.equal(res.code, EXIT.OK, res.stderr);
    const json = parseSingleJson(res.stdout, "restricted downy.cmd stdout");
    assert.equal(json.state, "done");
    assert.equal(sha256(fs.readFileSync(json.path)), fixtures.fastHash);
    assert.ok(
      fixtures.fullUrls.slice(before).includes("/fast.bin?a=1&b=2"),
      `Expected fixture server to receive /fast.bin?a=1&b=2, got: ${fixtures.fullUrls.slice(before).join(", ")}`,
    );
  });

  test("downy.ps1 Electron fallback preserves URL with & when node is absent from PATH", async (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "downy-cli-fallback-"));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    fs.cpSync(path.join(APP_DIR, "bin"), path.join(temp, "bin"), { recursive: true });
    fs.cpSync(path.join(APP_DIR, "src", "cli"), path.join(temp, "src", "cli"), { recursive: true });
    const electronDest = path.join(temp, "node_modules", "electron", "dist", "electron.exe");
    fs.mkdirSync(path.dirname(electronDest), { recursive: true });
    fs.copyFileSync(process.execPath, electronDest);

    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const psExe = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    // Without a saved list of modules, PowerShell reads every installed one to find its first command.
    // GitHub runners have huge ones, which took 30 to 45 s, so give it an empty folder.
    const modules = path.join(temp, "modules");
    fs.mkdirSync(modules);
    const minimalEnv = {
      SystemRoot: systemRoot,
      WINDIR: process.env.WINDIR || systemRoot,
      PATH: "C:\\Windows\\System32",
      PSModulePath: modules,
      DOWNY_NO_AUTOSTART: "1",
    };

    const res = await runProcess(
      psExe,
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(temp, "bin", "downy.ps1"),
        "add",
        "ftp://x/?a=1&b=2",
        "--json",
      ],
      { env: minimalEnv, cwd: temp, timeoutMs: 120000 },
    );

    const payload = assertErrorJson(res, EXIT.BAD_URL, "BAD_URL");
    assert.ok(
      payload.error.includes("ftp://x/?a=1&b=2"),
      `Expected error to contain full URL ftp://x/?a=1&b=2, got: ${payload.error}`,
    );
  });

  test("downy.ps1 preserves empty --name argument on node path in Windows PowerShell", async () => {
    const res = await runProcess(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        PS1_SHIM_PATH,
        "add",
        "https://example.com/a.bin",
        "--name",
        "",
        "--json",
      ],
      { env: { ...process.env, DOWNY_NO_AUTOSTART: "1" }, cwd: APP_DIR },
    );

    const payload = assertErrorJson(res, EXIT.USAGE, "INVALID_OPTION");
    assert.match(payload.error, /--name|name/i);
    assert.doesNotMatch(payload.error, /--json/);
  });
}

test("pause and resume human output report actual state for done downloads", async () => {
  const makeBufferStream = () => {
    let text = "";
    return {
      write(chunk) { text += String(chunk); },
      value: () => text,
    };
  };

  const makeMockClient = (state) => () => ({
    pause: async ({ id }) => ({ id, state }),
    resume: async ({ id }) => ({ id, state }),
    close: () => {},
  });

  const pauseOut = makeBufferStream();
  const pauseErr = makeBufferStream();
  const pauseCode = await runCliInProcess(["pause", "dl-1", "--no-json"], {
    stdout: pauseOut,
    stderr: pauseErr,
    stdoutIsTTY: true,
    createClient: makeMockClient("done"),
  });
  assert.equal(pauseCode, EXIT.OK);
  assert.equal(pauseErr.value(), "");
  assert.equal(pauseOut.value(), "Download dl-1 is done.\n");

  const resumeOut = makeBufferStream();
  const resumeErr = makeBufferStream();
  const resumeCode = await runCliInProcess(["resume", "dl-1", "--no-json"], {
    stdout: resumeOut,
    stderr: resumeErr,
    stdoutIsTTY: true,
    createClient: makeMockClient("done"),
  });
  assert.equal(resumeCode, EXIT.OK);
  assert.equal(resumeErr.value(), "");
  assert.equal(resumeOut.value(), "Download dl-1 is done.\n");
});

test("list --status filters by one or multiple statuses and rejects unknown ones", async () => {
  const sample = [
    { id: "d1", state: "paused", url: "https://example.com/1" },
    { id: "d2", state: "error", url: "https://example.com/2" },
    { id: "d3", state: "done", url: "https://example.com/3" },
  ];

  const runList = async (args) => {
    let out = "";
    let err = "";
    const code = await runCliInProcess(args, {
      stdout: { write(chunk) { out += String(chunk); } },
      stderr: { write(chunk) { err += String(chunk); } },
      stdoutIsTTY: false,
      createClient: () => ({
        list: async () => sample,
        close: () => {},
      }),
    });
    return { code, stdout: out, stderr: err };
  };

  // Single status
  const single = await runList(["list", "--status", "paused", "--json"]);
  assert.equal(single.code, EXIT.OK, single.stderr);
  assert.deepEqual(parseSingleJson(single.stdout).map((d) => d.id), ["d1"]);

  // Two statuses
  const multi = await runList(["list", "--status", "paused,error", "--json"]);
  assert.equal(multi.code, EXIT.OK, multi.stderr);
  assert.deepEqual(parseSingleJson(multi.stdout).map((d) => d.id), ["d1", "d2"]);

  // Two statuses with spaces around the comma
  const spaced = await runList(["list", "--status", "paused, error", "--json"]);
  assert.equal(spaced.code, EXIT.OK, spaced.stderr);
  assert.deepEqual(parseSingleJson(spaced.stdout).map((d) => d.id), ["d1", "d2"]);

  // Unknown status
  const bad = await runList(["list", "--status", "bogus", "--json"]);
  const payload = assertErrorJson(bad, EXIT.USAGE, "INVALID_OPTION");
  assert.match(payload.error, /queued/);
  assert.match(payload.error, /cancelled/);

  // Empty and comma-only statuses
  for (const raw of ["", ","]) {
    const empty = await runList(["list", "--status", raw, "--json"]);
    const emptyPayload = assertErrorJson(empty, EXIT.USAGE, "INVALID_OPTION");
    assert.match(emptyPayload.error, /queued/);
    assert.match(emptyPayload.error, /cancelled/);
  }
});
