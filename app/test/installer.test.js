// Finding and installing yt-dlp, ffmpeg and Deno, with a fake winget, and opening Chrome.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const childProcess = require("child_process");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");
const { tempDir } = require("./helpers");

// installer.js keeps its own reference to spawn, so the fake has to be in place before it loads.
const realSpawn = childProcess.spawn;
const runs = [];
childProcess.spawn = (_, args) => {
  const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), args });
  proc.exit = async (code) => {
    for (const stream of [proc.stdout, proc.stderr]) {
      stream.end();
      if (!stream.readableEnded) await new Promise((resolve) => stream.once("end", resolve));
    }
    proc.emit("close", code);
  };
  runs.push(proc);
  return proc;
};
const { Installer } = require("../src/main/installer");
childProcess.spawn = realSpawn;
const tools = require("../src/main/tools");
const { openChrome } = require("../src/main/extension");

const turn = () => new Promise((resolve) => setImmediate(resolve));

function setEnv(t, values) {
  const old = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  Object.assign(process.env, values);
  tools.resetCache();
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    tools.resetCache();
  });
}

function putFile(...parts) {
  const file = path.join(...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  return file;
}

test("yt-dlp gets the full path of a runtime that winget left off PATH", { skip: process.platform !== "win32" }, (t) => {
  const local = tempDir(t);
  setEnv(t, { PATH: "", LOCALAPPDATA: local });
  assert.deepEqual(tools.jsRuntimeArgs(), []);

  const packages = path.join(local, "Microsoft", "WinGet", "Packages");
  const node = putFile(packages, "OpenJS.NodeJS_x", "node.exe");
  tools.resetCache();
  assert.deepEqual(tools.jsRuntimeArgs(), ["--js-runtimes", `node:${node}`]);

  const deno = putFile(packages, "DenoLand.Deno_x", "deno.exe");
  tools.resetCache();
  assert.deepEqual(tools.jsRuntimeArgs(), ["--js-runtimes", `deno:${deno}`]);
});

test("a failed install shows winget's last error, even without a newline or mixed with other output", async (t) => {
  t.mock.method(tools, "status", () => ({ ytdlp: null, ffmpeg: "x", jsRuntime: "x" }));
  const installer = new Installer(tempDir(t));
  const installing = installer.install();
  await turn();
  const proc = runs.at(-1);
  proc.stdout.write("Found yt-dlp\n  1.0 MB / 2.0 MB");
  await turn();
  proc.stderr.write("The installer hash does not match");
  await turn();
  await proc.exit(1);
  const state = await installing;
  assert.equal(state.running, false);
  assert.equal(state.error, "yt-dlp could not be installed. The installer hash does not match");
});

test("an install waits for the yt-dlp update and then looks for the tools again", { skip: process.platform !== "win32" }, async (t) => {
  const local = tempDir(t);
  setEnv(t, { PATH: "", LOCALAPPDATA: local });
  const packages = path.join(local, "Microsoft", "WinGet", "Packages");
  const old = putFile(packages, "yt-dlp.yt-dlp_1", "yt-dlp.exe");
  putFile(packages, "Gyan.FFmpeg_x", "ffmpeg.exe");
  const installer = new Installer(tempDir(t));
  const before = runs.length;

  const updating = installer.updateYtdlp();
  const installing = installer.install();
  await turn();
  assert.deepEqual(runs.slice(before).map((p) => p.args[0]), ["upgrade"]);

  fs.rmSync(path.dirname(old), { recursive: true });
  const moved = putFile(packages, "yt-dlp.yt-dlp_2", "yt-dlp.exe");
  await runs.at(-1).exit(0);
  await updating;
  assert.equal(tools.find("yt-dlp"), moved);

  await turn();
  assert.deepEqual(runs.slice(before).map((p) => p.args.slice(0, 3)), [["upgrade", "--id", "yt-dlp.yt-dlp"], ["install", "--id", "DenoLand.Deno"]]);
  await runs.at(-1).exit(0);
  assert.equal((await installing).error, null);
});

test("a Chrome that cannot start counts as missing instead of crashing Downy", async (t) => {
  const root = tempDir(t);
  // A folder with the program's name exists but does not run.
  fs.mkdirSync(path.join(root, "Google", "Chrome", "Application", "chrome.exe"), { recursive: true });
  setEnv(t, { PROGRAMFILES: root, "PROGRAMFILES(X86)": "", LOCALAPPDATA: "" });
  assert.equal(await openChrome(), false);
});
