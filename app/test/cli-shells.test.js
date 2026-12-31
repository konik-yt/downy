const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { EXIT } = require("../src/cli/errors");
const { COMMANDS, GLOBAL_OPTIONS } = require("../src/cli/parse");
const PKG_VERSION = require("../package.json").version;
const { APP_DIR, sha256, parseSingleJson, assertErrorJson, runProcess, startHarness } = require("./cli-helpers");

const CMD_SHIM_PATH = path.join(APP_DIR, "bin", "downy.cmd");

const PS1_SHIM_PATH = path.join(APP_DIR, "bin", "downy.ps1");

const noSh = process.platform === "win32" && spawnSync("where.exe", ["sh.exe"], { windowsHide: true }).status !== 0;
test("under WSL the downy script passes the DOWNY_ variables on to Downy.exe", { skip: noSh && "sh is not installed" }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "downy-cli-wsl-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const bin = path.join(temp, "resources", "bin");
  fs.cpSync(path.join(APP_DIR, "bin"), bin, { recursive: true });
  fs.cpSync(path.join(APP_DIR, "src", "cli"), path.join(temp, "resources", "cli"), { recursive: true });
  // WSL only hands Windows programs the variables that WSLENV names.
  fs.writeFileSync(path.join(temp, "Downy.exe"), '#!/bin/sh\necho "$WSLENV"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "wslpath"), '#!/bin/sh\necho "$2"\n', { mode: 0o755 });

  const wslenv = async (own) => {
    const res = await runProcess("sh", ["-c", 'PATH="$PWD:$PATH" exec ./downy status'], {
      cwd: bin,
      env: { ...process.env, WSL_DISTRO_NAME: "Ubuntu", WSLENV: own },
    });
    assert.equal(res.code, 0, res.stderr);
    return res.stdout.trim().split(":");
  };
  const names = ["DOWNY_PORT", "DOWNY_USER_DATA", "DOWNY_APP", "DOWNY_NO_AUTOSTART", "DOWNY_START_TIMEOUT_MS", "ELECTRON_RUN_AS_NODE"];
  assert.deepEqual((await wslenv("")).sort(), [...names].sort());
  // A variable the user already shares keeps their flags.
  const shared = ["EDITOR", "DOWNY_USER_DATA/p"];
  assert.deepEqual((await wslenv(shared.join(":"))).sort(), [...shared, ...names.filter((n) => n !== "DOWNY_USER_DATA")].sort());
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
    const { userDataDir, fixtures, port } = await startHarness(t);
    const childEnv = {
      ...process.env,
      DOWNY_PORT: String(port),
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
    const { userDataDir, fixtures, port } = await startHarness(t);
    const binDir = path.join(APP_DIR, "bin");
    const childEnv = {
      ...process.env,
      DOWNY_PORT: String(port),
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

    const lines = await runProcess(
      psExe,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `@(& '${path.join(temp, "bin", "downy.ps1")}' help list)[0]`],
      { env: minimalEnv, cwd: temp, timeoutMs: 120000 },
    );
    assert.equal(lines.stdout, "Usage:\r\n", "Expected one string per line of output");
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
