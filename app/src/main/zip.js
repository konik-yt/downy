// Picking files out of a ZIP archive on a web server without downloading all of it.
//
// A ZIP keeps its table of contents (the central directory) at the end of the file and
// says where each entry starts. With Range requests Downy reads the directory, then fetches
// only the byte spans of the chosen entries and unpacks them from those spans.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { Readable, Transform } = require("stream");
const { pipeline } = require("stream/promises");

const SIG = { end: 0x06054b50, end64: 0x06064b50, locator64: 0x07064b50, central: 0x02014b50, local: 0x04034b50 };
const END_SIG = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const EMPTY_BUF = Buffer.alloc(0);
const END_SIZE = 22;
const MAX_COMMENT = 0xffff;
const MAX_DIRECTORY = 64 * 1024 * 1024;
// Fetching a gap this small between two chosen entries beats making more requests.
const MERGE_GAP = 1024 * 1024;
const DIRECT_MAX = 512 * 1024; // entries up to this size unpack directly without stream pipeline overhead
const EXTRACT_CONCURRENCY = 16;
const READ_TIMEOUT = 10000;
const FLAG_ENCRYPTED = 0x1;
const FLAG_UTF8 = 0x800;
const STORED = 0;
const DEFLATE = 8;

const damaged = () => new Error("The ZIP archive is damaged");

function inflateRawAsync(buf, maxOutputLength) {
  return new Promise((resolve, reject) => {
    zlib.inflateRaw(buf, { maxOutputLength }, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

// ---------------------------------------------------------------- names

// The upper half of code page 437, which ZIP tools used for names before UTF-8.
const CP437 =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
const looseUtf8 = new TextDecoder("utf-8");

function isAscii(bytes) {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] >= 0x80) return false;
  }
  return true;
}

function decodeName(bytes, utf8) {
  if (utf8) return Buffer.isBuffer(bytes) ? bytes.toString("utf8") : looseUtf8.decode(bytes);
  if (isAscii(bytes)) return Buffer.isBuffer(bytes) ? bytes.toString("latin1") : strictUtf8.decode(bytes);
  try {
    return strictUtf8.decode(bytes);
  } catch {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      out += b < 0x80 ? String.fromCharCode(b) : CP437[b - 0x80];
    }
    return out;
  }
}

// ------------------------------------------------------------ directory

// The end of central directory record sits in the last 22 bytes plus a comment of up to 64 KB. The
// comment can hold the signature too, so the record whose comment ends with the file wins. Without
// one, the last record that fits does, since some archives have stray bytes after them.
function findEnd(tail) {
  let at = tail.length - END_SIZE;
  let fits = -1;
  while (at >= 0) {
    at = tail.lastIndexOf(END_SIG, at);
    if (at < 0) break;
    const end = at + END_SIZE + tail.readUInt16LE(at + 20);
    if (end === tail.length) return at;
    if (end < tail.length && fits < 0) fits = at;
    at--;
  }
  return fits;
}

// The ZIP64 extra field holds the real sizes and offset for each value the record set to all ones.
function readZip64Extra(extra, entry) {
  for (let p = 0; p + 4 <= extra.length; ) {
    const id = extra.readUInt16LE(p);
    const len = extra.readUInt16LE(p + 2);
    const end = p + 4 + len;
    if (end > extra.length) break;
    if (id === 0x0001) {
      let q = p + 4;
      const next = () => {
        if (q + 8 > end) throw damaged();
        const v = Number(extra.readBigUInt64LE(q));
        q += 8;
        return v;
      };
      if (entry.size === 0xffffffff) entry.size = next();
      if (entry.csize === 0xffffffff) entry.csize = next();
      if (entry.offset === 0xffffffff) entry.offset = next();
      return;
    }
    p = end;
  }
}

