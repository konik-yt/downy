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

const COMMANDS = new Set([
  "add",
  "list",
  "status",
  "pause",
  "resume",
  "cancel",
  "remove",
  "clear",
  "wait",
  "help",
]);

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

function parseConnections(raw) {
  const text = String(raw ?? "").trim();
  if (!INT_RE.test(text)) {
    throw invalidOption(
      `Invalid --connections value "${raw}". Expected an integer between ${MIN_CONNECTIONS} and ${MAX_CONNECTIONS}.`
    );
  }
  const n = Number(text);
  if (!Number.isInteger(n) || n < MIN_CONNECTIONS || n > MAX_CONNECTIONS) {
    throw invalidOption(
      `Invalid --connections value "${raw}". Must be between ${MIN_CONNECTIONS} and ${MAX_CONNECTIONS} inclusive.`
    );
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
  if (!text) {
    throw new CliError(`Invalid URL (must be http:// or https://): ${raw}`, {
      code: "BAD_URL",
      exitCode: EXIT.BAD_URL,
    });
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new CliError(`Invalid URL (must be http:// or https://): ${raw}`, {
      code: "BAD_URL",
      exitCode: EXIT.BAD_URL,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliError(`Invalid URL (must be http:// or https://): ${raw}`, {
      code: "BAD_URL",
      exitCode: EXIT.BAD_URL,
    });
  }
  return text;
}

function parsePort(raw) {
  const text = String(raw ?? "").trim();
  if (!INT_RE.test(text)) {
    throw invalidOption(`Invalid --port value "${raw}". Expected an integer between ${MIN_PORT} and ${MAX_PORT}.`);
  }
  const n = Number(text);
  if (!Number.isInteger(n) || n < MIN_PORT || n > MAX_PORT) {
    throw invalidOption(`Invalid --port value "${raw}". Must be between ${MIN_PORT} and ${MAX_PORT} inclusive.`);
  }
  return n;
}

function parseListLimit(raw) {
  const text = String(raw ?? "").trim();
  if (!INT_RE.test(text)) {
    throw invalidOption(`Invalid --limit value "${raw}". Expected an integer between ${MIN_LIST_LIMIT} and ${MAX_LIST_LIMIT}.`);
  }
  const n = Number(text);
  if (!Number.isInteger(n) || n < MIN_LIST_LIMIT || n > MAX_LIST_LIMIT) {
    throw invalidOption(`Invalid --limit value "${raw}". Must be between ${MIN_LIST_LIMIT} and ${MAX_LIST_LIMIT} inclusive.`);
  }
  return n;
}

function validateDir(raw, cwd) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw invalidOption("Invalid --dir value. Expected a non-empty directory path.");
  }
  if (raw.startsWith("\\\\") || raw.startsWith("//")) {
    throw invalidOption(`Invalid --dir value "${raw}". UNC and extended paths are not allowed.`);
  }
  return path.resolve(cwd, raw);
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
  if (!cleaned || raw === "." || raw === "..") {
    throw invalidOption(`Invalid --name value "${raw}".`);
  }
  return raw;
}

function validateStatus(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if(!text){
    throw invalidOption(
      `Invalid --status value "${state}". Expected one or more of: ${[...VALID_STATUSES].join(", ")}.`
    );
  }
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
      `Invalid --status value "${state}". Expected one or more of: ${[...VALID_STATUSES].join(", ")}.`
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

function parseArgs(argv = [], { cwd = process.cwd() } = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const global = {
    json: null,
    port: null,
    noStart: false,
  };
  let help = false;
  let version = false;
  let command = null;
  const positionals = [];
  const rawOptions = {};
  let afterDoubleDash = false;

  const consumeValue = (flag, hasInlineValue, inlineValue, indexRef) => {
    if (hasInlineValue) return inlineValue;
    if (indexRef.i + 1 >= args.length) {
      throw usageError(`Missing value for ${flag}.`);
    }
    indexRef.i += 1;
    return args[indexRef.i];
  };

  const rejectInlineValue = (flag, hasInlineValue) => {
    if (hasInlineValue) {
      throw usageError(`Option ${flag} does not accept a value.`);
    }
  };

  const indexRef = { i: 0 };
  for (; indexRef.i < args.length; indexRef.i += 1) {
    const token = args[indexRef.i];

    if (afterDoubleDash) {
      if (command === null) {
        command = token;
        if (!COMMANDS.has(command)) {
          throw usageError(`Unknown command: ${command}`);
        }
      } else {
        positionals.push(token);
      }
      continue;
    }

    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (token.startsWith("-") && token !== "-") {
      const { name, hasInlineValue, inlineValue } = splitFlag(token);

      if (name === "--json") {
        rejectInlineValue(name, hasInlineValue);
        global.json = true;
        continue;
      }
      if (name === "--no-json") {
        rejectInlineValue(name, hasInlineValue);
        global.json = false;
        continue;
      }
      if (name === "--no-start") {
        rejectInlineValue(name, hasInlineValue);
        global.noStart = true;
        continue;
      }
      if (name === "--port") {
        global.port = parsePort(consumeValue(name, hasInlineValue, inlineValue, indexRef));
        continue;
      }
      if (name === "-h" || name === "--help") {
        rejectInlineValue(name, hasInlineValue);
        help = true;
        continue;
      }
      if (name === "-v" || name === "--version") {
        rejectInlineValue(name, hasInlineValue);
        version = true;
        continue;
      }

      if (command === null) {
        throw usageError(`Unknown option: ${name}`);
      }

      if (command === "add") {
        if (name === "--dir" || name === "-d") {
          rawOptions.dir = validateDir(consumeValue(name, hasInlineValue, inlineValue, indexRef), cwd);
          continue;
        }
        if (name === "--name" || name === "-n") {
          rawOptions.name = validateName(consumeValue(name, hasInlineValue, inlineValue, indexRef));
          continue;
        }
        if (name === "--connections" || name === "-c") {
          rawOptions.connections = parseConnections(consumeValue(name, hasInlineValue, inlineValue, indexRef));
          continue;
        }
        if (name === "--limit" || name === "-l") {
          rawOptions.limit = parseRate(consumeValue(name, hasInlineValue, inlineValue, indexRef));
          continue;
        }
        if (name === "--wait" || name === "-w") {
          rejectInlineValue(name, hasInlineValue);
          rawOptions.wait = true;
          continue;
        }
        if (name === "--timeout") {
          rawOptions.timeoutMs = parsePositiveSeconds(
            consumeValue(name, hasInlineValue, inlineValue, indexRef),
            "--timeout"
          );
          continue;
        }
      } else if (command === "list") {
        if (name === "--status" || name === "-s") {
          rawOptions.status = validateStatus(consumeValue(name, hasInlineValue, inlineValue, indexRef));
          continue;
        }
        if (name === "--limit" || name === "-l") {
          rawOptions.limit = parseListLimit(consumeValue(name, hasInlineValue, inlineValue, indexRef));
          continue;
        }
      } else if (command === "pause" || command === "resume") {
        if (name === "--all") {
          rejectInlineValue(name, hasInlineValue);
          rawOptions.all = true;
          continue;
        }
      } else if (command === "clear") {
        if (name === "--status" || name === "-s") {
          rawOptions.status = validateClearStatus(consumeValue(name, hasInlineValue, inlineValue, indexRef));
          continue;
        }
      } else if (command === "wait") {
        if (name === "--timeout") {
          rawOptions.timeoutMs = parsePositiveSeconds(
            consumeValue(name, hasInlineValue, inlineValue, indexRef),
            "--timeout"
          );
          continue;
        }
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

  if (version) {
    return { help: false, version: true, command: null, global, options: {} };
  }

  if (help) {
    const target = command === "help" ? (positionals[0] || null) : command;
    if (command === "help" && positionals.length > 1) {
      throw usageError(`Unexpected argument: ${positionals[1]}`);
    }
    if (target !== null && !COMMANDS.has(target)) {
      throw usageError(`Unknown command: ${target}`);
    }
    return { help: true, version: false, command: target, global, options: {} };
  }

  if (command === null) {
    return { help: true, version: false, command: null, global, options: {} };
  }

  if (command === "help") {
    if (positionals.length > 1) {
      throw usageError(`Unexpected argument: ${positionals[1]}`);
    }
    const subcmd = positionals[0] || null;
    if (subcmd !== null && !COMMANDS.has(subcmd)) {
      throw usageError(`Unknown command: ${subcmd}`);
    }
    return { help: true, version: false, command: subcmd, global, options: {} };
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

  throw usageError(`Unknown command: ${command}`);
}

module.exports = {
  parseArgs,
  parseRate,
  parseConnections,
  parsePositiveSeconds,
  validateUrl,
  COMMANDS,
};
