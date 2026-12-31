#!/usr/bin/env node
// Drives a real Downy (Electron, run from source) for verification.
// Every run lives in <repo>/.verify/<run-id>/ with data/, downloads/ and evidence/.
// Cleanup deletes data/ and downloads/ and keeps evidence/.
//
//   node downy-verify.mjs launch [--fresh] [--history file.json]   start Downy + the local file server, wait until usable
//                                              --history starts Downy with that file as its downloads.json
//   node downy-verify.mjs doctor               read-only health check of the current run
//   node downy-verify.mjs clock <HH:MM>        move the download schedule's clock forward to the next HH:MM
//   node downy-verify.mjs click <css> [--text "Button text"] [--target prompt]
//   node downy-verify.mjs type <css> <text> [--replace] [--target prompt]   --replace presses Ctrl+A first
//   node downy-verify.mjs key <Enter|Escape|Tab|ArrowLeft|...|Shift+ArrowRight|Ctrl+F> [--target prompt]
//   node downy-verify.mjs drag <css> <dx> [--dy n] [--steps n] [--shot name] [--target prompt]   --shot captures mid-drag
//   node downy-verify.mjs eval <js> [--target prompt]
//   node downy-verify.mjs wait <js> [--timeout ms] [--target prompt]
//   node downy-verify.mjs shot <name> [--target prompt]
//   node downy-verify.mjs state [--save name]  downloads as the window sees them (downy.state())
//   node downy-verify.mjs files [--save name]  files in downloads/ with sha256, checked against served.json
//   node downy-verify.mjs api <GET|POST> api/<name> [json]   call the local API like the Chrome extension does
//   node downy-verify.mjs serverlog [file-name]   requests the file server got, one per line
//   node downy-verify.mjs steps [file]         run many of these commands in one go, one per line, from a file or stdin
//   node downy-verify.mjs restart              quit Downy and start it again on the same data folder and ports
//   node downy-verify.mjs cleanup              quit Downy and the file server, delete data/ and downloads/
//
// The current run is the one named in <repo>/.verify/current, or DOWNY_VERIFY_RUN.
// --target prompt is the confirm window, --target countdown the sleep or shut down countdown.

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..", "..");
const APP = path.join(REPO, "app");
const VERIFY = path.join(REPO, ".verify");
const CURRENT = path.join(VERIFY, "current");

let argv = process.argv.slice(2);
let cmd = argv[0];
// Both take the flag out of argv, so what is left are the positional arguments.
const has = (name) => {
  const i = argv.indexOf(name);
  if (i >= 0) argv.splice(i, 1);
  return i >= 0;
};
const flag = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  if (i + 1 === argv.length) throw new Error(`${name} needs a value`);
  return argv.splice(i, 2)[1];
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let at = ""; // the line that steps is on
const die = (msg) => {
  console.error(`FAIL ${at}${msg}`);
  process.exit(1);
};

// ------------------------------------------------------------------ run state

function runDir() {
  const dir = process.env.DOWNY_VERIFY_RUN || (fs.existsSync(CURRENT) ? fs.readFileSync(CURRENT, "utf8").trim() : "");
  if (!dir || !fs.existsSync(path.join(dir, "run.json"))) die("no current run. Start one with: node downy-verify.mjs launch");
  return dir;
}
const readRun = (dir = runDir()) => ({ dir, ...JSON.parse(fs.readFileSync(path.join(dir, "run.json"), "utf8")) });
const writeRun = (dir, run) => fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify(run, null, 2));

function log(run, line) {
  const text = `${new Date().toISOString()} ${line}\n`;
  fs.appendFileSync(path.join(run.dir, "evidence", "actions.log"), text);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function get(url, { headers = {}, method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

// ------------------------------------------------------------------ CDP

async function openPages(run) {
  const res = await get(`http://127.0.0.1:${run.cdpPort}/json/list`);
  return JSON.parse(res.body).filter((t) => t.type === "page");
}

async function target(run, kind = "main") {
  const pages = await openPages(run);
  const want = `/renderer/${kind === "main" ? "index" : kind}.html`;
  const t = pages.find((p) => p.url.endsWith(want));
  if (!t) throw new Error(`no ${kind} window. Open pages: ${pages.map((p) => p.url).join(", ") || "none"}`);
  return t;
}

async function cdp(run, kind = "main") {
  const t = await target(run, kind);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("could not open the DevTools socket"));
  });
  let id = 0;
  const waiting = new Map();
  let crashed = false;
  const failAll = (why) => {
    for (const w of waiting.values()) w.reject(new Error(why));
    waiting.clear();
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    // The socket of a window that crashed stays open and never answers.
    if (msg.method === "Inspector.targetCrashed") {
      crashed = true;
      failAll("the window crashed");
      return;
    }
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.error) w.reject(new Error(msg.error.message));
    else w.resolve(msg.result);
  };
  // A window that closes (quitting, or the confirm window after Enter) drops the socket.
  // Calls still waiting fail instead of hanging, which would let Node exit silently.
  ws.onclose = () => failAll("the window closed (DevTools socket dropped)");
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (crashed) return reject(new Error("the window crashed"));
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error("the window had already closed, so it did not get this"));
    const n = ++id;
    waiting.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await send("Inspector.enable"); // reports a crash
  return { id: t.id, send, evaluate, close: () => ws.close(), closed: () => crashed || ws.readyState !== WebSocket.OPEN };
}