function parseCentral(cd, count, cdOffset) {
  if (count > cd.length / 46) throw damaged();
  const entries = new Array(count);
  let p = 0;
  for (let index = 0; index < count; index++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG.central) throw damaged();
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > cd.length) throw damaged();
    if (onOtherDisk(cd.readUInt16LE(p + 34))) throw new Error("ZIP archives split over several files are not supported");
    const name = decodeName(cd.subarray(p + 46, p + 46 + nameLen), flags & FLAG_UTF8);
    const lastCh = name.length ? name.charCodeAt(name.length - 1) : 0;
    const entry = {
      index,
      name,
      size: cd.readUInt32LE(p + 24),
      csize: cd.readUInt32LE(p + 20),
      offset: cd.readUInt32LE(p + 42),
      method,
      crc: cd.readUInt32LE(p + 16),
      flags,
      dir: lastCh === 47 || lastCh === 92,
      supported: !(flags & FLAG_ENCRYPTED) && (method === STORED || method === DEFLATE),
    };
    if (extraLen) readZip64Extra(cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen), entry);
    if (entry.offset + 30 > cdOffset) throw damaged();
    entries[index] = entry;
    p = next;
  }
  return entries;
}

// All ones means that a ZIP64 record holds the real number.
const onOtherDisk = (disk) => disk !== 0 && disk !== 0xffff;

// read(start, length) returns those bytes of the archive. Returns the Directory:
// { entries, cdOffset, cdSize }.
async function directoryOf(read, size) {
  if (size < END_SIZE) throw new Error("This is not a ZIP archive");
  const tailStart = Math.max(0, size - MAX_COMMENT - END_SIZE);
  const tail = await read(tailStart, size - tailStart);
  const from = (start, len) => (start >= tailStart && start + len <= size ? tail.subarray(start - tailStart, start - tailStart + len) : read(start, len));

  const at = findEnd(tail);
  if (at < 0) throw new Error("This is not a ZIP archive");
  if (onOtherDisk(tail.readUInt16LE(at + 4)) || onOtherDisk(tail.readUInt16LE(at + 6))) throw new Error("ZIP archives split over several files are not supported");
  let count = tail.readUInt16LE(at + 10);
  let cdSize = tail.readUInt32LE(at + 12);
  let cdOffset = tail.readUInt32LE(at + 16);
  let cdEnd = tailStart + at;

  if (cdEnd >= 20) {
    const loc = await from(cdEnd - 20, 20);
    if (loc.readUInt32LE(0) === SIG.locator64) {
      if (loc.readUInt32LE(4) !== 0 || loc.readUInt32LE(16) > 1) throw new Error("ZIP archives split over several files are not supported");
      const recAt = Number(loc.readBigUInt64LE(8));
      if (recAt + 56 > cdEnd - 20) throw damaged();
      const rec = await from(recAt, 56);
      if (rec.readUInt32LE(0) !== SIG.end64) throw damaged();
      if (rec.readUInt32LE(16) !== 0 || rec.readUInt32LE(20) !== 0) throw new Error("ZIP archives split over several files are not supported");
      count = Number(rec.readBigUInt64LE(32));
      cdSize = Number(rec.readBigUInt64LE(40));
      cdOffset = Number(rec.readBigUInt64LE(48));
      cdEnd = recAt;
    }
  }
  // Data in front of the archive, as in a self-extracting program, would shift every offset.
  if (cdOffset + cdSize !== cdEnd) throw damaged();
  if (cdSize > MAX_DIRECTORY) throw new Error("This ZIP archive lists too many files");
  const cd = cdSize ? await from(cdOffset, cdSize) : Buffer.alloc(0);
  return { entries: parseCentral(cd, count, cdOffset), cdOffset, cdSize };
}

