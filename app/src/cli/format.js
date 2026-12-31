const { EXIT } = require("./errors");

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";

  let idx = 0;
  let shown = Math.round(n);
  // Compare the rounded number, so 1023.95 KB becomes 1 MB and not 1024 KB.
  while (shown >= 1024 && idx < BYTE_UNITS.length - 1) {
    idx += 1;
    const value = n / 1024 ** idx;
    const decimals = idx >= 3 ? (value < 10 ? 2 : 1) : (value < 100 ? 1 : 0);
    shown = Number(value.toFixed(decimals));
  }
  return `${shown} ${BYTE_UNITS[idx]}`;
}

function formatSpeed(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return "-";
  return `${formatBytes(n)}/s`;
}

function formatEta(seconds) {
  if (seconds == null) return "-";
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) return "-";

  const total = Math.round(n);
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}m ${String(s).padStart(2, "0")}s`;
  }
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

function formatProgress(d) {
  const done = Number(d && d.bytesDone) || 0;
  const total = Number(d && d.bytesTotal) || 0;
  if (total > 0) {
    const pct = Math.round(Math.max(0, Math.min(100, (done / total) * 100)));
    return `${formatBytes(done)} / ${formatBytes(total)} (${pct}%)`;
  }
  if (d && d.state === "done" && done > 0) {
    return formatBytes(done);
  }
  return `${formatBytes(done)} / ?`;
}

function formatDownloadDetail(d) {
  const lines = [
    `ID: ${d.id ?? "-"}`,
    `State: ${d.state ?? "-"}`,
    `Progress: ${formatProgress(d)}`,
    `Speed: ${formatSpeed(d.speed)}`,
    `ETA: ${formatEta(d.eta)}`,
    `Path: ${d.path || d.targetPath || d.filename || "-"}`,
    `URL: ${d.url || "-"}`,
  ];
  if (d.limit > 0) lines.push(`Limit: ${formatSpeed(d.limit)}`);
  if (d.connections > 0) {
    lines.push(
      d.maxConnections > 0
        ? `Connections: ${d.connections} / ${d.maxConnections}`
        : `Connections: ${d.connections}`
    );
  }
  if (d.error) lines.push(`Error: ${d.error}`);
  return lines.join("\n");
}

function formatDownloadTable(list) {
  if (!Array.isArray(list) || list.length === 0) return "No downloads.";

  const header = ["ID", "STATE", "PROGRESS", "SPEED", "ETA", "PATH"];
  const rows = list.map((d) => [
    String(d.id ?? "-"),
    String(d.state ?? "-"),
    formatProgress(d),
    formatSpeed(d.speed),
    formatEta(d.eta),
    String(d.path || d.filename || d.targetPath || "-"),
  ]);

  const widths = header.map((col, idx) =>
    Math.max(col.length, ...rows.map((r) => r[idx].length))
  );

  const renderRow = (row) =>
    row
      .map((cell, idx) => (idx < row.length - 1 ? cell.padEnd(widths[idx]) : cell))
      .join("  ");

  return [renderRow(header), ...rows.map(renderRow)].join("\n");
}

function formatError(err, { json = false } = {}) {
  const message = err && err.message ? String(err.message) : String(err);
  const code = (err && err.code) || "ERROR";
  const exitCode = err && typeof err.exitCode === "number" ? err.exitCode : EXIT.GENERAL;

  if (json) {
    const payload = { error: message, code, exitCode };
    if (err && err.download) payload.download = err.download;
    return JSON.stringify(payload);
  }

  let out = `Error: ${message}`;
  if (err && err.download) {
    const id = err.download.id ?? "-";
    const state = err.download.state ?? "-";
    out += `\nDownload: ${id} (${state})`;
  }
  return out;
}

const DOWNLOAD_SCHEMA = `{
  id: string, url: string, title: string, filename: string,
  state: "queued" | "downloading" | "paused" | "done" | "error" | "cancelled" | "scheduled" | "merging" | "converting",
  bytesDone: number, bytesTotal: number, progress: number,
  speed: number, eta: number | null,
  path: string | null, targetPath: string | null, dir: string,
  connections: number, maxConnections: number | null, limit: number,
  resumable: boolean | null, error: string,
  created: number | null, finished: number | null
}`;

const ROOT_HELP = `downy - Command-line interface for the Downy download manager