// steps keeps one open connection per window here, so only the first step on a window connects.
let open = null;

async function withPage(run, kind, fn) {
  if (open) {
    let c = open.get(kind);
    // Asking for the open windows also gives the socket of a closed one the time to report it.
    if (!c || !(await openPages(run)).some((p) => p.id === c.id) || c.closed()) {
      c?.close();
      c = await cdp(run, kind);
      open.set(kind, c);
    }
    return fn(c);
  }
  const c = await cdp(run, kind);
  try {
    return await fn(c);
  } finally {
    c.close();
  }
}

// Page code that scrolls to the element that find gives and resolves with it once it has stopped
// moving, such as in a window that still opens or grows. Downy may put a new element in its place
// meanwhile, as when a queued download starts, so it looks again each time.
// It gives up after 1.5 s, since something may move for good, and the check of what lies there decides.
const SETTLE = `const settle = async (find) => {
  const moving = (el) => document.getAnimations().some((a) => a.playState === "running" && a.effect?.getComputedTiming().endTime !== Infinity && a.effect.target?.contains(el));
  let el = null;
  let last = "";
  for (let same = 0, gone = 0, i = 0; same < 4 && gone < 10 && i < 75; i++) {
    if (i) await new Promise((r) => setTimeout(r, 20));
    const now = find();
    if (now && now !== el) now.scrollIntoView({ block: "center", inline: "center" });
    const place = now ? JSON.stringify(now.getBoundingClientRect()) : "";
    same = now && now === el && place === last && !moving(now) ? same + 1 : 0;
    gone = now ? 0 : gone + 1;
    el = now;
    last = place;
  }
  return el;
};
`;

// Moves the mouse onto the centre of the element that find (page code) gives, and fails when a click
// there would hit something else. The mouse goes first, since row buttons only take clicks on hover.
async function hover(c, sel, find, box) {
  await c.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
  const over = await c.evaluate(`(async () => {
    const covered = () => {
      const el = ${find};
      if (!el) return "nothing, it is gone";
      const hit = document.elementFromPoint(${box.x}, ${box.y});
      return hit && (el.contains(hit) || hit.closest("label")?.control === el) ? "" : hit ? hit.tagName.toLowerCase() + (hit.id ? "#" + hit.id : "") : "nothing";
    };
    for (let i = 0; i < 25 && covered(); i++) await new Promise((r) => setTimeout(r, 20));
    return covered();
  })()`);
  if (over) throw new Error(`${sel} is covered by ${over}`);
}

// Measures the element with measure and moves the mouse onto it. When something else lies there, the
// element may have moved since, as the link box does when its hint shows, so it measures again.
async function aim(c, sel, find, measure) {
  for (let tries = 3; ; tries--) {
    const box = await measure();
    try {
      await hover(c, sel, find, box);
      return box;
    } catch (e) {
      if (tries === 1 || !/ is covered by /.test(e.message)) throw e;
    }
  }
}

// What closes the confirm window or the countdown when it is clicked, and the keys that do.
const CLOSERS = "#go, #schedule, #cancel, #close, #gClose, .rm";
const CLOSING_KEYS = ["Enter", "Escape"];

// Runs fn, an input that may close the confirm window or the countdown. The socket can drop before
// the answer arrives. The window got the input, so that is success, as long as Downy itself lives on.
// It returns once the window is gone or clearly stays, so the next command can't meet the old one.
async function mayClose(run, c, fn) {
  // Both windows disable their button while Downy works on the answer.
  const busy = () => c.evaluate('!!document.querySelector("#go:disabled, #cancel:disabled")');
  const wasBusy = await busy();
  await fn().catch((e) => {
    if (!/socket dropped/.test(e.message)) throw e;
  });
  const start = Date.now();
  while ((await openPages(run).catch(() => [])).some((p) => p.id === c.id)) {
    // Asked even when it can't change the wait, since it also fails when the window crashed.
    const isBusy = await busy().catch((e) => {
      if (/crashed/.test(e.message)) throw e;
      return true; // it is closing
    });
    if (Date.now() - start > (isBusy && !wasBusy ? 10000 : 500)) return;
    await sleep(20);
  }
  await sleep(300); // a crash takes the process down a moment after its windows
  const ok = alive(run.pid) && await withPage(run, "main", (m) => m.evaluate("downy.state().then((r) => r.ok)")).catch(() => false);
  if (!ok) throw new Error("Downy stopped answering after this");
}

// After any other input the confirm window and the countdown must stay. Downy closes a window a moment
// after the input was answered, so this looks again after 150 ms.
async function mustStay(run, c) {
  await sleep(150);
  if (!(await openPages(run)).some((p) => p.id === c.id)) throw new Error("the window closed after this");
  await c.evaluate("1"); // fails when the window crashed
}

