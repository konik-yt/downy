# Downy CLI for scripts and AI agents

`downy` lets scripts and AI agents (Claude Code, Codex, Gemini CLI, PowerShell, bash) queue, inspect, pause, resume, cancel, remove, clear finished and failed downloads, and wait on file downloads through Downy's multi-connection downloader.

## How it works

The CLI talks to Downy's local loopback HTTP API at `http://127.0.0.1:9614`, sending the token from `%APPDATA%\Downy\api-token` (falling back to `token` in `%APPDATA%\Downy\Chrome extension\token.json`).

- Never prompts for confirmation.
- Never steals window focus.
- If Downy is not running, the CLI starts it in the system tray (`--tray`) and waits for the API to come up (up to 15 seconds by default). Pass `--no-start` or set `DOWNY_NO_AUTOSTART=1` to fail fast instead.
- Uses `node` if it is on `PATH`; otherwise runs the CLI through Downy's bundled Electron binary with `ELECTRON_RUN_AS_NODE=1`. When Node.js is not installed and `downy.ps1` uses the bundled `Downy.exe` fallback, stdout is redirected so the CLI defaults to JSON; pass `--no-json` for human-readable text.

## Putting `downy` on PATH

### Installer (`Downy-Setup-<version>.exe`)

The installer automatically adds `<InstallDir>\resources\bin` to the installing user's `PATH` (`HKCU\Environment\Path`) and broadcasts the change. Open a new terminal to pick it up. Uninstalling removes that entry. On an all-users install, other accounts need to add `<InstallDir>\resources\bin` to their `PATH` manually.

### Portable / unpacked build (`win-unpacked`)

Run it directly:

```powershell
C:\path\to\Downy\resources\bin\downy.cmd --version
```

Or add `resources\bin` to your user `PATH` in PowerShell (open a new terminal afterward):

```powershell
$bin = "C:\path\to\Downy\resources\bin"
$current = [Environment]::GetEnvironmentVariable("Path", "User")
$parts = @()
if ($current) { $parts = $current -split ';' | Where-Object { $_ } }
if ($parts -notcontains $bin) {
  [Environment]::SetEnvironmentVariable("Path", (($parts + $bin) -join ';'), "User")
}
```

In Git Bash, MSYS2, or WSL, `resources/bin/downy` is the matching POSIX shell wrapper. Under WSL it prefers Windows `Downy.exe` (via `wslpath` and `WSLENV`) so it reads Windows `%APPDATA%\Downy\api-token` and talks to Windows Downy; Linux `node` on WSL cannot reach `%APPDATA%\Downy`. Under WSL, `--dir` must be a Windows path (for example `--dir "$(wslpath -w ./out)"`), since the Windows process receives a `\\wsl.localhost\...` working directory for relative paths.

### URLs with `&` in PowerShell

`resources\bin` ships `downy.ps1` alongside `downy.cmd`. PowerShell resolves `downy` to `downy.ps1` before `downy.cmd`; under Windows PowerShell's default `Restricted` execution policy, `downy` is blocked with a `PSSecurityException` instead of falling back to `downy.cmd`.

You have two options:

1. Call `downy.cmd` explicitly — and for URLs containing `&`, protect `&` from `cmd.exe`:

   ```powershell
   downy.cmd --% add "https://example.com/file.zip?a=1&b=2"
   # or:
   downy.cmd add '"https://example.com/file.zip?a=1&b=2"'
   ```

2. Or allow local scripts once for your user:

   ```powershell
   Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
   ```

   After that, plain `downy add "https://example.com/file.zip?a=1&b=2"` runs via `downy.ps1` and passes `&` cleanly.

Note: PowerShell consumes `--` before `downy.ps1` sees it; use `downy.cmd` if you need to pass `--`.

### Tab completion in PowerShell

`downy completion powershell` prints a script that completes command names and the options of each command when you press Tab. It works in Windows PowerShell 5.1 and PowerShell 7, for `downy`, `downy.cmd` and `downy.ps1`.

1. Open your profile. The first line creates it if it does not exist yet:

   ```powershell
   if (-not (Test-Path $PROFILE)) { New-Item -ItemType File -Force $PROFILE }
   notepad $PROFILE
   ```

2. Add this line and save:

   ```powershell
   downy completion powershell | Out-String | Invoke-Expression
   ```

3. Open a new terminal, type `downy` and a space, and press Tab.

Windows PowerShell and PowerShell 7 have separate profiles, so do this in each one you use. A profile is a script, so PowerShell's `Restricted` execution policy blocks it. The `Set-ExecutionPolicy` line above allows it.

The profile line runs the CLI once per new terminal, so the names always match the installed version. Pressing Tab does not run the CLI, start Downy or call its API, and download ids are not completed.

Windows PowerShell 5.1 does not ask for completions when the word is only `--` or starts with a single dash, such as `-l`. Press Tab after a space to see every option (`downy add` and a space), or type the first letter (`downy add --l`).

