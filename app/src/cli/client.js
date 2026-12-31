const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const childProcess = require("child_process");
const { EXIT, CliError } = require("./errors");

const DEFAULT_PORT = 9614;

function resolveUserDataDir(env = process.env) {
  if (env.DOWNY_USER_DATA) return path.resolve(env.DOWNY_USER_DATA);
  if (process.platform === "win32") {
    return path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Downy");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Downy");
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "Downy");
}

function resolvePort(overridePort, env = process.env) {
  const envPort = env.DOWNY_PORT !== undefined && String(env.DOWNY_PORT).trim() !== ""
    ? env.DOWNY_PORT
    : undefined;
  const raw = overridePort ?? envPort ?? DEFAULT_PORT;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new CliError(`Invalid port: ${raw}`, { code: "INVALID_OPTION", exitCode: EXIT.USAGE });
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CliError(`Invalid port: ${raw}`, { code: "INVALID_OPTION", exitCode: EXIT.USAGE });
  }
  return port;
}

function readToken(userDataDir) {
  if (!userDataDir) return "";
  try {
    const token = fs.readFileSync(path.join(userDataDir, "api-token"), "utf8").trim();
    if (token) return token;
  } catch {}
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(userDataDir, "Chrome extension", "token.json"), "utf8"));
    if (parsed && typeof parsed.token === "string") {
      const token = parsed.token.trim();
      if (token) return token;
    }
  } catch {}
  return "";
}

function findAppLauncher({ env = process.env, baseDir = __dirname } = {}) {
  if (env.DOWNY_APP) {
    if (!fs.existsSync(env.DOWNY_APP)) {
      throw new CliError(`Downy is not running and DOWNY_APP points to a file that does not exist: ${env.DOWNY_APP}`, {
        code: "APP_UNREACHABLE",
        exitCode: EXIT.APP_UNREACHABLE,
      });
    }
    return { command: env.DOWNY_APP, args: ["--tray"] };
  }

  const packagedCandidates = [
    path.resolve(baseDir, "..", "..", "Downy.exe"),
    path.resolve(baseDir, "..", "..", "..", "Downy.exe"),
  ];
  for (const candidate of packagedCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: candidate, args: ["--tray"] };
    }
  }

  const appDir = path.resolve(baseDir, "..", "..");
  let electronBin;
  if (process.platform === "win32") {
    electronBin = path.join(appDir, "node_modules", "electron", "dist", "electron.exe");
  } else if (process.platform === "darwin") {
    electronBin = path.join(appDir, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron");
  } else {
    electronBin = path.join(appDir, "node_modules", "electron", "dist", "electron");
  }
  if (fs.existsSync(electronBin) && fs.existsSync(path.join(appDir, "package.json"))) {
    return { command: electronBin, args: [appDir, "--tray"] };
  }

  if (process.platform === "win32") {
    const installCandidates = [];
    if (env.LOCALAPPDATA) {
      installCandidates.push(path.join(env.LOCALAPPDATA, "Programs", "Downy", "Downy.exe"));
      installCandidates.push(path.join(env.LOCALAPPDATA, "Programs", "downy", "Downy.exe"));
    }
    if (env.PROGRAMFILES) {
      installCandidates.push(path.join(env.PROGRAMFILES, "Downy", "Downy.exe"));
    }
    if (env["PROGRAMFILES(X86)"]) {
      installCandidates.push(path.join(env["PROGRAMFILES(X86)"], "Downy", "Downy.exe"));
    }
    for (const candidate of installCandidates) {
      if (fs.existsSync(candidate)) {
        return { command: candidate, args: ["--tray"] };
      }
    }
  }

  return null;
}

