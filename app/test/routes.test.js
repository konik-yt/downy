const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const dgram = require("dgram");
const { listRoutes, detectRoutes } = require("../src/main/routes");

test("listRoutes filters internal, IPv6, and link-local addresses and puts primary first", () => {
  const fake = {
    Loopback: [
      { address: "127.0.0.1", family: "IPv4", internal: true },
      { address: "::1", family: "IPv6", internal: true },
    ],
    Ethernet: [
      { address: "fe80::1", family: "IPv6", internal: false },
      { address: "169.254.10.20", family: "IPv4", internal: false },
      { address: "192.168.1.50", family: "IPv4", internal: false },
    ],
    "Wi-Fi": [
      { address: "10.0.0.25", family: "IPv4", internal: false },
    ],
    USB: [
      { address: "172.20.10.2", family: "IPv4", internal: false },
    ],
  };

  assert.deepEqual(listRoutes(fake, "10.0.0.25"), [
    { name: "Wi-Fi", address: "10.0.0.25", primary: true },
    { name: "Ethernet", address: "192.168.1.50", primary: false },
    { name: "USB", address: "172.20.10.2", primary: false },
  ]);

  assert.deepEqual(listRoutes(fake, ""), [
    { name: "Ethernet", address: "192.168.1.50", primary: false },
    { name: "Wi-Fi", address: "10.0.0.25", primary: false },
    { name: "USB", address: "172.20.10.2", primary: false },
  ]);
});

test("detectRoutes marks the network that leads to the internet, and none when there is none", async (t) => {
  const net = (address) => [{ address, family: "IPv4", internal: false }];
  t.mock.method(os, "networkInterfaces", () => ({ Ethernet: net("192.168.1.50"), "Wi-Fi": net("10.0.0.25") }));
  let offline = null;
  const socket = { once: () => {}, close: () => {}, connect: (port, host, done) => done(offline), address: () => ({ address: "10.0.0.25" }) };
  t.mock.method(dgram, "createSocket", () => socket);
  assert.deepEqual((await detectRoutes()).map((r) => [r.name, r.primary]), [["Wi-Fi", true], ["Ethernet", false]]);
  offline = new Error("ENETUNREACH");
  assert.deepEqual((await detectRoutes()).map((r) => [r.name, r.primary]), [["Ethernet", false], ["Wi-Fi", false]]);
});
