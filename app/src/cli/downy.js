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
      stdout.write(`${completionScript(parsed.options.shell)}\n`);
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

      if (parsed.command === "add") {
        const payload = { url: opts.url };
        if (opts.dir != null) payload.dir = opts.dir;
        if (opts.name != null) payload.name = opts.name;
        if (opts.connections != null) payload.connections = opts.connections;
        if (opts.limit != null) payload.limit = opts.limit;

        const added = await client.add(payload);
        const result = opts.wait
          ? await client.wait(added.id, opts.timeoutMs != null ? { timeoutMs: opts.timeoutMs } : {})
          : added;

        if (jsonMode) stdout.write(`${JSON.stringify(result)}\n`);
        else if (opts.wait) stdout.write(`${formatDownloadDetail(result)}\n`);
        else stdout.write(`${result.id}\n`);
        return EXIT.OK;
      }

      if (parsed.command === "list") {
        const listOpts = !opts.status && opts.limit != null ? { limit: opts.limit } : {};
        let rows = await client.list(listOpts);
        if (opts.status) {
          rows = rows.filter((d) => opts.status.includes(String(d.state || "").toLowerCase()));
          if (opts.limit != null) rows = rows.slice(0, opts.limit);
        }
        if (jsonMode) stdout.write(`${JSON.stringify(rows)}\n`);
        else stdout.write(`${formatDownloadTable(rows)}\n`);
        return EXIT.OK;
      }

      if (parsed.command === "status") {
        const d = await client.get(opts.id);
        if (jsonMode) stdout.write(`${JSON.stringify(d)}\n`);
        else stdout.write(`${formatDownloadDetail(d)}\n`);
        return EXIT.OK;
      }

      if (parsed.command === "pause") {
        const res = await client.pause(opts.all ? { all: true } : { id: opts.id });
        if (jsonMode) stdout.write(`${JSON.stringify(res)}\n`);
        else if (opts.all) stdout.write(`Paused all downloads (${res.count ?? 0}).\n`);
        else stdout.write(res.state === "paused" ? `Paused ${res.id}.\n` : `Download ${res.id} is ${res.state}.\n`);
        return EXIT.OK;
      }

      if (parsed.command === "resume") {
        const res = await client.resume(opts.all ? { all: true } : { id: opts.id });
        if (jsonMode) stdout.write(`${JSON.stringify(res)}\n`);
        else if (opts.all) stdout.write(`Resumed all paused downloads (${res.count ?? 0}).\n`);
        else stdout.write(res.state === "queued" || res.state === "downloading" ? `Resumed ${res.id} (${res.state}).\n` : `Download ${res.id} is ${res.state}.\n`);
        return EXIT.OK;
      }

      if (parsed.command === "cancel") {
        const d = await client.cancel(opts.id);
        if (jsonMode) stdout.write(`${JSON.stringify(d)}\n`);
        else stdout.write(d.state === "cancelled" ? `Cancelled ${d.id}.\n` : `Download ${d.id} is ${d.state}.\n`);
        return EXIT.OK;
      }

      if (parsed.command === "remove") {
        const d = await client.remove(opts.id);
        if (jsonMode) stdout.write(`${JSON.stringify(d)}\n`);
        else stdout.write(`Removed ${d.id}.\n`);
        return EXIT.OK;
      }

      if (parsed.command === "clear") {
        const res = await client.clear(opts.status);
        if (jsonMode) stdout.write(`${JSON.stringify(res)}\n`);
        else {
          const what = opts.status === "done" ? "finished" : opts.status === "failed" ? "failed" : "finished and failed";
          stdout.write(`Cleared ${res.count} ${what} download${res.count === 1 ? "" : "s"} from the list.\n`);
        }
        return EXIT.OK;
      }

      if (parsed.command === "wait") {
        const waitOpts = opts.timeoutMs != null ? { timeoutMs: opts.timeoutMs } : {};
        const d = await client.wait(opts.id, waitOpts);
        if (jsonMode) stdout.write(`${JSON.stringify(d)}\n`);
        else stdout.write(`${formatDownloadDetail(d)}\n`);
        return EXIT.OK;
      }

      throw new CliError(`Unknown command: ${parsed.command}`, { code: "USAGE", exitCode: EXIT.USAGE });
    } finally {
      client.close?.();
    }
  } catch (err) {
    stderr.write(`${formatError(err, { json: jsonMode })}\n`);
    return err instanceof CliError ? err.exitCode : EXIT.GENERAL;
  }
}

module.exports = { run, readVersion };

if (require.main === module) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