Downy CLI connects to a running Downy desktop instance over its local loopback
API. If Downy is not running, the CLI automatically starts it in the tray and
waits until the API is ready (disable with --no-start or DOWNY_NO_AUTOSTART=1).

Usage:
  downy [global options] <command> [command options]

Commands:
  add <url>          Queue a new HTTP(S) download
  list               List downloads with optional status filter and limit
  status <id>        Show full details for one download
  pause <id|--all>   Pause one download or all active downloads
  resume <id|--all>  Resume one paused download or all paused downloads
  cancel <id>        Cancel a download
  remove <id>        Take a download off the list
  clear              Clear finished and failed downloads off the list
  wait <id>          Block until a download finishes, fails, or is cancelled
  completion <shell> Print a tab completion script (shell: powershell)
  help [command]     Show help for the CLI or a specific command

Global options:
  --json             Force JSON output on stdout (and JSON errors on stderr)
  --no-json          Force human-readable output even when stdout is piped
  --port <N>         Override Downy loopback API port (1..65535)
  --no-start         Fail instead of auto-starting Downy if not running
  -h, --help         Show help and exit 0
  -v, --version      Show version and exit 0

JSON output behavior:
  --json forces JSON. When stdout is not a TTY (piped/captured by an agent),
  stdout automatically emits a single JSON value. Pass --no-json to force plain
  text. --help and completion always print plain text (even with --json).
  Errors are always written to stderr (as JSON when in JSON mode) and nothing
  is written to stdout on failure. Never prompts or reads stdin.

Rate format (--limit on add):
  0                  No per-download limit (global speed limit still applies)
  <number>[unit]     Base-1024 bytes/sec. Accepted case-insensitive suffixes:
                     b, k, kb, kib, m, mb, mib, g, gb, gib (optional /s;
                     bit rates like 5Mbps are rejected)
                     Examples: 500K, 2M, 1.5MB/s, 2MiB/s, 1024B/s, 512000
  Valid range:       0 or 1024 B/s (1 KB/s) through 1099511627776 B/s (1 TB/s)

Note: --timeout on add requires --wait.

Exit codes:
  0  Success
  1  General error
  2  Usage / invalid argument error
  3  App unreachable (Downy not running, failed to start, or auth error)
  4  Bad URL (must be http:// or https://)
  5  Download failed (probe/network error, web page instead of file, error/cancelled)
  6  Not found (download ID does not exist)
  7  Wait timed out (download is still running; call wait again)

Environment variables:
  DOWNY_PORT             Override loopback API port
  DOWNY_USER_DATA        Override Downy user data directory (applies only when running
                         Downy from source; installed builds ignore it)
  DOWNY_APP              Override Downy executable path for auto-start
  DOWNY_NO_AUTOSTART     Set to 1/true to disable auto-starting Downy
  DOWNY_START_TIMEOUT_MS Max milliseconds to wait for Downy auto-start

Examples:
  downy add https://example.com/file.zip
  downy add https://example.com/file.zip --dir ./out --name archive.zip --wait
  downy add https://example.com/big.iso -c 8 -l 2M --wait --timeout 300 --json
  downy list --status downloading --json
  downy status abc123 --json
  downy pause --all
  downy resume abc123
  downy cancel abc123
  downy remove abc123
  downy clear --status done
  downy wait abc123 --timeout 120 --json`;

const COMMAND_HELP = Object.freeze({
  add: `Usage:
  downy add <url> [options]

Queue a new HTTP(S) download in Downy.

For direct http:// and https:// file links only. Web pages (such as YouTube
video pages) are rejected with exit code 5.

Arguments:
  <url>                 Direct HTTP or HTTPS file URL to download (required)

