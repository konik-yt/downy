#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { EXIT, CliError } = require("./errors");
const { parseArgs, findOption, COMMANDS, GLOBAL_OPTIONS } = require("./parse");
const { completionScript } = require("./completion");
const {
  formatDownloadDetail,
  formatDownloadTable,
  formatError,
  helpText,
} = require("./format");

function readVersion() {
  const candidates = [
    path.resolve(__dirname, "..", "..", "package.json"),
    path.resolve(__dirname, "..", "extension", "manifest.json"),
  ];
  for (const file of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (data && typeof data.version === "string" && data.version.trim()) {
        return data.version.trim();
      }
    } catch {}
  }
  return "0.0.0";
}

// Picks the error format when parseArgs throws, so it reads --json even after the word that failed.
function detectJsonMode(argv, stdoutIsTTY) {
  let json = !stdoutIsTTY;
  let command = null;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") break;
    if (token === "--json") json = true;
    else if (token === "--no-json") json = false;
    else if (!token.startsWith("-")) command ??= COMMANDS.get(token);
    // The next word is this option's value.
    else if (findOption([...GLOBAL_OPTIONS, ...(command?.options ?? [])], token)?.parse) i += 1;
  }
  return json;
}

async function run(argv = [], io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();
  const env = io.env || process.env;
  const stdoutIsTTY = io.stdoutIsTTY !== undefined ? Boolean(io.stdoutIsTTY) : Boolean(process.stdout.isTTY);
  const clientFactory = io.createClient || null;

  let jsonMode = detectJsonMode(argv, stdoutIsTTY);

  try {
    const parsed = parseArgs(argv, { cwd });
    jsonMode = parsed.global.json !== null ? parsed.global.json : !stdoutIsTTY;

    if (parsed.help) {
      stdout.write(`${helpText(parsed.command)}\n`);
      return EXIT.OK;
    }

    if (parsed.version) {
      const version = readVersion();
      stdout.write(jsonMode ? `${JSON.stringify({ version })}\n` : `downy ${version}\n`);
      return EXIT.OK;
    }

    if (parsed.command === "completion") {
      stdout.write(`${completionScript()}\n`);
      return EXIT.OK;
    }

    const factory = clientFactory || require("./client").createClient;
    const client = factory({
      port: parsed.global.port ?? undefined,
      noStart: parsed.global.noStart,
      env,
    });

    try {
      const opts = parsed.options;
      const waitOpts = opts.timeoutMs != null ? { timeoutMs: opts.timeoutMs } : {};
      const print = (data, human) => stdout.write(`${jsonMode ? JSON.stringify(data) : human()}\n`);

      if (parsed.command === "add") {
        const added = await client.add(opts);
        if (opts.wait) {
          const d = await client.wait(added.id, waitOpts);
          print(d, () => formatDownloadDetail(d));
        } else {
          print(added, () => added.id);
        }
      } else if (parsed.command === "list") {
        const listOpts = !opts.status && opts.limit != null ? { limit: opts.limit } : {};
        let rows = await client.list(listOpts);
        if (opts.status) {
          rows = rows.filter((d) => opts.status.includes(String(d.state || "").toLowerCase()));
          if (opts.limit != null) rows = rows.slice(0, opts.limit);
        }
        print(rows, () => formatDownloadTable(rows));
      } else if (parsed.command === "status") {
        const d = await client.get(opts.id);
        print(d, () => formatDownloadDetail(d));
      } else if (parsed.command === "pause") {
        const res = await client.pause(opts);
        print(res, () => {
          if (opts.all) return `Paused all downloads (${res.count ?? 0}).`;
          return res.state === "paused" ? `Paused ${res.id}.` : `Download ${res.id} is ${res.state}.`;
        });
      } else if (parsed.command === "resume") {
        const res = await client.resume(opts);
        print(res, () => {
          if (opts.all) return `Resumed all paused downloads (${res.count ?? 0}).`;
          return res.state === "queued" || res.state === "downloading" ? `Resumed ${res.id} (${res.state}).` : `Download ${res.id} is ${res.state}.`;
        });
      } else if (parsed.command === "cancel") {
        const d = await client.cancel(opts.id);
        print(d, () => (d.state === "cancelled" ? `Cancelled ${d.id}.` : `Download ${d.id} is ${d.state}.`));
      } else if (parsed.command === "remove") {
        const d = await client.remove(opts.id);
        print(d, () => `Removed ${d.id}.`);
      } else if (parsed.command === "clear") {
        const res = await client.clear(opts.status);
        const what = opts.status === "done" ? "finished" : opts.status === "failed" ? "failed" : "finished and failed";
        print(res, () => `Cleared ${res.count} ${what} download${res.count === 1 ? "" : "s"} from the list.`);
      } else if (parsed.command === "wait") {
        const d = await client.wait(opts.id, waitOpts);
        print(d, () => formatDownloadDetail(d));
      }
      return EXIT.OK;
    } finally {
      client.close?.();
    }
  } catch (err) {
    stderr.write(`${formatError(err, { json: jsonMode })}\n`);
    return err instanceof CliError ? err.exitCode : EXIT.GENERAL;
  }
}

module.exports = { run };

if (require.main === module) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
