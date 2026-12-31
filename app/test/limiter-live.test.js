const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Limiter } = require("../src/main/limiter");
const { downloadStream } = require("../src/main/segmented");
const { tempDir, fileServer, randomBytes, sleep } = require("./helpers");

const MB = 1024 * 1024;

test("setRate mid-download does not restart segments or fetch any byte twice", async (t) => {
  const body = randomBytes(28 * MB + 123);
  const { base, log } = await fileServer(t, { "/v": { body } });
  const dir = tempDir(t);
  const st = { url: `${base}/v`, headers: {}, path: path.join(dir, "live.bin"), size: 0, segments: null };
  const lim = new Limiter(2 * MB);
  let total = 0;

  const run = downloadStream(st, {
    connections: 8,
    signal: new AbortController().signal,
    onBytes: (n) => (total += n),
    throttle: (n, s) => lim.take(n, s),
    refresh: async () => {},
  });

  await sleep(1500);
  const logAtChange = log.length;
  lim.setRate(8 * MB);
  await run;

  assert.ok(fs.readFileSync(st.path).equals(body), "file on disk must match source byte-for-byte");
  assert.equal(total, body.length, "onBytes total must equal file size so no byte was fetched twice");
  const priorStarts = new Set(log.slice(0, logAtChange).map((r) => r.range).filter((r) => r && r !== "bytes=0-0"));
  for (const r of log.slice(logAtChange)) {
    assert.equal(priorStarts.has(r.range), false, `range ${r.range} after setRate must not restart an existing segment`);
  }
});