Options:
  -d, --dir <path>      Destination directory (resolved relative to cwd; no UNC paths)
  -n, --name <file>     Output filename (no / or \\ path separators)
  -c, --connections <N> Parallel connections per download (integer 1..32)
  -l, --limit <rate>    Per-download speed cap in bytes/sec (e.g. 500K, 2M, 1.5MB/s;
                        0 = no per-download limit; global limit still applies)
  -w, --wait            Block until the download reaches a terminal state
      --timeout <sec>   Timeout in seconds when waiting (requires --wait; positive number)

Without --timeout, --wait blocks indefinitely if the download is paused or
scheduled. Agents should pass --timeout.

PowerShell note:
  Under PowerShell's default Restricted execution policy, downy resolves to
  downy.ps1 and is blocked. Either call downy.cmd explicitly (protecting "&"
  from cmd.exe):
    downy.cmd --% add "https://example.com/file.zip?a=1&b=2"
    downy.cmd add '"https://example.com/file.zip?a=1&b=2"'
  Or enable local scripts once for your user:
    Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
  after which plain downy passes "&" cleanly via downy.ps1.

Output:
  Human (no --wait):    Download ID on a single line
  Human (with --wait):  Multi-line download detail summary
  JSON:                 Download object:
${DOWNLOAD_SCHEMA}