// Clicks the centre of the element with real mouse events, like a user.
// With text, the element is the first match of sel whose trimmed text equals it, for buttons
// that have no id or aria-label, such as "Clear from list".
async function click(run, sel, kind, text) {
  const want = JSON.stringify(text ?? null);
  const find = `[...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => ${want} === null || e.textContent.trim() === ${want})`;
  await withPage(run, kind, async (c) => {
    const box = await aim(c, sel, find, async () => {
      const box = await c.evaluate(`(async () => {
        ${SETTLE}
        const find = () => ${find};
        // The step before may have only just caused it, so it gets a second to appear.
        for (let i = 0; i < 50 && !find()?.getClientRects().length; i++) await new Promise((r) => setTimeout(r, 20));
        const el = await settle(find);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const hidden = r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === "hidden";
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, hidden, disabled: !!el.disabled, closer: !!el.closest(${JSON.stringify(CLOSERS)}) };
      })()`);
      if (!box) throw new Error(`nothing matches ${sel}${text ? ` with text "${text}"` : ""}`);
      if (box.hidden) throw new Error(`${sel} is not visible`);
      if (box.disabled) throw new Error(`${sel} is disabled`);
      return box;
    });
    const at = { x: box.x, y: box.y, button: "left", clickCount: 1 };
    await c.send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
    const release = () => c.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
    if (kind !== "main" && box.closer) await mayClose(run, c, release);
    else {
      await release();
      if (kind !== "main") await mustStay(run, c);
    }
  });
}

// Presses the left button on the centre of the element, moves the mouse by dx and dy in steps
// with real mouse events, and lets go, like a user dragging a handle. With mid, a screenshot named
// mid is taken while the button is still down, to catch what shows only during a drag.
async function drag(run, sel, kind, { dx, dy, steps, mid }) {
  let file = null;
  await withPage(run, kind, async (c) => {
    const box = await aim(c, sel, `document.querySelector(${JSON.stringify(sel)})`, async () => {
      const box = await c.evaluate(`(async () => {
        ${SETTLE}
        const el = await settle(() => document.querySelector(${JSON.stringify(sel)}));
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, hidden: r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === "hidden" };
      })()`);
      if (!box) throw new Error(`nothing matches ${sel}`);
      if (box.hidden) throw new Error(`${sel} is not visible`);
      return box;
    });
    const pause = () => new Promise((r) => setTimeout(r, 16));
    await c.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", buttons: 1, clickCount: 1 });
    let at = { x: box.x, y: box.y };
    for (let i = 1; i <= steps; i++) {
      at = { x: box.x + (dx * i) / steps, y: box.y + (dy * i) / steps };
      await c.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at, button: "left", buttons: 1 });
      await pause();
    }
    if (mid) {
      await new Promise((r) => setTimeout(r, 300)); // storyboard frames load while the button is down
      const dir = path.join(run.dir, "evidence");
      const n = fs.readdirSync(dir).filter((f) => f.endsWith(".png")).length + 1;
      file = path.join(dir, `${String(n).padStart(2, "0")}-${mid.replace(/[^\w.-]+/g, "_")}.png`);
      const r = await c.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    }
    await c.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at, button: "left", buttons: 0, clickCount: 1 });
    if (kind !== "main") await mustStay(run, c);
  });
  return file;
}

const KEYS = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  // Digits and A, P fill a time field one part at a time, as typing into it does.
  ...Object.fromEntries([..."0123456789"].map((d) => [d, { key: d, code: `Digit${d}`, windowsVirtualKeyCode: 48 + Number(d), text: d }])),
  A: { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, text: "a" },
  P: { key: "p", code: "KeyP", windowsVirtualKeyCode: 80, text: "p" },
};
const MODIFIERS = { Alt: 1, Ctrl: 2, Shift: 8 };

