const path = require("path");
const { EXIT, CliError } = require("./errors");

const MIN_RATE = 1024;
const MAX_RATE = 1024 ** 4;
const MIN_CONNECTIONS = 1;
const MAX_CONNECTIONS = 32;
const MIN_PORT = 1;
const MAX_PORT = 65535;
const MIN_LIST_LIMIT = 0;
const MAX_LIST_LIMIT = 1000;

// The shells `downy completion` can print a script for.
const SHELLS = ["powershell"];

const RATE_MULTIPLIERS = Object.freeze({
  "": 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
});

const VALID_STATUSES = new Set([
  "queued",
  "offline",
  "scheduled",
  "downloading",
  "merging",
  "converting",
  "paused",
  "done",
  "error",
  "cancelled"
]);

const RATE_RE = /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?(?:\/s)?$/i;
const INT_RE = /^\d+$/;
const POS_NUM_RE = /^(?:\d+\.?\d*|\.\d+)$/;

function usageError(message) {
  return new CliError(message, { code: "USAGE", exitCode: EXIT.USAGE });
}

function invalidOption(message) {
  return new CliError(message, { code: "INVALID_OPTION", exitCode: EXIT.USAGE });
}

function parseRate(raw) {
  const text = String(raw ?? "").trim();
  if (text === "0") return 0;

  const match = RATE_RE.exec(text);
  if (!match) {
    throw invalidOption(
      `Invalid rate "${raw}". Expected 0 (no per-download limit) or a positive number with optional binary unit (B, K, KB, KiB, M, MB, MiB, G, GB, GiB, optional /s) between 1024 B/s and 1 TB/s.`
    );
  }

  const amount = Number(match[1]);
  const unit = (match[2] || "").toLowerCase();
  const multiplier = RATE_MULTIPLIERS[unit];
  const bytes = Math.round(amount * multiplier);

  if (!Number.isFinite(bytes) || bytes < MIN_RATE || bytes > MAX_RATE) {
    throw invalidOption(
      `Invalid rate "${raw}". Must be 0 (no per-download limit) or between ${MIN_RATE} B/s (1 KB/s) and ${MAX_RATE} B/s (1 TB/s) inclusive.`
    );
  }

  return bytes;
}

function parseIntRange(raw, flagName, min, max) {
  const text = String(raw ?? "").trim();
  if (!INT_RE.test(text)) {
    throw invalidOption(`Invalid ${flagName} value "${raw}". Expected an integer between ${min} and ${max}.`);
  }
  const n = Number(text);
  if (n < min || n > max) {
    throw invalidOption(`Invalid ${flagName} value "${raw}". Must be between ${min} and ${max} inclusive.`);
  }
  return n;
}

function parsePositiveSeconds(raw, flagName = "--timeout") {
  const text = String(raw ?? "").trim();
  if (!POS_NUM_RE.test(text)) {
    throw invalidOption(`Invalid ${flagName} value "${raw}". Expected a positive number of seconds.`);
  }
  const seconds = Number(text);
  const ms = Math.round(seconds * 1000);
  if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(ms) || ms <= 0) {
    throw invalidOption(`Invalid ${flagName} value "${raw}". Expected a positive number of seconds.`);
  }
  return ms;
}

function validateUrl(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  let protocol = "";
  try {
    protocol = new URL(text).protocol;
  } catch {}
  if (protocol !== "http:" && protocol !== "https:") {
    throw new CliError(`Invalid URL (must be http:// or https://): ${raw}`, {
      code: "BAD_URL",
      exitCode: EXIT.BAD_URL,
    });
  }
  return text;
}

function validateDir(raw, cwd) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw invalidOption("Invalid --dir value. Expected a non-empty directory path.");
  }
  // A relative path in a network folder resolves to a network path too.
  const dir = path.resolve(cwd, raw);
  if (/^[\\/]{2}/.test(raw) || /^[\\/]{2}/.test(dir)) {
    throw invalidOption(`Invalid --dir value "${raw}". UNC and extended paths are not allowed.`);
  }
  return dir;
}

function validateName(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw invalidOption("Invalid --name value. Expected a non-empty filename.");
  }
  if (/[\\/]/.test(raw)) {
    throw invalidOption(`Invalid --name value "${raw}". Must not contain path separators.`);
  }
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
  if (!cleaned) {
    throw invalidOption(`Invalid --name value "${raw}".`);
  }
  return raw;
}