Exit codes:
  0  Added (or completed when --wait is used)
  2  Missing URL, extra arguments, or invalid option value
  3  App unreachable
  4  Invalid URL (not http:// or https://)
  5  Download failed, web page instead of file, or was cancelled
  7  Wait timed out (download is still running; call wait again)

Examples:
  downy add https://example.com/file.zip
  downy add https://example.com/file.zip -d ./downloads -n out.zip -c 4 -l 2MB/s
  downy add https://example.com/file.zip --wait --timeout 180 --json
  downy.cmd --% add "https://example.com/file.zip?a=1&b=2"`,

  list: `Usage:
  downy list [options]

List downloads managed by Downy.

Options:
  -s, --status <state[,state...]>
                        Filter by one or more comma-separated lowercase states
                        (queued, scheduled, downloading, merging, converting,
                        paused, done, error, cancelled)
  -l, --limit <N>       Maximum number of rows to return (integer 0..1000)

When both --status and --limit are supplied, Downy CLI fetches the full list,
filters by status first, and then slices to <N>.

Output:
  Human:  Aligned table (ID, STATE, PROGRESS, SPEED, ETA, PATH), or "No downloads."
  JSON:   Array of download objects: Download[]
${DOWNLOAD_SCHEMA}

Exit codes:
  0  Success
  2  Invalid option value or unexpected positional argument
  3  App unreachable

Examples:
  downy list
  downy list --status downloading --json
  downy list --status paused,error --json
  downy list --status done --limit 5 --json`,

  status: `Usage:
  downy status <id>

Show full status and metadata for a single download.

Arguments:
  <id>  Download ID (required)

Output:
  Human:  Multi-line detail (ID, State, Progress, Speed, ETA, Path, URL, plus
          Limit, Connections, and Error when present)
  JSON:   Download object:
${DOWNLOAD_SCHEMA}

Exit codes:
  0  Success
  2  Missing or extra arguments
  3  App unreachable
  6  Download ID not found

Examples:
  downy status abc123
  downy status abc123 --json`,

  pause: `Usage:
  downy pause <id>
  downy pause --all

Pause a single download or all active downloads. Specify either <id> or --all.

Arguments:
  <id>   Download ID to pause

Options:
  --all  Pause all active downloads

Output:
  Human:  "Paused <id>." (or "Download <id> is <state>." if not paused), or
          "Paused all downloads (<count>)."
  JSON:   Download object (single) or { ok: true, action: "pause", all: true, count: number }

Exit codes:
  0  Success
  2  Missing both <id> and --all, specifying both, or extra arguments
  3  App unreachable
  6  Download ID not found

Examples:
  downy pause abc123
  downy pause --all --json`,

  resume: `Usage:
  downy resume <id>
  downy resume --all

Resume a single paused download or all paused downloads. Specify either <id> or --all.

Arguments:
  <id>   Download ID to resume

Options:
  --all  Resume all paused downloads

Output:
  Human:  "Resumed <id> (<state>)." (or "Download <id> is <state>." if not
          queued or downloading), or "Resumed all paused downloads (<count>)."
  JSON:   Download object (single) or { ok: true, action: "resume", all: true, count: number }

Exit codes:
  0  Success
  2  Missing both <id> and --all, specifying both, or extra arguments
  3  App unreachable
  6  Download ID not found

Examples:
  downy resume abc123
  downy resume --all --json`,

  cancel: `Usage:
  downy cancel <id>

Cancel a download.

Arguments:
  <id>  Download ID to cancel (required)

Output:
  Human:  "Cancelled <id>." (or "Download <id> is <state>." if not cancelled)
  JSON:   Download object:
${DOWNLOAD_SCHEMA}

Exit codes:
  0  Success
  2  Missing or extra arguments
  3  App unreachable
  6  Download ID not found

Examples:
  downy cancel abc123
  downy cancel abc123 --json`,

  remove: `Usage:
  downy remove <id>

Take a download off the list. Finished files stay on disk, but an unfinished
download loses its partial data. Cancel a running download first.

Arguments:
  <id>  Download ID to remove (required)

Output:
  Human:  "Removed <id>."
  JSON:   Download object as it was before removal:
${DOWNLOAD_SCHEMA}

Exit codes:
  0  Success
  1  Download is still running
  2  Missing or extra arguments
  3  App unreachable
  6  Download ID not found

Examples:
  downy remove abc123
  downy remove abc123 --json`,

  clear: `Usage:
  downy clear [--status done|failed]

Clear finished and failed downloads off the list. Finished files stay on
disk. With --status, clear only finished downloads (done) or only error and
cancelled ones (failed).

Options:
  -s, --status <state>  Only clear done, or only clear failed

Output:
  Human:  "Cleared <count> finished and failed downloads from the list."
          (wording follows --status when given)
  JSON:   { ok: true, action: "clear", status: "done" | "failed" | null, count: number }

Exit codes:
  0  Success
  2  Extra arguments, or a --status other than done or failed
  3  App unreachable

Examples:
  downy clear
  downy clear --status done
  downy clear --status failed --json`,

  wait: `Usage:
  downy wait <id> [options]

Block until a download reaches a terminal state (done, error, or cancelled).

Without --timeout, wait blocks indefinitely if the download is paused or
scheduled. Agents should pass --timeout.

Arguments:
  <id>             Download ID to wait for (required)

Options:
  --timeout <sec>  Maximum seconds to wait (positive number)

Output:
  Human:  Multi-line download detail summary
  JSON:   Download object:
${DOWNLOAD_SCHEMA}

Exit codes:
  0  Download completed (state "done")
  2  Missing/extra arguments or invalid --timeout
  3  App unreachable
  5  Download failed or was cancelled
  6  Download ID not found
  7  Wait timed out (download is still running; call wait again)

Examples:
  downy wait abc123
  downy wait abc123 --timeout 120 --json`,

  completion: `Usage:
  downy completion powershell

Print a script that completes downy commands and options when you press Tab in
Windows PowerShell 5.1 or PowerShell 7. It does not start or contact Downy.

Arguments:
  <shell>  powershell (required)

Setup:
  Add this line to your PowerShell profile (notepad $PROFILE), then open a new
  terminal:
    downy completion powershell | Out-String | Invoke-Expression

Output:
  The script as plain text (even with --json)

Exit codes:
  0  Success
  2  Missing or unknown shell, or extra arguments

Examples:
  downy completion powershell
  downy completion powershell | Out-String | Invoke-Expression`,
});

function helpText(command = null) {
  if (command && Object.prototype.hasOwnProperty.call(COMMAND_HELP, command)) {
    return COMMAND_HELP[command];
  }
  return ROOT_HELP;
}

module.exports = {
  formatBytes,
  formatSpeed,
  formatEta,
  formatDownloadDetail,
  formatDownloadTable,
  formatError,
  helpText,
};