### Running from source

Invoke it directly with Node:

```powershell
node app/src/cli/downy.js --help
```

Or add `app\bin` to your `PATH` to use `downy` from any folder.

## Quick examples

### Queue and wait for a file (with JSON output)

PowerShell:

```powershell
$json = downy add "https://example.com/archive.zip" `
  --dir "D:\Downloads" `
  --name "archive.zip" `
  --connections 8 `
  --limit 2M `
  --wait `
  --timeout 300 `
  --json
if ($LASTEXITCODE -ne 0) { throw "downy failed with exit code $LASTEXITCODE" }
$dl = $json | ConvertFrom-Json
$dl.path
```

bash (with `jq`):

```sh
result=$(downy add "https://example.com/archive.zip" \
  --dir "D:/Downloads" \
  --name "archive.zip" \
  --connections 8 \
  --limit 2M \
  --wait \
  --timeout 300 \
  --json) || exit $?
echo "$result" | jq -r '.path'
```

### Add in the background, then poll or wait

```sh
id=$(downy add "https://example.com/big.iso" --json | jq -r '.id')
downy status "$id" --json
downy wait "$id" --timeout 600 --json
```

### Pause, resume, cancel, remove, and clear

```sh
downy pause "$id"
downy resume "$id"
downy pause --all
downy resume --all
downy cancel "$id"
downy remove "$id"
downy clear
downy clear --status done
```

### List downloads

```sh
downy list
downy list --status downloading --limit 20
downy list --status paused,error --json
downy list --status done --limit 5 --json
```

### Checking exit codes in scripts

bash:

```sh
downy add "$URL" --wait --json > out.json 2> err.json
code=$?
case "$code" in
  0) jq -r '.path' out.json ;;
  4) echo "Bad URL" >&2; exit 4 ;;
  5) jq -r '.error' err.json >&2; exit 5 ;;
  7) echo "Wait timed out; download is still running" >&2; exit 7 ;;
  *) echo "downy failed (exit $code)" >&2; exit "$code" ;;
