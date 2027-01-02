// Tells a lost internet connection apart from a single site being down,
// without calling any outside service.
//
// Layers (cheapest first):
// 1. Local interfaces (os.networkInterfaces): no non-loopback, non-link-local
//    IPv4 or IPv6 address means the machine is offline.
// 2. Default route (UDP connect lookup, sends zero packets): no IPv4 or IPv6
//    route means the machine has no path out.
// 3. On Windows, read NLM/NCSI connectivity (Get-NetConnectionProfile). This
//    catches virtual adapters (VPN/Tailscale/ZeroTier) staying up and routers
//    that have lost their upstream link. If any profile reports "Internet",
//    the machine is online; if profiles exist and none reports "Internet",
//    it is offline. If the check fails or returns nothing, treat as unknown
//    (assumed online) so downloads never hang forever on a broken probe.
const os = require("os");
const dgram = require("dgram");
const { execFile } = require("child_process");

const NET_ERROR_CODES = new Set([
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "ENETRESET",
  "EADDRNOTAVAIL",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_FAIL",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const NON_NET_CODES = new Set([
  "ENOSPC",
  "EACCES",
  "EPERM",
  "EBUSY",
  "ENOENT",
  "EROFS",
  "EDQUOT",
]);

const HTTP_ERROR_RE = /\bHTTP Error \d{3}\b|^The server answered \d{3}$/i;
const YTDLP_NET_RE = new RegExp(
  [
    "Failed to resolve",
    "Could not resolve host",
    "Name or service not known",
    "getaddrinfo failed",
    "Temporary failure in name resolution",
    "Network is unreachable",
    "No route to host",
    "Connection timed out",
    "Read timed out",
    "operation timed out",
    "urlopen error timed out",
    "Connection reset by peer",
    "Connection aborted",
    "established connection was aborted",
    "RemoteDisconnected",
    "WinError 10050",
    "WinError 10051",
    "WinError 10052",
    "WinError 10053",
    "WinError 10054",
    "WinError 10060",
    "WinError 10064",
    "WinError 10065",
    "WinError 11001",
    "WinError 11002",
    "WinError 11004",
    "WinError 1231",
  ].join("|"),
  "i",
);

function collectCodes(err, out = new Set(), seen = new Set()) {
  if (!err || typeof err !== "object" || seen.has(err)) return out;
  seen.add(err);
  if (err.code) out.add(err.code);
  if (err.cause) collectCodes(err.cause, out, seen);
  if (Array.isArray(err.errors)) {
    for (const e of err.errors) collectCodes(e, out, seen);
  }
  return out;
}

function isNetworkError(err) {
  if (!err) return false;
  if (err.name === "AbortError") return false;
  if (err.status || err.retry === false) return false;
  if (HTTP_ERROR_RE.test(String(err.message || ""))) return false;
  const codes = collectCodes(err);
  for (const c of codes) {
    if (NON_NET_CODES.has(c)) return false;
    if (String(c).startsWith("CERT_") || String(c).startsWith("ERR_TLS_")) return false;
  }
  for (const c of codes) {
    if (NET_ERROR_CODES.has(c)) return true;
  }
  return false;
}

function isYtdlpNetworkError(text, finalMessage) {
  const s = String(text || "");
  if (!s) return false;
  const checkHttp = finalMessage !== undefined ? String(finalMessage || "") : s;
  if (HTTP_ERROR_RE.test(checkHttp)) return false;
  return YTDLP_NET_RE.test(s);
}

function hasLocalInterface(interfaces) {
  if (interfaces === undefined) {
    try {
      interfaces = os.networkInterfaces();
    } catch {
      return false;
    }
  }
  for (const addrs of Object.values(interfaces || {})) {
    for (const info of addrs || []) {
      if (info.internal) continue;
      if (info.family === "IPv4" && !info.address.startsWith("169.254.")) return true;
      if (info.family === "IPv6" && !info.address.toLowerCase().startsWith("fe80:")) return true;
    }
  }
  return false;
}

function probeRoute(family, address) {
  return new Promise((resolve) => {
    let socket;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try {
        socket?.close();
      } catch {}
      resolve(ok);
    };
    try {
      socket = dgram.createSocket(family);
      socket.once("error", () => finish(false));
      socket.connect(53, address, (err) => finish(!err));
    } catch {
      finish(false);
    }
  });
}

async function hasDefaultRoute() {
  if (await probeRoute("udp4", "8.8.8.8")) return true;
  return probeRoute("udp6", "2001:4860:4860::8888");
}

function parseNetProfiles(output, { emptyIsOffline = false } = {}) {
  const lines = String(output || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return emptyIsOffline ? false : null;
  for (const line of lines) {
    const parts = line.split(",").map((p) => p.trim());
    if (parts.some((p) => p === "Internet")) return true;
  }
  return false;
}

function windowsInternet() {
  if (process.platform !== "win32") return Promise.resolve(null);
  const script = "$Error.Clear(); $p = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue); if ($Error.Count -and $Error[0].CategoryInfo.Category -ne 'ObjectNotFound') { exit 1 }; $p | ForEach-Object { \"$($_.IPv4Connectivity),$($_.IPv6Connectivity)\" }";
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err) return resolve(null);
        resolve(parseNetProfiles(stdout, { emptyIsOffline: true }));
      },
    );
  });
}

const CHECK_TTL_MS = 2000;
let inFlight = null;
let lastResult = null;
let lastAt = 0;

async function checkOnlineNow() {
  if (!hasLocalInterface()) return false;
  if (!(await hasDefaultRoute())) return false;
  const win = await windowsInternet();
  if (win === false) return false;
  return true;
}

function checkOnline({ fresh = false } = {}) {
  if (!fresh && lastResult !== null && Date.now() - lastAt < CHECK_TTL_MS) {
    return Promise.resolve(lastResult);
  }
  if (!inFlight) {
    inFlight = checkOnlineNow().then((ok) => {
      lastResult = ok;
      lastAt = Date.now();
      return ok;
    }).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

module.exports = {
  isNetworkError,
  isYtdlpNetworkError,
  hasLocalInterface,
  hasDefaultRoute,
  parseNetProfiles,
  checkOnline,
};