// name is a key from KEYS, optionally after modifiers, such as Shift+ArrowRight. The key goes to
// whatever has the focus, so focus the element first, for example by clicking it.
async function key(run, name, kind) {
  const parts = name.split("+");
  const last = parts.pop();
  const k = KEYS[last] || (/^[a-z]$/i.test(last) && { key: last.toLowerCase(), code: `Key${last.toUpperCase()}`, windowsVirtualKeyCode: last.toUpperCase().charCodeAt(0) });
  if (!k || !parts.every((m) => MODIFIERS[m])) throw new Error(`unknown key ${name}. Known: ${Object.keys(KEYS).join(", ")} or a letter, after ${Object.keys(MODIFIERS).join("+, ")}+`);
  const modifiers = parts.reduce((n, m) => n | MODIFIERS[m], 0);
  const closes = kind !== "main" && CLOSING_KEYS.includes(last);
  // Ctrl+A is a shortcut, not a typed "a".
  const text = last.length === 1 && modifiers & (MODIFIERS.Ctrl | MODIFIERS.Alt) ? undefined : k.text;
  await withPage(run, kind, async (c) => {
    const press = async () => {
      await c.send("Input.dispatchKeyEvent", { type: "keyDown", ...k, text, modifiers });
      if (closes && c.closed()) return; // the key closed it on the way down, and mayClose finds a crash
      await c.send("Input.dispatchKeyEvent", { type: "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode, modifiers });
    };
    if (closes) return mayClose(run, c, press);
    await press();
    if (kind !== "main") await mustStay(run, c);
  });
}

async function shot(run, name, kind) {
  const dir = path.join(run.dir, "evidence");
  const n = fs.readdirSync(dir).filter((f) => f.endsWith(".png")).length + 1;
  const file = path.join(dir, `${String(n).padStart(2, "0")}-${name.replace(/[^\w.-]+/g, "_")}.png`);
  await withPage(run, kind, async (c) => {
    const r = await c.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
  });
  return file;
}

// ------------------------------------------------------------------ file server

// Deterministic bytes, so served.json can name each file's sha256 before any download.
// AES in counter mode over zeros gives random-looking bytes that never repeat, in milliseconds.
function bytesFor(name, size) {
  const key = crypto.createHash("sha256").update(name).digest();
  return crypto.createCipheriv("aes-256-ctr", key, Buffer.alloc(16)).update(Buffer.alloc(size));
}

// A small ZIP archive for picking files out of it: deflated and stored entries in nested folders,
// all under one folder named like the archive, and a 4 MB entry that a pick of the others must
// never fetch. Built the same way every run, so served.json can name each entry's sha256.
const ZIP_ENTRIES = [
  ["Sample/readme.txt", Buffer.from("Hello from the sample archive.\n".repeat(60)), 8],
  ["Sample/docs/guide.md", Buffer.from("# Guide\n" + "A line of the guide.\n".repeat(300)), 8],
  ["Sample/docs/notes.txt", Buffer.from("notes\n".repeat(500)), 0],
  ["Sample/big.bin", null, 0],
  ["Sample/data.json", Buffer.from(JSON.stringify({ n: [...Array(1500).keys()] })), 8],
];

function zipOf(entries) {
  const locals = [];
  const central = [];
  let off = 0;
  for (const [name, data, method] of entries) {
    const n = Buffer.from(name);
    const packed = method === 8 ? zlib.deflateRawSync(data, { level: 9 }) : data;
    const crc = zlib.crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(method, 8);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(n.length, 26);
    locals.push(head, n, packed);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(packed.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(off, 42);
    central.push(c, n);
    off += 30 + n.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

const SERVED = {
  "/file/small.bin": { size: 3 * 1024 * 1024, ranges: true, note: "3 MB, Range support, full speed" },
  "/file/slow.bin": { size: 48 * 1024 * 1024, ranges: true, rate: 128 * 1024, note: "48 MB, Range support, 128 KB/s per connection (about 1 MB/s with 8 connections)" },
  "/file/norange.bin": { size: 2 * 1024 * 1024, ranges: false, note: "2 MB, ignores Range like a simple server" },
  "/file/slow-norange.bin": { size: 8 * 1024 * 1024, ranges: false, rate: 256 * 1024, note: "8 MB, ignores Range, 256 KB/s, for pausing a download that can't resume" },
  // A link that answers with HTML, like a sign-in page. The name must not end in .html:
  // Downy downloads an .html link on purpose, since the user asked for that page.
  "/login": { body: "<!doctype html><title>Sign in</title><p>A web page, not a file.", type: "text/html", note: "a web page with no .html name, which Downy must refuse" },
  "/file/Sample.zip": { zip: true, ranges: true, type: "application/zip", note: "a ZIP of 5 files in Sample/ (one is 4 MB), Range support, for Choose files" },
  "/page.html": { body: "<!doctype html><title>Saved page</title><p>An .html file.", type: "text/html", note: "an .html link, which Downy downloads as a file" },
};

async function serve(dir) {
  const files = {};
  const manifest = [];
  for (const [p, f] of Object.entries(SERVED)) {
    const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
    let body;
    if (f.zip) {
      const entries = ZIP_ENTRIES.map(([name, data, method]) => [name, data || bytesFor(name, 4 * 1024 * 1024), method]);
      body = zipOf(entries);
      for (const [name, data] of entries) manifest.push({ path: `${p}!/${name}`, name: path.basename(name), size: data.length, sha256: sha(data), note: `entry of ${path.basename(p)}` });
    } else body = f.body ? Buffer.from(f.body) : bytesFor(p, f.size);
    files[p] = { ...f, body };
    manifest.push({ path: p, name: path.basename(p), size: body.length, sha256: sha(body), note: f.note });
  }
  const logFile = path.join(dir, "evidence", "server-log.jsonl");
  const server = http.createServer((req, res) => {
    const p = req.url.split("?")[0];
    const file = files[p];
    const entry = { at: new Date().toISOString(), method: req.method, path: p, range: req.headers.range || null, ua: req.headers["user-agent"] || null };
    const done = (status, extra = {}) => fs.appendFileSync(logFile, JSON.stringify({ ...entry, status, ...extra }) + "\n");
    if (!file) {
      res.writeHead(404);
      res.end();
      return done(404);
    }
    const headers = { "Content-Type": file.type || "application/octet-stream", "Accept-Ranges": file.ranges ? "bytes" : "none" };
    let start = 0;
    let end = file.body.length - 1;
    let status = 200;
    const m = file.ranges && /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
    if (m) {
      start = Number(m[1]);
      end = Math.min(m[2] ? Number(m[2]) : end, end);
      status = 206;
      headers["Content-Range"] = `bytes ${start}-${end}/${file.body.length}`;
    }
    headers["Content-Length"] = end - start + 1;
    res.writeHead(status, headers);
    done(status, { bytes: end - start + 1 });
    if (req.method === "HEAD") return res.end();
    const slice = file.body.subarray(start, end + 1);
    if (!file.rate) return res.end(slice);
    // Throttled: 16 KB every (16 KB / rate) seconds, so a download stays running long enough to pause.
    const CHUNK = 16 * 1024;
    let off = 0;
    const timer = setInterval(() => {
      if (res.destroyed) return clearInterval(timer);
      res.write(slice.subarray(off, off + CHUNK));
      off += CHUNK;
      if (off >= slice.length) {
        clearInterval(timer);
        res.end();
      }
    }, (CHUNK / file.rate) * 1000);
    res.on("close", () => clearInterval(timer));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  fs.writeFileSync(path.join(dir, "evidence", "served.json"), JSON.stringify({ base: `http://127.0.0.1:${port}`, files: manifest }, null, 2));
  const portFile = path.join(dir, "server.port");
  fs.writeFileSync(portFile + ".tmp", String(port));
  fs.renameSync(portFile + ".tmp", portFile); // launch reads it as soon as it exists
}

// ------------------------------------------------------------------ launch / doctor / cleanup

async function launch() {
  const fresh = has("--fresh");
  const history = flag("--history");
  const id = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  const dir = path.join(VERIFY, `run-${id}`);
  for (const sub of ["data", "downloads", "evidence"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  fs.writeFileSync(CURRENT, dir);
  const data = path.join(dir, "data");
  const downloads = path.join(dir, "downloads");

  // Seed: skip the welcome screen and point downloads into this run. --fresh leaves the
  // data folder empty so the welcome flow can be driven, and sets nothing.
  if (!fresh) {
    fs.writeFileSync(path.join(data, "settings.json"), JSON.stringify({
      downloadDir: downloads, onboarded: true, extensionSetup: true,
      notify: false, // no Windows toasts on the user's desktop
      closeToTray: false, // closing the window quits, so cleanup can quit gracefully
    }, null, 2));
  }

  if (history) fs.copyFileSync(path.resolve(history), path.join(data, "downloads.json"));

  // The file server outlives this command, so it runs as its own detached process.
  const srv = spawn(process.execPath, [fileURLToPath(import.meta.url), "__serve", dir], { detached: true, stdio: "ignore", windowsHide: true });
  srv.unref();
  for (let i = 0; i < 400 && !fs.existsSync(path.join(dir, "server.port")); i++) await sleep(25);
  if (!fs.existsSync(path.join(dir, "server.port"))) die("the file server did not start");
  const serverPort = Number(fs.readFileSync(path.join(dir, "server.port"), "utf8"));

  const apiPort = await freePort();
  const cdpPort = await freePort();
  const run = { id, fresh, serverPid: srv.pid, apiPort, cdpPort, serverPort, data, downloads, started: new Date().toISOString() };
  run.pid = startApp(dir, run);
  writeRun(dir, run);
  const r = { dir, ...run };
  log(r, `launch pid=${run.pid} api=${apiPort} cdp=${cdpPort} files=http://127.0.0.1:${serverPort}${fresh ? " fresh" : ""}`);
  await waitReady(r);
}

// Sleep and shut down from the download schedule only write a line to evidence/power.log.
// clock.cjs lets the clock command move the schedule's clock, which it reads from the file clock.
function startApp(dir, run) {
  const electron = createRequire(path.join(APP, "package.json"))("electron");
  const out = fs.openSync(path.join(dir, "evidence", "app.log"), "a");
  const env = { ...process.env, DOWNY_USER_DATA: run.data, DOWNY_PORT: String(run.apiPort), DOWNY_FAKE_POWER: path.join(dir, "evidence", "power.log"), DOWNY_VERIFY_CLOCK: path.join(dir, "clock") };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, ["--require", path.join(HERE, "clock.cjs"), ".", `--remote-debugging-port=${run.cdpPort}`], { cwd: APP, env, detached: true, stdio: ["ignore", out, out] });
  child.unref();
  return child.pid;
}

async function closeApp(run) {
  // Graceful first: with closeToTray off, closing the window quits through before-quit,
  // which saves running downloads as paused.
  try {
    await withPage(run, "main", (c) => c.evaluate(`downy.setSettings({ closeToTray: false }).then(() => downy.windowAction("close"))`));
    return "asked the window to close";
  } catch (e) {
    // Closing usually drops the socket before the answer arrives, which is success here.
    return /socket dropped/.test(e.message) ? "asked the window to close" : `could not close the window: ${e.message}`;
  } finally {
    for (let i = 0; i < 200 && alive(run.pid); i++) await sleep(50);
  }
}

// Moves the schedule's clock forward to the next HH:MM:00, counted from where it stands now.
function clock(to) {
  const run = readRun();
  const file = path.join(run.dir, "clock");
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(to || "");
  if (!m) throw new Error("usage: clock <HH:MM>, with HH from 00 to 23");
  if (!fs.existsSync(file)) throw new Error("the scheduler did not take the clock from clock.cjs");
  const now = new Date(Date.now() + Number(fs.readFileSync(file, "utf8")));
  const on = (day) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, Number(m[1]), Number(m[2]));
  const next = on(0) > now ? on(0) : on(1);
  fs.writeFileSync(file, String(next.getTime() - Date.now()));
  log(run, `clock ${to}`);
  return `the schedule's clock shows ${next.toLocaleString()}`;
}

async function restart() {
  const run = readRun();
  if (alive(run.pid)) log(run, `restart: ${await closeApp(run)}`);
  if (alive(run.pid)) die(`Downy pid ${run.pid} did not quit. Run cleanup.`);
  const { dir, ...saved } = run;
  saved.pid = startApp(dir, saved);
  writeRun(dir, saved);
  log(run, `restart pid=${saved.pid}`);
  await waitReady({ dir, ...saved });
}

// Ready means usable: the window ran init() (downy.state() answers and the tabs exist)
// and the local API answers. A DevTools port alone is not enough.
async function waitReady(r) {
  const { dir, pid, apiPort, cdpPort, serverPort } = r;
  const deadline = Date.now() + 60000;
  let last = "";
  while (Date.now() < deadline) {
    if (!alive(pid)) die(`Downy exited during start. See ${path.join(dir, "evidence", "app.log")}`);
    try {
      const ok = await withPage(r, "main", (c) => c.evaluate(`(async () => {
        if (!window.downy || document.querySelectorAll("#tabs .tab").length !== 3) return false;
        const s = await downy.state();
        return s.ok;
      })()`));
      const api = await get(`http://127.0.0.1:${apiPort}/`);
      if (ok && api.status === 200 && api.body.includes("Downy is running")) {
        console.log(`READY run=${dir}`);
        console.log(`  pid ${pid}, API http://127.0.0.1:${apiPort}, DevTools ${cdpPort}, files http://127.0.0.1:${serverPort}`);
        console.log(`  evidence ${path.join(dir, "evidence")}`);
        return;
      }
      last = `window ready=${ok}, API status=${api.status}`;
    } catch (e) {
      last = e.message;
    }
    await sleep(100);
  }
  die(`Downy did not become usable in 60 s (${last}). Run cleanup.`);
}

async function doctor() {
  const run = readRun();
  let bad = 0;
  const check = (ok, what, detail = "") => {
    if (!ok) bad++;
    console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
  };
  check(alive(run.pid), "Downy process is running", `pid ${run.pid}`);
  check(alive(run.serverPid), "file server process is running", `pid ${run.serverPid}`);
  check(run.apiPort !== 9614, "API port is not the installed Downy's 9614", String(run.apiPort));
  try {
    const t = await target(run, "main");
    const want = pathToFileURL(path.join(APP, "src", "renderer", "index.html")).href.toLowerCase();
    check(decodeURIComponent(t.url).toLowerCase() === decodeURIComponent(want), "window runs this checkout's renderer", t.url);
    const s = await withPage(run, "main", (c) => c.evaluate(`downy.state().then((r) => r.ok && { dir: r.data.settings.downloadDir, onboarded: r.data.settings.onboarded, n: r.data.downloads.length, tools: r.data.tools, version: document.getElementById("appVersion")?.textContent || "" })`));
    check(!!s, "window answers downy.state()");
    if (s) {
      check(path.resolve(s.dir) === path.resolve(run.downloads) || run.fresh, "download folder is this run's downloads folder", s.dir);
      const pkg = JSON.parse(fs.readFileSync(path.join(APP, "package.json"), "utf8"));
      check(!s.version || s.version.includes(pkg.version), "app version matches app/package.json", `${s.version || "(not shown yet)"} vs ${pkg.version}`);
      console.log(`info ${s.n} downloads in the list, tools: yt-dlp=${!!s.tools?.ytdlp} ffmpeg=${!!s.tools?.ffmpeg} js=${!!s.tools?.jsRuntime}`);
    }
  } catch (e) {
    check(false, "DevTools reaches the Downy window", e.message);
  }
  try {
    const api = await get(`http://127.0.0.1:${run.apiPort}/`);
    check(api.status === 200 && api.body.includes("Downy is running"), "local API answers on our port", String(api.status));
  } catch (e) {
    check(false, "local API answers on our port", e.message);
  }
  try {
    const f = await get(`http://127.0.0.1:${run.serverPort}/file/small.bin`, { method: "HEAD" });
    check(f.status === 200, "file server answers", String(f.status));
  } catch (e) {
    check(false, "file server answers", e.message);
  }
  console.log(bad ? `DOCTOR FAIL (${bad})` : "DOCTOR OK");
  process.exit(bad ? 1 : 0);
}

async function cleanup() {
  const run = readRun();
  const steps = [];
  if (alive(run.pid)) steps.push(await closeApp(run));
  if (alive(run.pid)) {
    // Only the process tree this run started, by PID. Never by image name: the user's own Downy may be running.
    try {
      execFileSync("taskkill", ["/PID", String(run.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {}
    steps.push(`force-killed pid ${run.pid} and its children`);
  } else steps.push(`Downy pid ${run.pid} exited`);
  if (alive(run.serverPid)) {
    try {
      process.kill(run.serverPid);
    } catch {}
    steps.push(`stopped file server pid ${run.serverPid}`);
  }
  for (let i = 0; i < 100 && (alive(run.pid) || alive(run.serverPid)); i++) await sleep(50);
  // Electron's child processes can hold files in data/ for a moment after the main one exits.
  for (const sub of ["data", "downloads"]) {
    const p = path.join(run.dir, sub);
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
        break;
      } catch {
        await sleep(500);
      }
    }
    steps.push(fs.existsSync(p) ? `could NOT delete ${p}` : `deleted ${sub}/`);
  }
  fs.rmSync(path.join(run.dir, "server.port"), { force: true });
  fs.rmSync(path.join(run.dir, "clock"), { force: true });
  let portFree = true;
  try {
    await get(`http://127.0.0.1:${run.apiPort}/`);
    portFree = false;
  } catch {}
  steps.push(portFree ? `port ${run.apiPort} is free` : `port ${run.apiPort} still answers`);
  run.cleaned = new Date().toISOString();
  const { dir, ...rest } = run;
  writeRun(dir, rest);
  log(run, `cleanup: ${steps.join("; ")}`);
  if (fs.existsSync(CURRENT) && fs.readFileSync(CURRENT, "utf8").trim() === dir) fs.rmSync(CURRENT);
  for (const s of steps) console.log(s);
  console.log(`evidence kept in ${path.join(dir, "evidence")}`);
  if (alive(run.pid) || !portFree) process.exit(1);
}

// ------------------------------------------------------------------ observation

async function state(save) {
  const run = readRun();
  const rows = await withPage(run, "main", (c) => c.evaluate(`downy.state().then((r) => r.data.downloads.map((d) => ({
    id: d.id, title: d.title, status: d.status, downloaded: d.downloaded, expected: d.expected,
    folder: d.folder, filepath: d.filepath, error: d.error, segments: (d.segments || []).length,
  })))`));
  if (save) fs.writeFileSync(path.join(run.dir, "evidence", `state-${save}.json`), JSON.stringify(rows, null, 2));
  return rows;
}

function files(save) {
  const run = readRun();
  const served = JSON.parse(fs.readFileSync(path.join(run.dir, "evidence", "served.json"), "utf8")).files;
  const out = [];
  const walk = (d) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else {
        const body = fs.readFileSync(full);
        const sha256 = crypto.createHash("sha256").update(body).digest("hex");
        const match = served.find((s) => s.sha256 === sha256);
        out.push({ path: path.relative(run.downloads, full), size: body.length, sha256, matches: match ? match.path : null });
      }
    }
  };
  walk(run.downloads);
  if (save) fs.writeFileSync(path.join(run.dir, "evidence", `files-${save}.json`), JSON.stringify(out, null, 2));
  return out;
}

async function api(method, given, json) {
  const run = readRun();
  // Written as api/file or /api/file. Git Bash may have turned /api/file into C:/Program Files/Git/api/file.
  const m = String(given).replace(/\\/g, "/").match(/(?:^|\/)(api\/.*)$/);
  if (!m) throw new Error(`${given} is not an api/... path`);
  const p = `/${m[1]}`;
  const token = fs.readFileSync(path.join(run.data, "api-token"), "utf8").trim();
  // The Origin the Chrome extension sends. Any chrome-extension:// id passes; the token is the real check.
  const headers = { "X-Downy-Token": token, Origin: "chrome-extension://downyverify", "Content-Type": "application/json" };
  const r = await get(`http://127.0.0.1:${run.apiPort}${p}`, { method, headers, body: json });
  log(run, `api ${method} ${p} ${json || ""} -> ${r.status}`);
  return r;
}

// ------------------------------------------------------------------ main

// Splits a line into words the way Bash does for plain words, '...' and "...".
function words(line) {
  const out = [];
  let word = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" || ch === '"') {
      word ??= "";
      for (i++; line[i] !== ch; i++) {
        if (i >= line.length) throw new Error(`a ${ch} is not closed`);
        if (ch === '"' && line[i] === "\\" && /["\\$`]/.test(line[i + 1] || "")) i++;
        word += line[i];
      }
    } else if (/\s/.test(ch)) {
      if (word !== null) out.push(word);
      word = null;
    } else word = (word ?? "") + ch;
  }
  if (word !== null) out.push(word);
  return out;
}

// Commands that act on one running Downy. launch, restart, cleanup and doctor start, stop or exit, so they stay outside.
const STEPS = new Set(["click", "type", "key", "drag", "eval", "wait", "shot", "state", "files", "api", "serverlog"]);

// Runs the lines in order in this one process and stops at the first that fails. Starting Node costs
// about 0.2 s, which is most of what a single command takes.
async function steps(file, ...more) {
  if (more.length || file?.startsWith("--")) die("steps takes one file or stdin. Put flags such as --target on the lines");
  const lines = fs.readFileSync(file ? path.resolve(file) : 0, "utf8").split(/\r?\n/);
  const todo = [];
  lines.forEach((line, i) => {
    if (!line.trim() || line.trim().startsWith("#")) return;
    try {
      const args = words(line);
      if (!STEPS.has(args[0])) throw new Error(`${args[0]} can't run inside steps. Known: ${[...STEPS].join(", ")}`);
      todo.push({ n: i + 1, line: line.trim(), args });
    } catch (e) {
      die(`line ${i + 1}: ${e.message}. Nothing ran.`);
    }
  });
  if (!todo.length) die("steps got no lines");
  open = new Map();
  for (const s of todo) {
    at = `line ${s.n} (${s.line}): `;
    argv = s.args;
    cmd = argv[0];
    await main();
  }
  at = "";
  for (const c of open.values()) c.close();
  console.log(`${todo.length} steps ok`);
}

async function main() {
  const kind = flag("--target") || "main";
  switch (cmd) {
    case "launch": return launch();
    case "__serve": return serve(argv[1]);
    case "doctor": return doctor();
    case "clock": return console.log(clock(argv[1]));
    case "cleanup": return cleanup();
    case "restart": return restart();
    case "steps": return steps(...process.argv.slice(3));
    case "click": {
      const run = readRun();
      const text = flag("--text");
      await click(run, argv[1], kind, text);
      log(run, `click ${kind} ${argv[1]}${text === undefined ? "" : ` "${text}"`}`);
      return console.log(`clicked ${argv[1]}`);
    }
    case "type": {
      const run = readRun();
      const replace = has("--replace");
      await click(run, argv[1], kind);
      await withPage(run, kind, async (c) => {
        if (replace) {
          // Ctrl+A, as a user selects the old text before typing over it.
          const a = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 };
          await c.send("Input.dispatchKeyEvent", { type: "keyDown", ...a, commands: ["selectAll"] });
          await c.send("Input.dispatchKeyEvent", { type: "keyUp", ...a });
        }
        await c.send("Input.insertText", { text: argv[2] });
      });
      log(run, `type${replace ? " --replace" : ""} ${kind} ${argv[1]} ${JSON.stringify(argv[2])}`);
      return console.log(`typed into ${argv[1]}`);
    }
    case "drag": {
      const run = readRun();
      const dy = Number(flag("--dy") ?? 0);
      const steps = Number(flag("--steps") ?? 12);
      const mid = flag("--shot");
      const dx = Number(argv[2]);
      if (!argv[1] || !Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isInteger(steps) || steps < 1) {
        throw new Error("usage: drag <css> <dx> [--dy n] [--steps n] [--shot name], with at least 1 step");
      }
      const file = await drag(run, argv[1], kind, { dx, dy, steps, mid });
      log(run, `drag ${kind} ${argv[1]} by ${dx},${dy}${file ? ` shot ${file}` : ""}`);
      return console.log(`dragged ${argv[1]} by ${dx},${dy}${file ? `\n${file}` : ""}`);
    }
    case "key": {
      const run = readRun();
      await key(run, argv[1], kind);
      log(run, `key ${kind} ${argv[1]}`);
      return console.log(`pressed ${argv[1]}`);
    }
    case "eval": {
      const run = readRun();
      const v = await withPage(run, kind, (c) => c.evaluate(argv[1]));
      return console.log(JSON.stringify(v, null, 2));
    }
    case "wait": {
      const run = readRun();
      const timeout = Number(flag("--timeout") || 30000);
      const deadline = Date.now() + timeout;
      let v;
      while (Date.now() < deadline) {
        try {
          v = await withPage(run, kind, (c) => c.evaluate(argv[1]));
          if (v) {
            log(run, `wait ok ${argv[1]}`);
            return console.log(JSON.stringify(v, null, 2));
          }
        } catch (e) {
          if (/the window crashed/.test(e.message)) throw e; // it never comes back
          v = e.message;
        }
        await sleep(50);
      }
      log(run, `wait TIMEOUT ${argv[1]}`);
      return die(`timed out after ${timeout} ms waiting for ${argv[1]} (last: ${JSON.stringify(v)})`);
    }
    case "shot": {
      const run = readRun();
      const file = await shot(run, argv[1] || "screen", kind);
      log(run, `shot ${file}`);
      return console.log(file);
    }
    case "state": {
      const save = flag("--save");
      return console.log(JSON.stringify(await state(save), null, 2));
    }
    case "files": {
      const save = flag("--save");
      return console.log(JSON.stringify(files(save), null, 2));
    }
    case "api": {
      const r = await api(argv[1].toUpperCase(), argv[2], argv[3]);
      return console.log(`${r.status} ${r.body}`);
    }
    case "serverlog": {
      const run = readRun();
      const f = path.join(run.dir, "evidence", "server-log.jsonl");
      const rows = fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
      // One request per line: time method path range status bytes.
      // Matched by file name: Git Bash rewrites an argument like /file/slow.bin into a Windows path.
      const name = argv[1] && path.basename(argv[1].replace(/\\/g, "/"));
      for (const r of name ? rows.filter((x) => path.posix.basename(x.path) === name) : rows) console.log(`${r.at} ${r.method} ${r.path} ${r.range || "-"} ${r.status} ${r.bytes ?? "-"}`);
      return;
    }
    default:
      {
        const lines = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split(/\r?\n/).slice(1);
        console.log(lines.slice(0, lines.findIndex((l) => !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
      }
      process.exit(cmd ? 1 : 0);
  }
}

main().catch((e) => die(e.message));