function validateStatus(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  const statuses = [];
  for (const part of text.split(",")){
    const state = part.trim().toLowerCase();
    if(!state) continue;
    if(!VALID_STATUSES.has(state)){
      throw invalidOption(
        `Invalid --status value "${state}". Expected one or more of: ${[...VALID_STATUSES].join(", ")}.`
      );
    }
    if(!statuses.includes(state)) statuses.push(state);
  }
  if (statuses.length === 0) {
    throw invalidOption(
      `Invalid --status value "${raw}". Expected one or more of: ${[...VALID_STATUSES].join(", ")}.`
    );
  }
  return statuses;
}

function validateClearStatus(raw) {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (text !== "done" && text !== "failed") {
    throw invalidOption(`Invalid --status value "${raw}". Expected done or failed.`);
  }
  return text;
}

function validateId(raw, label = "download id") {
  if (typeof raw !== "string" || !raw.trim()) {
    throw usageError(`Missing or empty ${label}.`);
  }
  return raw.trim();
}

function splitFlag(token) {
  const eq = token.indexOf("=");
  if (eq === -1) return { name: token, hasInlineValue: false, inlineValue: null };
  return {
    name: token.slice(0, eq),
    hasInlineValue: true,
    inlineValue: token.slice(eq + 1),
  };
}

// Every option the parser accepts. `names` lists its spellings and `key` is where the result goes.
// An option with `parse` takes a value, and one with `value` is a plain flag.
// `downy completion` prints its names from this table and from COMMANDS.
const GLOBAL_OPTIONS = [
  { names: ["--json"], key: "json", value: true },
  { names: ["--no-json"], key: "json", value: false },
  { names: ["--port"], key: "port", parse: (raw) => parseIntRange(raw, "--port", MIN_PORT, MAX_PORT) },
  { names: ["--no-start"], key: "noStart", value: true },
  { names: ["--help", "-h"], key: "help", value: true },
  { names: ["--version", "-v"], key: "version", value: true },
];

const ALL_OPTION = { names: ["--all"], key: "all", value: true };
const TIMEOUT_OPTION = {
  names: ["--timeout"],
  key: "timeoutMs",
  parse: (raw) => parsePositiveSeconds(raw, "--timeout"),
};

// `args` lists the words a command takes as its argument, when they are known.
const COMMANDS = new Map([
  ["add", {
    options: [
      { names: ["--dir", "-d"], key: "dir", parse: validateDir },
      { names: ["--name", "-n"], key: "name", parse: validateName },
      { names: ["--connections", "-c"], key: "connections", parse: (raw) => parseIntRange(raw, "--connections", MIN_CONNECTIONS, MAX_CONNECTIONS) },
      { names: ["--limit", "-l"], key: "limit", parse: parseRate },
      { names: ["--wait", "-w"], key: "wait", value: true },
      TIMEOUT_OPTION,
    ],
  }],
  ["list", {
    options: [
      { names: ["--status", "-s"], key: "status", parse: validateStatus },
      { names: ["--limit", "-l"], key: "limit", parse: (raw) => parseIntRange(raw, "--limit", MIN_LIST_LIMIT, MAX_LIST_LIMIT) },
    ],
  }],
  ["status", { options: [] }],
  ["pause", { options: [ALL_OPTION] }],
  ["resume", { options: [ALL_OPTION] }],
  ["cancel", { options: [] }],
  ["remove", { options: [] }],
  ["clear", {
    options: [{ names: ["--status", "-s"], key: "status", parse: validateClearStatus }],
  }],
  ["wait", { options: [TIMEOUT_OPTION] }],
  ["completion", { options: [], args: SHELLS }],
  ["help", { options: [] }],
]);
// `help` takes any command name.
COMMANDS.get("help").args = [...COMMANDS.keys()];

function findOption(options, name) {
  return options.find((option) => option.names.includes(name));
}