async function fetchRange(st, start, len, signal) {
  const headers = { ...st.headers, Range: `bytes=${start}-${start + len - 1}` };
  delete headers["Accept-Encoding"];
  const res = await fetch(st.url, { headers, signal });
  if (res.status !== 206 || Number(/bytes (\d+)-/.exec(res.headers.get("content-range") || "")?.[1]) !== start) {
    res.body?.cancel().catch(() => {});
    throw new Error(`The server answered ${res.status} to a range request`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== len) throw new Error("The server sent the wrong part of the archive");
  return buf;
}

// Reads the directory of the remote archive a stream points at. The stream must have its size.
function readDirectory(st, signal) {
  return directoryOf((start, len) => fetchRange(st, start, len, signal), st.size);
}

// --------------------------------------------------------------- choosing

// Runs of the archive to download: { offset, size }. Each entry's span runs from its local
// header to the next entry, so it holds the data and any data descriptor after it.
function planRuns(directory, chosen) {
  const starts = [...new Set(directory.entries.map((e) => e.offset)), directory.cdOffset].sort((a, b) => a - b);
  const endOf = new Map(starts.slice(0, -1).map((s, k) => [s, starts[k + 1]]));
  const spans = [...new Set(chosen.map((e) => e.offset))].sort((a, b) => a - b).map((s) => ({ start: s, end: endOf.get(s) }));
  const runs = [];
  for (const s of spans) {
    const last = runs[runs.length - 1];
    if (last && s.start - last.end < MERGE_GAP) last.end = Math.max(last.end, s.end);
    else runs.push({ ...s });
  }
  return runs.map((r) => ({ offset: r.start, size: r.end - r.start }));
}

const isZipDraft = (draft, mime) =>
  draft.ext === "zip" || /^application\/(x-)?zip(-compressed)?$/i.test(mime || draft.mime || "");

// The directory of a file draft that is a ZIP archive on a server that answers Range
// requests, or null. Any failure leaves the download as a plain whole file.
async function readZip(draft, mime) {
  const st = draft.streams[0];
  if (!isZipDraft(draft, mime) || !st.ranges || !st.size) return null;
  try {
    const stream = draft.cookies ? { ...st, headers: { ...st.headers, Cookie: draft.cookies } } : st;
    const directory = await readDirectory(stream, AbortSignal.timeout(READ_TIMEOUT));
    return directory.entries.filter((e) => !e.dir).length > 1 ? directory : null;
  } catch {
    return null;
  }
}

function whyNot(e) {
  if (e.flags & FLAG_ENCRYPTED) return "Encrypted";
  if (!e.supported) return "Packed in a way Downy can't open";
  return "";
}

// What a window shows of a directory: the files, by their index in the directory.
function zipView(directory) {
  return directory.entries.filter((e) => !e.dir).map((e) => ({ i: e.index, name: e.name, size: e.size, why: whyNot(e) }));
}

// A download of only the chosen files, made from a file draft without changing it. files lists
// entry indices from a window; null, or every file in the archive, returns the draft itself.
function chooseEntries(draft, directory, files) {
  if (files == null) return draft;
  if (!Array.isArray(files)) throw new Error("Pick the files to download");
  const picked = [...new Set(files)].map((i) => {
    const e = Number.isInteger(i) ? directory.entries[i] : null;
    if (!e || e.dir) throw new Error("That file is not in the archive");
    if (!e.supported) throw new Error(`Downy can't unpack ${e.name}: ${whyNot(e).toLowerCase()}`);
    return e;
  });
  if (!picked.length) throw new Error("Pick at least one file");
  if (picked.length === directory.entries.filter((e) => !e.dir).length) return draft;

  const base = draft.streams[0];
  const streams = planRuns(directory, picked).map((r, k) => ({
    ...base, role: `zip${k + 1}`, ext: "bin", offset: r.offset, size: r.size, ranges: true, path: "", segments: null, index: k,
  }));
  const one = picked.length === 1 ? entryParts(picked[0].name).pop() : "";
  return {
    ...draft,
    title: one ? `${one} from ${draft.filename}` : `${picked.length} files from ${draft.filename}`,
    streams,
    expected: streams.reduce((n, s) => n + s.size, 0),
    zip: {
      archive: draft.filename,
      entries: picked.sort((a, b) => a.offset - b.offset).map(({ name, size, csize, offset, method, crc }) => ({ name, size, csize, offset, method, crc })),
    },
  };
}

// ------------------------------------------------------------ extracting

// Windows opens these devices for any file named after them, with or without an extension.
const DEVICE = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\..*)?$/i;

// The folders and file name an entry may use on disk. Names come from the archive, so
// "..", drive letters and device names never reach the file system. clean makes one
// part of a name safe, like safeFileName does for downloads.
function entryParts(name, clean = (s) => s) {
  return String(name)
    .split(/[/\\]+/)
    .filter((p) => p && p !== "." && p !== "..")
    .map((p) => {
      const c = clean(p) || "_";
      return DEVICE.test(c) ? `_${c}` : c;
    });
}