function normalizeDownload(raw) {
  return {
    id: String(raw.id || ""),
    url: String(raw.url || ""),
    title: String(raw.title || ""),
    filename: String(
      raw.filename
      || (raw.filepath ? path.basename(raw.filepath) : "")
      || (raw.targetPath ? path.basename(raw.targetPath) : "")
      || raw.title
      || "",
    ),
    state: String(raw.status || raw.state || ""),
    bytesDone: Number(raw.downloaded ?? raw.bytesDone ?? 0) || 0,
    bytesTotal: Number(raw.expected ?? raw.bytesTotal ?? 0) || 0,
    progress: Number(raw.progress ?? 0) || 0,
    speed: Number(raw.speed ?? 0) || 0,
    eta: raw.eta === null || raw.eta === undefined || !Number.isFinite(Number(raw.eta)) ? null : Number(raw.eta),
    path: raw.filepath || raw.targetPath || null,
    targetPath: raw.targetPath || raw.filepath || null,
    dir: String(raw.dir || raw.folder || ""),
    connections: Number(raw.connections ?? 0) || 0,
    maxConnections: raw.maxConnections ?? null,
    limit: Number(raw.limit ?? 0) || 0,
    resumable: raw.resumable ?? null,
    error: String(raw.error || ""),
    created: raw.created ?? null,
    finished: raw.finished ?? null,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveTargetBody(target) {
  if (target === "all" || (target && typeof target === "object" && target.all)) {
    return { all: true };
  }
  const id = target && typeof target === "object" ? target.id : target;
  return { id: String(id || "") };
}

function mapExitCode(status, apiCode) {
  if (apiCode === "NOT_FOUND") return EXIT.NOT_FOUND;
  if (apiCode === "BAD_URL") return EXIT.BAD_URL;
  if (apiCode === "INVALID_OPTION") return EXIT.USAGE;
  if (apiCode === "DOWNLOAD_FAILED") return EXIT.DOWNLOAD_FAILED;
  return EXIT.GENERAL;
}

function createClient({
  port,
  userDataDir,
  noStart = false,
  env = process.env,
  baseDir = __dirname,
  startTimeoutMs,
  pollMs = 200,
  requestTimeoutMs = 30000,
  spawnFn = childProcess.spawn,
} = {}) {
  const resolvedPort = resolvePort(port, env);
  const resolvedDataDir = userDataDir ? path.resolve(userDataDir) : resolveUserDataDir(env);
  const rawStartTimeout = Number(startTimeoutMs ?? env.DOWNY_START_TIMEOUT_MS ?? 15000);
  const resolvedStartTimeout = Number.isFinite(rawStartTimeout) && rawStartTimeout > 0 ? rawStartTimeout : 15000;
  const noAutostart = noStart || /^(1|true)$/i.test(String(env.DOWNY_NO_AUTOSTART || "").trim());
  // Errors where something answered on the port, so starting Downy would not help.
  const answeredErrors = new WeakSet();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  let cachedToken = "";
  let readyPromise = null;

  function httpRequest(method, urlPath, body, { token, timeoutMs }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };

      const payload = body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : null;
      const headers = {
        Host: `127.0.0.1:${resolvedPort}`,
      };
      if (token) headers["X-Downy-Token"] = token;
      if (payload) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = payload.length;
      }

      const req = http.request(
        {
          host: "127.0.0.1",
          port: resolvedPort,
          method,
          path: urlPath,
          agent,
          headers,
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", (err) => {
            err.unreachable = true;
            err.reusedSocket = Boolean(req.reusedSocket);
            done(reject, err);
          });
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json = null;
            if (text) {
              try {
                json = JSON.parse(text);
              } catch {
                json = null;
              }
            } else {
              json = {};
            }
            done(resolve, { status: res.statusCode || 0, json });
          });
        },
      );

      req.setTimeout(timeoutMs, () => {
        const err = new Error(`Request timed out after ${timeoutMs}ms`);
        err.unreachable = true;
        req.destroy(err);
      });

      req.on("error", (err) => {
        err.unreachable = true;
        err.reusedSocket = Boolean(req.reusedSocket);
        done(reject, err);
      });

      if (payload) req.write(payload);
      req.end();
    });
  }

  async function call(method, urlPath, body, { retryAuth = true, retryReset = true, timeoutMs = requestTimeoutMs, forceTokenRead = false } = {}) {
    if (forceTokenRead || !cachedToken) {
      cachedToken = readToken(resolvedDataDir);
    }

    let res;
    try {
      res = await httpRequest(method, urlPath, body, { token: cachedToken, timeoutMs });
    } catch (err) {
      if (err && err.reusedSocket && err.code === "ECONNRESET" && retryReset) {
        return call(method, urlPath, body, { retryAuth, retryReset: false, timeoutMs, forceTokenRead });
      }
      if (err && err.unreachable) {
        throw new CliError(`Downy is not reachable on 127.0.0.1:${resolvedPort}.`, {
          code: "APP_UNREACHABLE",
          exitCode: EXIT.APP_UNREACHABLE,
        });
      }
      throw err;
    }

    if (res.status === 401 && retryAuth) {
      cachedToken = readToken(resolvedDataDir);
      return call(method, urlPath, body, { retryAuth: false, retryReset, timeoutMs, forceTokenRead: false });
    }

    if (res.status === 401 || res.status === 403) {
      const err = new CliError("Could not authenticate with Downy (API token mismatch).", {
        code: "APP_UNREACHABLE",
        exitCode: EXIT.APP_UNREACHABLE,
      });
      answeredErrors.add(err);
      throw err;
    }

    if (res.status >= 400) {
      const apiCode = res.json && typeof res.json.code === "string" ? res.json.code : "";
      if (res.status === 404 && apiCode !== "NOT_FOUND") {
        // Every Downy has /api/status.
        if (urlPath === "/api/status") throw notDownyError();
        throw new CliError("Downy is older than this CLI; restart or update Downy.", {
          code: "API_ERROR",
          exitCode: EXIT.GENERAL,
        });
      }
      const message = (res.json && res.json.error) || `Downy API error (${res.status})`;
      throw new CliError(message, {
        code: apiCode || "API_ERROR",
        exitCode: mapExitCode(res.status, apiCode),
      });
    }

    return res.json ?? {};
  }

  function notDownyError() {
    const err = new CliError(`Unexpected response from 127.0.0.1:${resolvedPort} (not Downy).`, {
      code: "APP_UNREACHABLE",
      exitCode: EXIT.APP_UNREACHABLE,
    });
    answeredErrors.add(err);
    return err;
  }

  async function checkStatus() {
    const res = await call("GET", "/api/status", undefined, { timeoutMs: 2000, forceTokenRead: true });
    if (!res.ok) throw notDownyError();
    return res;
  }

  async function ensureRunning() {
    try {
      return await checkStatus();
    } catch (err) {
      if (err.code !== "APP_UNREACHABLE" || answeredErrors.has(err) || noAutostart) throw err;
    }

    const launcher = findAppLauncher({ env, baseDir });
    if (!launcher) {
      throw new CliError(
        "Downy is not running and the Downy executable could not be found. Start Downy or set DOWNY_APP.",
        { code: "APP_UNREACHABLE", exitCode: EXIT.APP_UNREACHABLE },
      );
    }

    const childEnv = { ...env };
    // Windows ignores the case of variable names, but this copy does not.
    for (const key of Object.keys(childEnv)) {
      if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") delete childEnv[key];
    }
    childEnv.DOWNY_PORT = String(resolvedPort);
    if (env.DOWNY_USER_DATA || userDataDir) {
      childEnv.DOWNY_USER_DATA = resolvedDataDir;
    }

    const child = spawnFn(launcher.command, launcher.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: childEnv,
    });
    let spawnError = null;
    if (child && typeof child.on === "function") {
      child.on("error", (err) => {
        spawnError = err;
      });
    }
    if (child && typeof child.unref === "function") {
      child.unref();
    }

    const deadline = Date.now() + resolvedStartTimeout;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await sleep(Math.min(pollMs, remaining));
      if (spawnError) {
        throw new CliError(`Could not start Downy (${launcher.command}): ${spawnError.message}`, {
          code: "APP_UNREACHABLE",
          exitCode: EXIT.APP_UNREACHABLE,
        });
      }
      try {
        return await checkStatus();
      } catch (err) {
        if (err.code !== "APP_UNREACHABLE") throw err;
      }
    }

    throw new CliError(`Timed out waiting for Downy to start on 127.0.0.1:${resolvedPort}.`, {
      code: "APP_UNREACHABLE",
      exitCode: EXIT.APP_UNREACHABLE,
    });
  }

  function ensureOnce() {
    if (!readyPromise) {
      readyPromise = ensureRunning().catch((err) => {
        readyPromise = null;
        throw err;
      });
    }
    return readyPromise;
  }

  async function appStatus() {
    const res = await ensureRunning();
    readyPromise = Promise.resolve(res);
    return res;
  }

  async function list({ limit } = {}) {
    await ensureOnce();
    const urlPath = limit !== undefined && limit !== null
      ? `/api/downloads?limit=${encodeURIComponent(String(limit))}`
      : "/api/downloads";
    const res = await call("GET", urlPath);
    return (res.downloads || []).map(normalizeDownload);
  }

  async function get(id) {
    await ensureOnce();
    const res = await call("GET", `/api/downloads?id=${encodeURIComponent(String(id || ""))}`);
    if (!res.downloads || !res.downloads.length) {
      throw new CliError(`Download not found: ${id}`, { code: "NOT_FOUND", exitCode: EXIT.NOT_FOUND });
    }
    return normalizeDownload(res.downloads[0]);
  }

  async function add({ url, dir, name, connections, limit } = {}) {
    await ensureOnce();
    const body = { url };
    if (dir !== undefined) body.dir = dir;
    if (name !== undefined) body.name = name;
    if (connections !== undefined) body.connections = connections;
    if (limit !== undefined) body.limit = limit;
    const res = await call("POST", "/api/cli/add", body);
    return normalizeDownload(res);
  }

  async function pause(target) {
    await ensureOnce();
    const body = resolveTargetBody(target);
    const res = await call("POST", "/api/cli/pause", body);
    if (body.all) {
      return { ok: true, action: "pause", all: true, count: Number(res.count || 0) };
    }
    return normalizeDownload(res);
  }

  async function resume(target) {
    await ensureOnce();
    const body = resolveTargetBody(target);
    const res = await call("POST", "/api/cli/resume", body);
    if (body.all) {
      return { ok: true, action: "resume", all: true, count: Number(res.count || 0) };
    }
    return normalizeDownload(res);
  }

  async function cancel(id) {
    await ensureOnce();
    const res = await call("POST", "/api/cli/cancel", { id: String(id || "") });
    return normalizeDownload(res);
  }

  async function remove(id) {
    await ensureOnce();
    const res = await call("POST", "/api/cli/remove", { id: String(id || "") });
    return normalizeDownload(res);
  }

  async function clear(status) {
    await ensureOnce();
    const res = await call("POST", "/api/cli/clear", status ? { status } : {});
    return { ok: true, action: "clear", status: res.status ?? status ?? null, count: Number(res.count || 0) };
  }

  async function wait(id, { timeoutMs = 0, pollMs: waitPollMs = pollMs } = {}) {
    await ensureOnce();
    const startedAt = Date.now();
    let last = null;
    while (true) {
      last = await get(id);
      if (last.state === "done") return last;
      if (last.state === "error") {
        throw new CliError(last.error || `Download failed: ${id}`, {
          code: "DOWNLOAD_FAILED",
          exitCode: EXIT.DOWNLOAD_FAILED,
          download: last,
        });
      }
      if (last.state === "cancelled") {
        throw new CliError(`Download was cancelled: ${id}`, {
          code: "DOWNLOAD_FAILED",
          exitCode: EXIT.DOWNLOAD_FAILED,
          download: last,
        });
      }
      if (timeoutMs > 0) {
        const remaining = timeoutMs - (Date.now() - startedAt);
        if (remaining <= 0) {
          throw new CliError(`Timed out waiting for download: ${id}`, {
            code: "WAIT_TIMEOUT",
            exitCode: EXIT.TIMEOUT,
            download: last,
          });
        }
        await sleep(Math.min(waitPollMs, remaining));
      } else {
        await sleep(waitPollMs);
      }
    }
  }

  function close() {
    agent.destroy();
  }

  return {
    port: resolvedPort,
    userDataDir: resolvedDataDir,
    ensureRunning,
    appStatus,
    list,
    get,
    add,
    pause,
    resume,
    cancel,
    remove,
    clear,
    wait,
    close,
  };
}

module.exports = {
  DEFAULT_PORT,
  resolveUserDataDir,
  resolvePort,
  readToken,
  findAppLauncher,
  normalizeDownload,
  createClient,
};