function parseArgs(argv = [], { cwd = process.cwd() } = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const global = {
    json: null,
    port: null,
    noStart: false,
  };
  const info = { help: false, version: false };
  let command = null;
  const positionals = [];
  const rawOptions = {};
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];

    if (!afterDoubleDash && token === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!afterDoubleDash && token.startsWith("-") && token !== "-") {
      const { name, hasInlineValue, inlineValue } = splitFlag(token);

      const globalOption = findOption(GLOBAL_OPTIONS, name);
      if (!globalOption && command === null) {
        throw usageError(`Unknown option: ${name}`);
      }
      const option = globalOption || findOption(COMMANDS.get(command).options, name);
      if (option) {
        let value = option.value;
        if (option.parse) {
          if (!hasInlineValue) {
            i += 1;
            if (i >= args.length) throw usageError(`Missing value for ${name}.`);
          }
          value = option.parse(hasInlineValue ? inlineValue : args[i], cwd);
        } else if (hasInlineValue) {
          throw usageError(`Option ${name} does not accept a value.`);
        }
        const target = !globalOption ? rawOptions : option.key in info ? info : global;
        target[option.key] = value;
        continue;
      }

      throw usageError(`Unknown option for "${command}": ${name}`);
    }

    if (command === null) {
      command = token;
      if (!COMMANDS.has(command)) {
        throw usageError(`Unknown command: ${command}`);
      }
    } else {
      positionals.push(token);
    }
  }

  if (info.version) {
    return { help: false, version: true, command: null, global, options: {} };
  }

  if (info.help || command === null || command === "help") {
    let target = command;
    if (command === "help") {
      if (positionals.length > 1) {
        throw usageError(`Unexpected argument: ${positionals[1]}`);
      }
      target = positionals[0] || null;
      if (target !== null && !COMMANDS.has(target)) {
        throw usageError(`Unknown command: ${target}`);
      }
    }
    return { help: true, version: false, command: target, global, options: {} };
  }

  if (command === "add") {
    if (positionals.length === 0) {
      throw usageError("add requires a <url> argument.");
    }
    if (positionals.length > 1) {
      throw usageError(`Unexpected argument: ${positionals[1]}`);
    }
    if (rawOptions.timeoutMs != null && !rawOptions.wait) {
      throw usageError("--timeout on add requires --wait.");
    }
    const url = validateUrl(positionals[0]);
    return {
      help: false,
      version: false,
      command,
      global,
      options: {
        url,
        dir: rawOptions.dir ?? null,
        name: rawOptions.name ?? null,
        connections: rawOptions.connections ?? null,
        limit: rawOptions.limit ?? null,
        wait: Boolean(rawOptions.wait),
        timeoutMs: rawOptions.timeoutMs ?? null,
      },
    };
  }

  if (command === "list") {
    if (positionals.length > 0) {
      throw usageError(`Unexpected argument: ${positionals[0]}`);
    }
    return {
      help: false,
      version: false,
      command,
      global,
      options: {
        status: rawOptions.status ?? null,
        limit: rawOptions.limit ?? null,
      },
    };
  }

  if (command === "status" || command === "cancel" || command === "remove") {
    if (positionals.length === 0) {
      throw usageError(`${command} requires an <id> argument.`);
    }
    if (positionals.length > 1) {
      throw usageError(`Unexpected argument: ${positionals[1]}`);
    }
    return {
      help: false,
      version: false,
      command,
      global,
      options: {
        id: validateId(positionals[0]),
      },
    };
  }

  if (command === "pause" || command === "resume") {
    const all = Boolean(rawOptions.all);
    if (all && positionals.length > 0) {
      throw usageError(`Cannot specify both <id> and --all for ${command}.`);
    }
    if (!all && positionals.length === 0) {
      throw usageError(`${command} requires either <id> or --all.`);
    }
    if (!all && positionals.length > 1) {
      throw usageError(`Unexpected argument: ${positionals[1]}`);
    }
    return {
      help: false,
      version: false,
      command,
      global,
      options: {
        all,
        id: all ? null : validateId(positionals[0]),
      },
    };
  }

  if (command === "clear") {
    if (positionals.length > 0) {
      throw usageError(`Unexpected argument: ${positionals[0]}`);
    }
    return {
      help: false,
      version: false,
      command,
      global,
      options: {
        status: rawOptions.status ?? null,
      },
    };
  }

  if (command === "wait") {
    if (positionals.length === 0) {
      throw usageError("wait requires an <id> argument.");
    }
    if (positionals.length > 1) {
      throw usageError(`Unexpected argument: ${positionals[1]}`);
    }
    return {
      help: false,
      version: false,
      command,
      global,
      options: {
        id: validateId(positionals[0]),
        timeoutMs: rawOptions.timeoutMs ?? null,
      },
    };
  }

  if (command === "completion") {
    if (positionals.length === 0) {
      throw usageError(`completion requires a shell: ${SHELLS.join(", ")}.`);
    }
    if (positionals.length > 1) {
      throw usageError(`Unexpected argument: ${positionals[1]}`);
    }
    if (!SHELLS.includes(positionals[0])) {
      throw usageError(`Unknown shell "${positionals[0]}". Expected: ${SHELLS.join(", ")}.`);
    }
    return {
      help: false,
      version: false,
      command,
      global,
      options: {
        shell: positionals[0],
      },
    };
  }
}

module.exports = {
  parseArgs,
  parseRate,
  findOption,
  COMMANDS,
  GLOBAL_OPTIONS,
};