// Checks the size and CRC32 of an entry while it streams to disk.
function checker(e) {
  let n = 0;
  let crc = 0;
  return new Transform({
    transform(chunk, _enc, done) {
      n += chunk.length;
      if (n > e.size) return done(new Error(`${e.name} is damaged in the archive: it is bigger than the archive says`));
      crc = zlib.crc32(chunk, crc);
      done(null, chunk);
    },
    flush(done) {
      if (n !== e.size) return done(new Error(`${e.name} is damaged in the archive: it is smaller than the archive says`));
      if (crc !== e.crc) return done(new Error(`${e.name} is damaged in the archive: its checksum does not match`));
      done();
    },
  });
}

async function readExact(fh, length, pos) {
  const buf = Buffer.allocUnsafe(length);
  let off = 0;
  while (off < length) {
    const { bytesRead } = await fh.read(buf, off, length - off, pos + off);
    if (!bytesRead) throw damaged();
    off += bytesRead;
  }
  return buf;
}

async function unpack(e, run, file, signal, fh, flag = "wx") {
  if (signal?.aborted) throw signal.reason || Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  const at = e.offset - run.offset;
  if (run.size - at < 30) throw new Error(`${e.name} is damaged in the archive`);
  if (e.csize <= DIRECT_MAX && e.size <= DIRECT_MAX) {
    // Read the local header and compressed payload in a single pread when the header fits in 256 bytes.
    const want = Math.min(run.size - at, 30 + 256 + e.csize);
    const chunk = await readExact(fh, want, at);
    if (chunk.readUInt32LE(0) !== SIG.local) throw new Error(`${e.name} is damaged in the archive`);
    const headerLen = 30 + chunk.readUInt16LE(26) + chunk.readUInt16LE(28);
    const start = at + headerLen;
    if (start + e.csize > run.size) throw new Error(`${e.name} is damaged in the archive`);
    let raw;
    if (!e.csize) {
      raw = EMPTY_BUF;
    } else if (headerLen + e.csize <= want) {
      raw = chunk.subarray(headerLen, headerLen + e.csize);
    } else {
      raw = await readExact(fh, e.csize, start);
    }
    let out;
    if (!e.csize) {
      out = EMPTY_BUF;
    } else if (e.method === DEFLATE) {
      try {
        out = await inflateRawAsync(raw, Math.max(1, e.size));
      } catch (err) {
        if (err.code === "ERR_BUFFER_TOO_LARGE") {
          throw new Error(`${e.name} is damaged in the archive: it is bigger than the archive says`, { cause: err });
        }
        throw err;
      }
    } else {
      out = raw;
    }
    if (out.length > e.size) throw new Error(`${e.name} is damaged in the archive: it is bigger than the archive says`);
    if (out.length < e.size) throw new Error(`${e.name} is damaged in the archive: it is smaller than the archive says`);
    if (zlib.crc32(out) !== e.crc) throw new Error(`${e.name} is damaged in the archive: its checksum does not match`);
    await fs.promises.writeFile(file, out, { flag, signal });
    return;
  }
  const head = await readExact(fh, 30, at);
  if (head.readUInt32LE(0) !== SIG.local) throw new Error(`${e.name} is damaged in the archive`);
  // The local header's extra field can differ in length from the one in the directory.
  const start = at + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  if (start + e.csize > run.size) throw new Error(`${e.name} is damaged in the archive`);
  const steps = e.csize
    ? [fs.createReadStream(run.path, { start, end: start + e.csize - 1, highWaterMark: 256 * 1024 }), ...(e.method === DEFLATE ? [zlib.createInflateRaw()] : [])]
    : [Readable.from([])];
  await pipeline([...steps, checker(e), fs.createWriteStream(file, { flags: flag, highWaterMark: 256 * 1024 })], { signal });
}

