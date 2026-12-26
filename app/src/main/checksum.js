// Compares a finished download with the SHA-256 checksum its download page lists.
const fs = require("fs");
const crypto = require("crypto");

const READ_SIZE = 1024 * 1024;

function parseSha256(text) {
  const value = typeof text === "string" ? text.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error("That is not a SHA-256 checksum. It has 64 characters, using only 0 to 9 and A to F.");
  }
  return value;
}

// Reads the file piece by piece, so its size does not matter and the app keeps answering in between.
async function sha256File(file, signal) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { highWaterMark: READ_SIZE, signal })) hash.update(chunk);
  return hash.digest("hex");
}

// Runs one check at a time. A new check stops the one before it.
class ChecksumCheck {
  // find(id) returns the download with that id.
  constructor(find) {
    this.find = find;
    this.running = null;
  }

  async verify(id, text) {
    const expected = parseSha256(text);
    const job = this.find(id);
    if (!job) throw new Error("This download is no longer in the list.");
    if (job.status !== "done" || !job.filepath) throw new Error("This download is not finished.");
    this.cancel();
    const ctrl = this.running = new AbortController();
    try {
      // Several files picked from a ZIP land in a folder.
      if ((await fs.promises.stat(job.filepath)).isDirectory()) {
        throw new Error("This download is a folder with several files. A checksum belongs to a single file.");
      }
      const actual = await sha256File(job.filepath, ctrl.signal);
      return { match: actual === expected, expected, actual };
    } catch (err) {
      if (ctrl.signal.aborted) throw new Error("The check was stopped.", { cause: err });
      if (err.code === "ENOENT" || err.code === "ENOTDIR") throw new Error("The file was moved or deleted.", { cause: err });
      if (err.code) throw new Error(`Downy could not read the file (${err.code}). Another program may be using it.`, { cause: err });
      throw err;
    } finally {
      if (this.running === ctrl) this.running = null;
    }
  }

  cancel() {
    this.running?.abort();
    this.running = null;
  }
}

module.exports = { ChecksumCheck, parseSha256 };
