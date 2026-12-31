// Shared pieces for the tests: temp folders, free ports, waits, local servers and a ZIP writer.
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const net = require("net");
const { createHash, randomBytes } = require("crypto");
const zlib = require("zlib");

function tempDir(t, prefix = "downy-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Resolves once check() is true, and fails after 5 s.
async function waitFor(check, what) {
  for (const end = Date.now() + 5000; !check(); await sleep(5)) {
    if (Date.now() > end) throw new Error(`Waited 5 s until ${what}`);
  }
}

const listens = (server, port) => new Promise((resolve) => {
  server.once("error", () => resolve(false));
  server.listen(port, "127.0.0.1", () => resolve(true));
});

// server.js reads its port once, so a test file keeps one port and binds it again for each test, while
// other test files run. Ports go in pairs below the ones the system hands out for listen(0). The odd
// one stays bound until this process ends, which tells the other test files that the even one is taken.
async function freePort() {
  for (let port = 20000 + 2 * (process.pid % 6000); ; port += 2) {
    if (!(await listens(net.createServer().unref(), port + 1))) continue;
    const s = net.createServer();
    if (!(await listens(s, port))) continue;
    await new Promise((resolve) => s.close(resolve));
    return port;
  }
}

// Starts a server on 127.0.0.1 that closes, with its connections, when the test ends.
async function serve(t, handler) {
  const server = http.createServer(handler);
  await listens(server, 0);
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

// A server whose answers the test writes itself. `log` collects every request.
async function rawServer(t, handler) {
  const log = [];
  const base = await serve(t, (req, res) => {
    log.push({ url: req.url, method: req.method, headers: req.headers });
    handler(req, res);
  });
  return { base, log };
}

// Serves `files` ({ "/path": { body, type, name, hold, stall } }) on 127.0.0.1. With ranges off it
// ignores Range headers like many simple servers do. `deny` answers 403 to that many
// requests first, like an expired YouTube link. `log` collects every request.
//
// A file with `hold: true` gets no answer until `release(path)`, so a test can keep a
// download running for as long as it needs. `hold(path)` holds a file from then on.
// With `stall: n` the first n bytes of an answer arrive, and the rest waits for `release(path)`.
// `rate` ({ "127.0.0.1": bytesPerSecond }) slows each connection from that address, like a
// slow network card.
// `requested()` lists the paths in the order the server first saw them, and
// `asked(path, n)` waits until the server has had n requests for path.
async function fileServer(t, files, { ranges = true, deny = 0, rate = {} } = {}) {
  const log = [];
  const held = new Map(); // path -> answers waiting for release()
  const watchers = new Set();
  const wait = (p, go) => held.set(p, [...(held.get(p) || []), go]);
  const count = (p) => log.filter((r) => r.path === p).length;

  const answer = (req, res, file) => {
    if (res.destroyed || req.socket.destroyed) return;
    if (typeof deny === "function" ? deny(req) : deny > 0) {
      if (typeof deny === "number") deny--;
      res.writeHead(403);
      return res.end();
    }
    const headers = { "Content-Type": file.type || "application/octet-stream" };
    if (file.name) headers["Content-Disposition"] = file.name;
    const m = ranges && /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    if (m) {
      const start = Number(m[1]);
      if (start >= file.body.length) {
        res.writeHead(416, { "Content-Range": `bytes */${file.body.length}` });
        return res.end();
      }
      const end = Math.min(m[2] ? Number(m[2]) : file.body.length - 1, file.body.length - 1);
      res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${file.body.length}`, "Content-Length": end - start + 1 });
      return send(req, res, file.body.subarray(start, end + 1), file.stall);
    }
    res.writeHead(200, { ...headers, "Content-Length": file.body.length });
    send(req, res, file.body, file.stall);
  };

  const send = (req, res, body, stall) => {
    if (stall < body.length) {
      res.write(body.subarray(0, stall));
      return wait(req.url.split("?")[0], () => res.end(body.subarray(stall)));
    }
    const bps = rate[req.socket.remoteAddress];
    if (!bps) return res.end(body);
    const piece = Math.ceil(bps / 32);
    const t0 = Date.now();
    let sent = 0;
    const next = () => {
      if (res.destroyed) return;
      if (sent >= body.length) return res.end();
      res.write(body.subarray(sent, sent + piece));
      sent += piece;
      setTimeout(next, Math.max(0, t0 + (sent / bps) * 1000 - Date.now()));
    };
    next();
  };

  const base = await serve(t, (req, res) => {
    const p = req.url.split("?")[0];
    log.push({ url: req.url, path: p, range: req.headers.range, headers: req.headers, remoteAddress: req.socket.remoteAddress });
    for (const w of watchers) w();
    const file = files[p];
    if (!file) {
      res.writeHead(404);
      return res.end();
    }
    if (file.hold) return wait(p, () => answer(req, res, file));
    answer(req, res, file);
  });

  const hold = (p) => {
    files[p].hold = true;
  };
  const release = (p) => {
    files[p].hold = false;
    delete files[p].stall;
    const waiting = held.get(p) || [];
    held.delete(p);
    for (const go of waiting) go();
  };
  const requested = () => [...new Set(log.map((r) => r.path))];
  const asked = (p, n = 1) => new Promise((resolve, reject) => {
    const check = () => {
      if (count(p) < n) return;
      watchers.delete(check);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      watchers.delete(check);
      reject(new Error(`The server got ${count(p)} of ${n} requests for ${p}`));
    }, 5000);
    watchers.add(check);
    check();
  });
  return { base, log, hold, release, requested, asked };
}

// Writes a ZIP archive in memory. Each entry: { name, data, method (0 stored, 8 deflate),
// descriptor (sizes and CRC after the data), utf8 (sets flag bit 11), nameBytes (raw name),
// encrypted (sets flag bit 0), crc and size (wrong ones on purpose), localExtra (an extra field
// only in the local header) }. zip64 writes ZIP64 extra fields and end records for every entry.
// Returns { body, entries: [{ name, data, offset }] }.
function makeZip(list, { zip64 = false, prefix = Buffer.alloc(0), comment = "" } = {}) {
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const parts = [prefix];
  const central = [];
  const out = [];
  let pos = prefix.length;
  const push = (buf) => {
    parts.push(buf);
    pos += buf.length;
  };
  for (const e of list) {
    const data = Buffer.from(e.data ?? "");
    const name = e.nameBytes || Buffer.from(e.name, "utf8");
    const method = e.method ?? 0;
    const packed = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = e.crc ?? zlib.crc32(data);
    const size = e.size ?? data.length;
    const flags = (e.utf8 ? 0x800 : 0) | (e.descriptor ? 0x8 : 0) | (e.encrypted ? 0x1 : 0);
    const offset = pos;
    const localExtra = e.localExtra || Buffer.alloc(0);
    push(Buffer.concat([
      u32(0x04034b50), u16(zip64 ? 45 : 20), u16(flags), u16(method), u16(0), u16(0x21),
      u32(e.descriptor ? 0 : crc), u32(e.descriptor ? 0 : packed.length), u32(e.descriptor ? 0 : size),
      u16(name.length), u16(localExtra.length), name, localExtra, packed,
    ]));
    if (e.descriptor) push(Buffer.concat([u32(0x08074b50), u32(crc), u32(packed.length), u32(size)]));
    const extra = zip64 ? Buffer.concat([u16(1), u16(24), u64(size), u64(packed.length), u64(offset)]) : Buffer.alloc(0);
    central.push(Buffer.concat([
      u32(0x02014b50), u16(0x031e), u16(zip64 ? 45 : 20), u16(flags), u16(method), u16(0), u16(0x21), u32(crc),
      u32(zip64 ? 0xffffffff : packed.length), u32(zip64 ? 0xffffffff : size),
      u16(name.length), u16(extra.length), u16(0), u16(0), u16(0), u32(/\/$/.test(e.name || "") ? 0x10 : 0),
      u32(zip64 ? 0xffffffff : offset), name, extra,
    ]));
    out.push({ name: e.name, data, offset });
  }
  const cdOffset = pos;
  const cd = Buffer.concat(central);
  push(cd);
  if (zip64) {
    const recAt = pos;
    push(Buffer.concat([u32(0x06064b50), u64(44), u16(45), u16(45), u32(0), u32(0), u64(list.length), u64(list.length), u64(cd.length), u64(cdOffset)]));
    push(Buffer.concat([u32(0x07064b50), u32(0), u64(recAt), u32(1)]));
  }
  push(Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(zip64 ? 0xffff : list.length), u16(zip64 ? 0xffff : list.length),
    u32(zip64 ? 0xffffffff : cd.length), u32(zip64 ? 0xffffffff : cdOffset), u16(Buffer.byteLength(comment)), Buffer.from(comment),
  ]));
  return { body: Buffer.concat(parts), entries: out };
}

module.exports = { tempDir, sha256, sleep, waitFor, freePort, rawServer, fileServer, randomBytes, makeZip };