// Unpacks a zip job's entries from its downloaded runs into dir and returns where they went:
// one file goes straight into dir, several into a folder named after the archive.
// place: { clean(part), unique(path), mark(file) } from the manager.
async function extract(j, { dir, signal, place }) {
  const { entries, archive } = j.zip;
  const streams = j.streams;
  const runOf = (e) => {
    for (let i = 0; i < streams.length; i++) {
      const st = streams[i];
      if (e.offset >= st.offset && e.offset < st.offset + st.size) return st;
    }
    return null;
  };
  const single = entries.length === 1;
  let root = dir;
  const name = place.clean(archive.replace(/\.zip$/i, ""));
  const names = entries.map((e) => entryParts(e.name, place.clean));
  // Archives often hold one folder named like themselves. The folder made here already has that name.
  const nested = names.every((p) => p.length > 1 && p[0].toLowerCase() === name.toLowerCase());
  if (!single) {
    root = path.join(dir, name);
    for (let k = 2; fs.existsSync(root); k++) root = path.join(dir, `${name} (${k})`);
    fs.mkdirSync(root);
  }
  const handles = new Map(); // run.path -> FileHandle
  const createdDirs = new Set([root]);
  const ensureDir = (d) => {
    if (createdDirs.has(d)) return;
    fs.mkdirSync(d, { recursive: true });
    createdDirs.add(d);
  };
  let singleFile = "";
  try {
    // Open each run file once for the entire extraction instead of twice per entry.
    for (let i = 0; i < streams.length; i++) {
      const p = streams[i].path;
      if (p && !handles.has(p)) handles.set(p, await fs.promises.open(p, "r"));
    }

    // Check whether entries have any colliding target paths so non-colliding archives can unpack in parallel.
    const rawTargets = new Array(entries.length);
    const seenLower = new Set();
    let hasCollision = single;
    for (let k = 0; k < entries.length; k++) {
      const parts = names[k];
      const raw = path.join(root, ...(single ? parts.slice(-1) : nested ? parts.slice(1) : parts));
      rawTargets[k] = raw;
      if (!hasCollision) {
        const low = raw.toLowerCase();
        if (seenLower.has(low)) hasCollision = true;
        else seenLower.add(low);
      }
    }

    if (hasCollision) {
      for (let k = 0; k < entries.length; k++) {
        const e = entries[k];
        const file = place.unique(rawTargets[k]);
        const rel = path.relative(root, file);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${e.name} would land outside the folder`);
        ensureDir(path.dirname(file));
        if (single) {
          // Creating the file now fails if another program took the name, before the cleanup below counts it as ours.
          fs.closeSync(fs.openSync(file, "wx"));
          singleFile = file;
        }
        const run = runOf(e);
        await unpack(e, run, file, signal, handles.get(run.path), single ? "w" : "wx");
        place.mark(file);
      }
    } else {
      const files = new Array(entries.length);
      for (let k = 0; k < entries.length; k++) {
        const e = entries[k];
        const file = place.unique(rawTargets[k]);
        const rel = path.relative(root, file);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${e.name} would land outside the folder`);
        ensureDir(path.dirname(file));
        files[k] = file;
      }
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort(signal.reason);
      if (signal?.aborted) ctrl.abort(signal.reason);
      else signal?.addEventListener("abort", onAbort, { once: true });
      let next = 0;
      let firstErr = null;
      const worker = async () => {
        while (!firstErr && next < entries.length) {
          const k = next++;
          const e = entries[k];
          const run = runOf(e);
          try {
            await unpack(e, run, files[k], ctrl.signal, handles.get(run.path));
          } catch (err) {
            if (!firstErr) {
              firstErr = err;
              ctrl.abort(err);
            }
            return;
          }
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(EXTRACT_CONCURRENCY, entries.length) }, worker));
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      if (firstErr) throw firstErr;
      for (let k = 0; k < files.length; k++) place.mark(files[k]);
    }
  } catch (err) {
    for (const fh of handles.values()) await fh.close().catch(() => {});
    handles.clear();
    // The file or folder was new, so this removes nothing the user had.
    if (!single) fs.rmSync(root, { recursive: true, force: true });
    else if (singleFile) fs.rmSync(singleFile, { force: true });
    throw err;
  } finally {
    for (const fh of handles.values()) await fh.close().catch(() => {});
  }
  return single ? singleFile : root;
}

module.exports = { directoryOf, readDirectory, planRuns, readZip, zipView, chooseEntries, entryParts, extract, decodeName };
