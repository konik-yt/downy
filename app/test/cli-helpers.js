// Shared pieces for the CLI tests: a local API server on a free port, files to download and a way to run the CLI.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { Manager } = require("../src/main/manager");
const { Settings } = require("../src/main/settings");
const { EXIT } = require("../src/cli/errors");
const { fileServer, freePort, randomBytes, sha256, sleep } = require("./helpers");

const APP_DIR = path.resolve(__dirname, "..");

const CLI_PATH = path.join(APP_DIR, "src", "cli", "downy.js");

let serverMod;

let apiPort;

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

// Files on a local server. slow.bin stops after its first 64 KB until `fixtures.release("/slow.bin")`.
async function serveFixtures(t) {
  const fastBuf = randomBytes(512 * 1024);
  const slowBuf = randomBytes(512 * 1024);
  const srv = await fileServer(t, {
    "/fast.bin": { body: fastBuf },
    "/slow.bin": { body: slowBuf, stall: 64 * 1024 },
    "/webpage": { body: Buffer.from("<html>hi</html>"), type: "text/html; charset=utf-8" },
  });
  return { ...srv, fastBuf, slowBuf, fastHash: sha256(fastBuf), slowHash: sha256(slowBuf) };
}

async function startHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "downy-cli-test-"));
  const userDataDir = path.join(root, "userData");
  const downloadDir = path.join(root, "downloads");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  const token = randomBytes(16).toString("hex");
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
  t.after(async () => {
    await manager.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const fixtures = await serveFixtures(t);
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
  t.after(() => new Promise((resolve) => {
    apiServer.closeAllConnections();
    apiServer.close(resolve);
  }));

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

  // Adds a file from the fixtures and returns the download the CLI prints.
  const add = async (file, ...args) => {
    const res = await runCli(["add", `${fixtures.base}/${file}`, ...args, "--json"]);
    assert.equal(res.code, EXIT.OK, res.stderr);
    return parseSingleJson(res.stdout);
  };

  const status = async (id) => {
    const res = await runCli(["status", id, "--json"]);
    assert.equal(res.code, EXIT.OK, res.stderr);
    return parseSingleJson(res.stdout);
  };

  // Waits until the CLI reports bytes of a running download.
  const downloading = async (id) => {
    const end = Date.now() + 10000;
    for (;;) {
      const d = await status(id);
      if (d.state === "downloading" && d.bytesDone > 0) return;
      assert.ok(Date.now() < end, `No bytes in 10 s: ${d.state}, ${d.bytesDone} bytes`);
      await sleep(100);
    }
  };

  return { root, userDataDir, port: apiPort, settings, fixtures, runCli, add, status, downloading };
}

test.before(async () => {
  apiPort = await freePort();
  process.env.DOWNY_PORT = String(apiPort);
  serverMod = require("../src/main/server");
});

module.exports = { APP_DIR, parseSingleJson, assertErrorJson, runProcess, startHarness };
