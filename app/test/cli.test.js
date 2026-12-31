const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { EXIT } = require("../src/cli/errors");
const { run: runCliInProcess } = require("../src/cli/downy");
const { createClient, resolvePort } = require("../src/cli/client");
const { formatDownloadTable } = require("../src/cli/format");
const { parseArgs, parseRate, COMMANDS, GLOBAL_OPTIONS } = require("../src/cli/parse");
const { APP_DIR, freePort, parseSingleJson, assertErrorJson } = require("./cli-helpers");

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

test("auto-start drops ELECTRON_RUN_AS_NODE however it is spelled", async () => {
  let childEnv = null;
  const client = createClient({
    port: await freePort(),
    userDataDir: os.tmpdir(),
    env: { DOWNY_APP: process.execPath, electron_run_as_node: "1" },
    spawnFn: (command, args, options) => {
      childEnv = options.env;
      return { on: (event, listener) => listener(new Error("not started")) };
    },
  });
  await assert.rejects(() => client.list(), { code: "APP_UNREACHABLE" });
  assert.deepEqual(Object.keys(childEnv).filter((k) => /^electron_run_as_node$/i.test(k)), []);
});

test("--dir refuses every spelling of a network path", () => {
  const add = (dir, cwd) => () => parseArgs(["add", "https://example.com/a.bin", "--dir", dir], { cwd });
  for (const dir of ["\\\\server\\share", "//server/share", "\\/server/share", "/\\server/share", "\\/?/C:/temp"]) {
    assert.throws(add(dir), { code: "INVALID_OPTION" }, dir);
  }
  if (process.platform === "win32") {
    assert.throws(add("sub", "\\\\server\\share"), { code: "INVALID_OPTION" });
  }
});

test("a DOWNY_APP that does not exist is reported instead of starting another copy", async () => {
  const missing = path.join(os.tmpdir(), "no-such-folder", "Downy.exe");
  const client = createClient({
    port: await freePort(),
    userDataDir: os.tmpdir(),
    env: { DOWNY_APP: missing },
    spawnFn: () => assert.fail("must not start another copy"),
  });
  await assert.rejects(
    () => client.list(),
    (err) => err.exitCode === EXIT.APP_UNREACHABLE && err.message.includes(missing),
  );
});

test("another program answering 404 on the port is reported as not Downy, and Downy is not started", async (t) => {
  const port = await freePort();
  const other = http.createServer((req, res) => {
    res.writeHead(404);
    res.end("Not Found");
  });
  await new Promise((resolve) => other.listen(port, "127.0.0.1", resolve));
  const client = createClient({
    port,
    userDataDir: os.tmpdir(),
    env: { DOWNY_APP: process.execPath },
    spawnFn: () => assert.fail("must not start Downy on a port in use"),
  });
  t.after(async () => {
    client.close();
    await new Promise((resolve) => {
      other.closeAllConnections();
      other.close(resolve);
    });
  });
  await assert.rejects(
    () => client.list(),
    (err) => err.exitCode === EXIT.APP_UNREACHABLE && err.code === "APP_UNREACHABLE" && /not Downy/.test(err.message),
  );
});

test("an option value that looks like --json does not pick the error format", async () => {
  const errorFor = async (argv, stdoutIsTTY) => {
    let stderr = "";
    await runCliInProcess(argv, { stdout: { write() {} }, stderr: { write(chunk) { stderr += chunk; } }, stdoutIsTTY });
    return stderr;
  };
  assert.equal(JSON.parse(await errorFor(["add", "--dir", "--no-json", "ftp://bad"], false)).code, "BAD_URL");
  assert.match(await errorFor(["add", "--name", "--json", "ftp://bad"], true), /^Error: /);
  // A real --json still counts, even after the word that failed.
  assert.equal(JSON.parse(await errorFor(["status", "id", "--name", "--json"], true)).code, "USAGE");
  assert.equal(JSON.parse(await errorFor(["nonsense", "--json"], true)).code, "USAGE");
});

test("sizes keep their zeros and move to the next unit when they round up to 1024", () => {
  const sizeOf = (bytesDone) => /(\S+ [KMGT]?B) \/ \?/.exec(formatDownloadTable([{ id: "a", bytesDone }]))[1];
  assert.equal(sizeOf(100), "100 B");
  assert.equal(sizeOf(1536), "1.5 KB");
  assert.equal(sizeOf(100 * 1024), "100 KB");
  assert.equal(sizeOf(500 * 1024 ** 2), "500 MB");
  assert.equal(sizeOf(1.25 * 1024 ** 3), "1.25 GB");
  assert.equal(sizeOf(1023.95 * 1024), "1 MB");
  assert.equal(sizeOf(1023.95 * 1024 ** 2), "1 GB");
  assert.equal(sizeOf(1023.99 * 1024 ** 3), "1 TB");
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
