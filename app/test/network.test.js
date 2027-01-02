const test = require("node:test");
const assert = require("node:assert/strict");
const { isNetworkError, isYtdlpNetworkError, hasLocalInterface, parseNetProfiles } = require("../src/main/network");

test("isNetworkError matches connectivity failures and skips HTTP, abort, disk, and TLS errors", () => {
  const wrap = (code) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });
  assert.equal(isNetworkError(wrap("ENETUNREACH")), true);
  assert.equal(isNetworkError(wrap("EHOSTUNREACH")), true);
  assert.equal(isNetworkError(wrap("ENOTFOUND")), true);
  assert.equal(isNetworkError(wrap("EAI_AGAIN")), true);
  assert.equal(isNetworkError(wrap("ETIMEDOUT")), true);
  assert.equal(isNetworkError(wrap("ECONNRESET")), true);
  assert.equal(isNetworkError(wrap("UND_ERR_CONNECT_TIMEOUT")), true);
  assert.equal(isNetworkError(wrap("UND_ERR_SOCKET")), true);

  // AggregateError (Happy Eyeballs)
  const agg = new AggregateError([Object.assign(new Error("no"), { code: "ENETUNREACH" })], "all failed");
  assert.equal(isNetworkError(Object.assign(new TypeError("fetch failed"), { cause: agg })), true);

  // Non-outage errors
  assert.equal(isNetworkError(Object.assign(new Error("The server answered 404"), { status: 404 })), false);
  assert.equal(isNetworkError(new Error("The server answered 500")), false);
  assert.equal(isNetworkError(Object.assign(new Error("nope"), { retry: false, code: "ENOTFOUND" })), false);
  assert.equal(isNetworkError(Object.assign(new Error("full"), { code: "ENOSPC" })), false);
  assert.equal(isNetworkError(Object.assign(new Error("paused"), { name: "AbortError" })), false);
  assert.equal(isNetworkError(wrap("ECONNREFUSED")), false);
  assert.equal(isNetworkError(wrap("CERT_HAS_EXPIRED")), false);
});

test("isYtdlpNetworkError matches DNS and socket errors and excludes HTTP errors", () => {
  assert.equal(isYtdlpNetworkError("ERROR: [youtube] abc: Unable to download API page: Failed to resolve 'www.youtube.com' ([Errno 11001] getaddrinfo failed)"), true);
  assert.equal(isYtdlpNetworkError("Temporary failure in name resolution"), true);
  assert.equal(isYtdlpNetworkError("Network is unreachable"), true);
  assert.equal(isYtdlpNetworkError("[WinError 10065] A socket operation was attempted to an unreachable host"), true);
  assert.equal(isYtdlpNetworkError("[WinError 10053] An established connection was aborted by the software in your host machine"), true);
  assert.equal(isYtdlpNetworkError("[WinError 10050] A socket operation encountered a dead network"), true);
  assert.equal(isYtdlpNetworkError("[WinError 10052] The connection has been broken due to keep-alive activity"), true);
  assert.equal(isYtdlpNetworkError("[WinError 10064] A socket operation failed because the destination host was down"), true);
  assert.equal(isYtdlpNetworkError("<urlopen error timed out>"), true);
  assert.equal(isYtdlpNetworkError("The read operation timed out"), true);
  assert.equal(isYtdlpNetworkError("Could not resolve host: example.com"), true);
  // Earlier HTTP warning must not mask a final outage error line.
  assert.equal(isYtdlpNetworkError("WARNING: HTTP Error 503\n[WinError 10054] Connection reset\nERROR: Did not get any data blocks", "ERROR: Did not get any data blocks"), true);
  assert.equal(isYtdlpNetworkError("WARNING: [WinError 10054]\nERROR: HTTP Error 404: Not Found", "ERROR: HTTP Error 404: Not Found"), false);
  assert.equal(isYtdlpNetworkError("ERROR: [youtube] abc: HTTP Error 404: Not Found"), false);
  assert.equal(isYtdlpNetworkError("ERROR: [youtube] abc: HTTP Error 503: Service Unavailable"), false);
  assert.equal(isYtdlpNetworkError("ERROR: Video unavailable"), false);
});

test("hasLocalInterface ignores loopback and link-local addresses", () => {
  assert.equal(hasLocalInterface({ Loopback: [{ internal: true, family: "IPv4", address: "127.0.0.1" }] }), false);
  assert.equal(hasLocalInterface({ Ethernet: [{ internal: false, family: "IPv4", address: "169.254.1.2" }] }), false);
  assert.equal(hasLocalInterface({ WiFi: [{ internal: false, family: "IPv6", address: "fe80::1" }] }), false);
  assert.equal(hasLocalInterface({ WiFi: [{ internal: false, family: "IPv4", address: "192.168.1.50" }] }), true);
  assert.equal(hasLocalInterface({ WiFi: [{ internal: false, family: "IPv6", address: "2001:db8::1" }] }), true);
});

test("parseNetProfiles distinguishes Internet from LocalNetwork/NoTraffic and empty output", () => {
  assert.equal(parseNetProfiles(""), null);
  assert.equal(parseNetProfiles("", { emptyIsOffline: true }), false);
  assert.equal(parseNetProfiles("NoTraffic,NoTraffic\r\nLocalNetwork,NoTraffic\r\n"), false);
  assert.equal(parseNetProfiles("NoTraffic,NoTraffic\r\nInternet,NoTraffic\r\n"), true);
  assert.equal(parseNetProfiles("LocalNetwork,Internet\r\n"), true);
});

test("hasLocalInterface returns false when os.networkInterfaces throws", (t) => {
  const os = require("os");
  t.mock.method(os, "networkInterfaces", () => {
    throw new Error("SystemError");
  });
  assert.equal(hasLocalInterface(), false);
});
