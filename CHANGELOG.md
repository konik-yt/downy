# Changelog

What changed for people who use Downy. The Release workflow copies the section for the version it builds into the GitHub release.

## Unreleased

### Added

- Right-clicking a file link in Chrome has a "Download with Downy" item that sends the link to Downy with the page's cookies and referrer, even when "Catch Chrome downloads" is turned off.
- Folder rules, in Settings, Saving. Send files to a folder of their own by type (such as Documents), by extension or by website, such as PDFs to `Documents` or everything from github.com to `Dev`. The confirm window shows the folder before the download starts, and you can still pick another one there.
- Finished downloads can be sorted by newest, name or largest size.
- `downy completion powershell` prints a script that completes `downy` commands and their options when you press Tab in PowerShell. [docs/agents.md](docs/agents.md#tab-completion-in-powershell) has the setup.
- Finished downloads have a Verify checksum button. Paste the SHA-256 from the download page and Downy says whether the file matches.
- Downy checks the free disk space before a download starts. A file that doesn't fit fails right away with a message that names the drive, the space the file needs and the space that is free. The same message shows when the disk fills up during a download, and Retry goes on from there once you have freed some space.
- Downloads wait for the connection instead of failing when the internet drops. Active downloads show "Waiting for connection", keep their saved progress, hold the rest of the queue, and continue on their own when the connection returns. You can still pause, cancel or remove a waiting download, and the wait survives an app restart.

### Fixed

- The Download and schedule buttons next to the link box take the first click. While the list had downloads, a click could be lost because the buttons moved up as you pressed.
- Closing the sleep or shut down countdown now cancels it, and the countdown always shows first, also right after a restart. Downy saves your downloads before it shuts Windows down.
- Two downloads that finish at the same moment under the same name no longer overwrite or delete each other's file. Unpacking one file from a ZIP no longer deletes a file that another program saved under that name.
- Settings closes again when the speed limit is under 1 MB/s or a schedule time is empty. Selecting text in it and letting go outside no longer closes it.
- A file left out of the confirm window no longer puts its name or ZIP file list on the next one, and cancelling right after you click Download works.
- The link, paste and playlist pickers no longer add downloads twice or get stuck after a failed check.
- YouTube downloads work when Deno or Node was installed by winget but is not on PATH.
- Videos without sound offer every quality, generated captions no longer go missing on some videos, and pasted YouTube embed links work.
- Downy forgets a site's cookies after use, and deletes cookie files left behind by a crash.
- Clicking a notification finds files far down the Finished list, and an expanded day stays expanded when another file finishes.
- A damaged value in `settings.json` no longer breaks the other settings.
- The Download this video menu no longer hangs on "Reading formats…" after an error, and the extension popup no longer shows blank sizes and speeds.
- Videos and links in incognito tabs use the incognito window's cookies, never your normal profile's.
- `downy` shows sizes such as 100 KB correctly instead of as 1 KB, reports a wrong `DOWNY_APP` path, and reads `DOWNY_` variables from WSL.
- `downy` keeps quotes and empty arguments on PowerShell 7.0 and 7.1.

### Changed

- The extension needs Chrome 102 or later.
- The local API answers 400 to a request body that is not a JSON object, and no longer has `/api/remove` and `/api/clear`, which nothing used. `/api/cli/remove` and `/api/cli/clear` stay.

## 3.5.3

### Added

- Finished, failed and cancelled downloads have a Copy link button that puts the download's link on the clipboard.

Thanks to [@veershah90210-alt](https://github.com/veershah90210-alt) for the Copy link button.

## 3.5.2

### Added

- `downy clear` takes finished and failed downloads off the list from the command line, with `--status done` or `--status failed` to clear only one kind. Finished files stay on disk.

### Changed

- `downy list --status` takes several statuses separated by commas, such as `--status paused,error`. A status that does not exist is now refused with the list of valid ones.
- The extension popup shows "Scheduled" for scheduled downloads and sizes up to TB, and its empty list mentions the link grabber.

Thanks to [@NeonKern3l](https://github.com/NeonKern3l) for `downy clear`, [@veershah90210-alt](https://github.com/veershah90210-alt) for the status filter, and [@jaysinghrajpurohit913-stack](https://github.com/jaysinghrajpurohit913-stack) for the popup changes and new tests for batch names.

## 3.5.1

### Added

- The Failed tab has a search box, like Finished. While you search, the retry button retries only the files that match.
- `downy remove <id>` takes a download off the list from the command line.
- The link grabber now groups AZW3, CBZ, CBR and Markdown files under Documents, JXL under Images, and AIFF and MID under Audio.
- Ctrl+1, Ctrl+2 and Ctrl+3 switch to Downloads, Finished and Failed.

### Fixed

- Downy starts again when a saved time in its downloads list is damaged. Before, it could crash while loading the list.

Thanks to [@KangW1201](https://github.com/KangW1201), who built all four additions and found the crash.

## 3.5.0

### Added

- The `downy` command line tool, for scripts and AI agents. It adds, lists, pauses, resumes, cancels and waits for downloads, prints JSON, and starts Downy in the tray when it isn't running. The installer puts it on your PATH. See [docs/agents.md](https://github.com/konik-yt/downy/blob/main/docs/agents.md).
- A one-command install for PowerShell: `irm https://konik-yt.github.io/downy/install.ps1 | iex`
- The MIT license, a contributing guide and issue templates.

## 3.4.2

### Added

- Paste several links at once, or drop a `.txt` file of links, and pick which ones to download.
- Chrome downloads that only work inside the browser finish in Chrome, then move into Downy's folder and Finished list.
- The [website](https://konik-yt.github.io/downy/), with an interactive simulation of the downloader.

### Fixed

- Downloads from more servers that handle Range requests or redirects badly.

## 3.4.1

### Added

- Grab links to files on this page, in the extension popup.
- A warning before you download something you already have.
- Color themes: Original, Ice and Rose.

### Changed

- Downy runs on Electron 45, and long Finished lists render a hundred rows at a time.

## 3.4.0

### Added

- YouTube playlists and channels.
- Subtitles, embedded in the video or saved as `.srt` files.
- Speed limits for all downloads together and for each one.
- A download schedule, with sleep or shut down when it finishes.
- Search in the Finished tab.

Older versions are on the [releases page](https://github.com/konik-yt/downy/releases).