esac
```

PowerShell:

```powershell
$out = downy add $url --wait --json 2> err.json
switch ($LASTEXITCODE) {
  0 { ($out | ConvertFrom-Json).path }
  4 { Write-Error "Bad URL"; exit 4 }
  5 { Write-Error ((Get-Content err.json -Raw | ConvertFrom-Json).error); exit 5 }
  7 { Write-Warning "Wait timed out; download is still running"; exit 7 }
  default { Write-Error "downy failed (exit $LASTEXITCODE)"; exit $LASTEXITCODE }
}
```

## Command reference

```text
downy add <url> [--dir <path>] [--name <file>] [--connections N] [--limit <rate>] [--wait] [--timeout <sec>]
downy list [--status <state[,state...]>] [--limit N]
downy status <id>
downy pause <id|--all>
downy resume <id|--all>
downy cancel <id>
downy remove <id>
downy clear [--status done|failed]
downy wait <id> [--timeout <sec>]
downy completion powershell
```

- `add <url>`: queue a direct `http://` or `https://` file link. Web pages (including YouTube video pages) are rejected with exit code `5`. Without `--dir`, the file goes into `Downloads` or where a folder rule in Settings sends it, so read `path` in the output. With `--wait`, blocks until the download reaches `done`, `error`, or `cancelled` (or `--timeout` seconds elapse). Without `--timeout`, waiting blocks indefinitely if a download is paused or scheduled — pass `--timeout` in automated agents.
- `list`: list downloads. Filter by `--status <state[,state...]>` (comma-separated, spaces around commas allowed) or cap the count with `--limit N`.
- `status <id>`: print the current state of one download.
- `pause <id|--all>`: pause one download or every active download.
- `resume <id|--all>`: resume one download or every paused download.
- `cancel <id>`: cancel a download.
- `remove <id>`: take a download off the list. Finished files stay on disk, but an unfinished download loses its partial data. A running download is refused with exit code `1`: cancel it first.
- `clear [--status done|failed]`: clear finished and failed downloads off the list, and print how many were cleared. `--status done` clears only finished downloads, `--status failed` clears only error and cancelled ones. Finished files stay on disk.
- `wait <id>`: block until a download reaches `done`, `error`, or `cancelled` (or `--timeout` seconds elapse). Without `--timeout`, waiting blocks indefinitely if a download is paused or scheduled — pass `--timeout` in automated agents.
- `completion powershell`: print the [tab completion script](#tab-completion-in-powershell) for PowerShell. It is always plain text, even with `--json`, and it does not start Downy or call its API.

Download states are: `queued`, `scheduled`, `downloading`, `merging`, `converting`, `paused`, `done`, `error`, `cancelled`.

### Global flags

| Flag | Description |
| --- | --- |
| `--json` | Force JSON output even when stdout is a TTY |
| `--no-json` | Force human-readable text output even when stdout is piped |
| `--port <N>` | Override Downy's local API port (default `9614`, or `DOWNY_PORT`) |
| `--no-start` | Do not launch Downy automatically if it is not running |
| `-h`, `--help` | Show help and exit |
| `-v`, `--version` | Show version and exit |

## Speed limit format (`--limit`)

- `0` removes only the per-download cap (the global speed limit in Settings still applies).
- Otherwise specify a rate between `1024 B/s` and `1 TB/s` in base-1024 bytes/sec.
- Supported suffixes (optional `/s`): `B`, `K`, `KB`, `KiB`, `M`, `MB`, `MiB`, `G`, `GB`, `GiB`. Bit-rate suffixes like `5Mbps` are rejected.
- Examples: `500K`, `2M`, `1.5MB/s`, `1048576`.

## JSON output format

JSON mode turns on automatically when stdout is not a TTY. Pass `--json` to force JSON in an interactive terminal, or `--no-json` to force human text when piping.

### Download object

Commands that return a download (`add`, `status`, `pause <id>`, `resume <id>`, `cancel`, `remove`, `wait`) emit an object with these fields (and `list` emits an array of them):

```json
{
  "id": "abc123",
  "url": "https://example.com/archive.zip",
  "title": "archive.zip",
  "filename": "archive.zip",
  "state": "done",
  "bytesDone": 1048576,
  "bytesTotal": 1048576,
  "progress": 1,
  "speed": 0,
  "eta": null,
  "path": "D:\\Downloads\\archive.zip",
  "targetPath": "D:\\Downloads\\archive.zip",
  "dir": "Other",
  "connections": 8,
  "maxConnections": 8,
  "limit": 0,
  "resumable": true,
  "error": "",
  "created": 1734667200000,
  "finished": 1734667204000
}
```

| Field | Type | Description |
| --- | --- | --- |
| `id` | string | Download identifier |
| `url` | string | Source URL |
| `title` | string | Display title |
| `filename` | string | File name |
| `state` | string | Current status (`queued`, `scheduled`, `downloading`, `merging`, `converting`, `paused`, `done`, `error`, `cancelled`) |
| `bytesDone` | number | Bytes downloaded so far |
| `bytesTotal` | number | Expected total bytes (`0` if unknown) |
| `progress` | number | Progress fraction (`0` to `1`) |
| `speed` | number | Current transfer speed in bytes/sec |
| `eta` | number \| null | Estimated seconds remaining, or `null` |
| `path` | string \| null | Output path (final path once finished) |
| `targetPath` | string \| null | Planned destination path |
| `dir` | string | Folder label inside Downy (for example `Downloads`, or `Other` for custom folders) |
| `connections` | number | Active connections |
| `maxConnections` | number \| null | Configured connection count |
| `limit` | number | Per-download speed limit in bytes/sec (`0` = unlimited) |
| `resumable` | boolean \| null | Whether the server supports Range requests |
| `error` | string | Error message when `state` is `error` (empty otherwise) |
| `created` | number \| null | Creation timestamp |
| `finished` | number \| null | Completion timestamp |

`clear` returns the count it cleared (`status` is `null` when both were cleared):

```json
{
  "ok": true,
  "action": "clear",
  "status": "done",
  "count": 2
}
```

Bulk `pause --all` and `resume --all` return:

```json
{
  "ok": true,
  "action": "pause",
  "all": true,
  "count": 2
}
```

### Error format (stderr)

When a command fails in JSON mode, it writes a JSON object to stderr:

```json
{
  "error": "Download was cancelled: abc123",
  "code": "DOWNLOAD_FAILED",
  "exitCode": 5,
  "download": {
    "id": "abc123",
    "state": "cancelled"
  }
}
```

`download` is included only when a specific download failed, was cancelled, or timed out while waiting.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | General error |
| `2` | Usage or invalid option error |
| `3` | App unreachable (Downy not running, could not start, or API token mismatch) |
| `4` | Bad URL (must be `http://` or `https://`) |
| `5` | Download failed (probe or network failure, HTML page instead of a file, or `error` or `cancelled` state) |
| `6` | Not found (download ID does not exist) |
| `7` | Wait timed out — download is still running; call `wait` again to continue waiting (error code `WAIT_TIMEOUT`) |

## Environment variables

| Variable | Description |
| --- | --- |
| `DOWNY_PORT` | Local API port (default `9614`). Overridden by `--port`. |
| `DOWNY_USER_DATA` | Path to Downy's user data folder where `api-token` is stored (default `%APPDATA%\Downy`). Ignored by installed builds (only applies when running Downy from source). |
| `DOWNY_APP` | Explicit path to `Downy.exe` to launch when auto-starting. From WSL, give a Windows path here and in `DOWNY_USER_DATA`. |
| `DOWNY_NO_AUTOSTART` | Set to `1` to disable auto-starting Downy when it is not running. |
| `DOWNY_START_TIMEOUT_MS` | Milliseconds to wait for an auto-started Downy instance to answer `/api/status` (default `15000`). |
