const path = require("path");
const fs = require("fs");
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, Notification, nativeImage, clipboard, screen } = require("electron");
const tools = require("./tools");
const { InfoCache, isYoutubeUrl, isHttpUrl, isSingleVideo, singleVideoId, playlistUrl, quality, publicQualities, buildOptions, publicOptions, storyboard } = require("./formats");
const { Settings } = require("./settings");
const { Manager } = require("./manager");
const { Scheduler } = require("./scheduler");
const { realPower } = require("./power");
const { startServer, PORT } = require("./server");
const { ExtensionCopy, openChrome } = require("./extension");
const { Updater } = require("./updater");
const { Installer } = require("./installer");
const { Prompts } = require("./prompt");
const { parseClip } = require("./clip");
const { readZip, zipView, chooseEntries } = require("./zip");
const { parsePaste, MAX_LINKS } = require("./grab");
const subtitles = require("./subtitles");
const { fromApp, lockDown } = require("./guard");
const { testVar } = require("./dev");
const { ListDelta } = require("./delta");
const { ChecksumCheck } = require("./checksum");

const ASSETS = path.join(__dirname, "..", "renderer", "assets");
const WEB_PREFERENCES = { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true };

app.setAppUserModelId("dev.downy.app");
if (testVar("DOWNY_USER_DATA")) app.setPath("userData", testVar("DOWNY_USER_DATA"));
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Opened from a shortcut, Downy starts in its install folder, which users cannot write to
  // under Program Files. Child processes inherit this folder, and yt-dlp writes temp files
  // into it when testing formats, so move to the data folder.
  try {
    fs.mkdirSync(app.getPath("userData"), { recursive: true });
    process.chdir(app.getPath("userData"));
  } catch {}
  let win = null;
  const listDelta = new ListDelta();
  const checksum = new ChecksumCheck((id) => manager.get(id));
  let countdownWin = null;
  let tray = null;
  let quitting = false;
  let lastLogin = null;
  let settings, cache, manager, scheduler, extension, updater, installer, prompts;
  let restartForUpdate = false;
  const startTray = process.argv.includes("--tray");
  const startHidden = startTray || process.argv.includes("--hidden");

  const icon = (name) => nativeImage.createFromPath(path.join(ASSETS, name));

  // Covers the main window and every confirm window. The main window then opens
  // web links in the browser with its own handler.
  app.on("web-contents-created", (_e, contents) => lockDown(contents));

  function createWindow() {
    // For testing: DOWNY_WINDOW_SIZE=960x700 opens the window at another size.
    const [w, h] = (/^\d+x\d+$/.test(testVar("DOWNY_WINDOW_SIZE") || "") ? testVar("DOWNY_WINDOW_SIZE") : "1180x760").split("x").map(Number);
    win = new BrowserWindow({
      width: w,
      height: h,
      minWidth: 820,
      minHeight: 540,
      show: false,
      frame: false,
      backgroundColor: "#000000",
      title: "Downy",
      icon: icon("icon.png"),
      webPreferences: WEB_PREFERENCES,
    });
    win.removeMenu();
    // A new or reloaded page has no rows yet, so the next update sends all of them.
    win.webContents.on("did-start-loading", () => listDelta.reset());
    win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
    win.once("ready-to-show", () => {
      if (!startHidden || (!startTray && !settings.get().onboarded)) win.show(); // the first run always shows the welcome screen
    });
    if (testVar("DOWNY_SCREENSHOT")) {
      const page = win.webContents;
      const shoot = async (n) => {
        const img = await page.capturePage();
        fs.writeFileSync(`${testVar("DOWNY_SCREENSHOT")}-${n}.png`, img.toPNG());
      };
      let n = 0;
      page.on("console-message", (e) => console.log("[renderer]", e.message));
      page.once("did-finish-load", () => {
        const timers = [
          setTimeout(() => shoot(n++), 1500),
          setInterval(() => shoot(n++), Number(testVar("DOWNY_SCREENSHOT_EVERY")) || 4000),
        ];
        if (testVar("DOWNY_EVAL")) timers.push(setTimeout(() => page.executeJavaScript(testVar("DOWNY_EVAL")), 800));
        win?.once("closed", () => timers.forEach(clearTimeout)); // clears the interval too
      });
    }
    win.on("close", (e) => {
      if (!quitting && settings.get().closeToTray) {
        e.preventDefault();
        win.hide();
      }
    });
    win.on("closed", () => {
      win = null;
      checksum.cancel(); // a confirm window can keep Downy running, with nobody left to read the answer
    });
    const sendState = () => win?.webContents.send("window", { maximized: win.isMaximized() });
    win.on("maximize", sendState);
    win.on("unmaximize", sendState);
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) shell.openExternal(url);
      return { action: "deny" };
    });
  }

  function openCountdown() {
    if (countdownWin) {
      if (countdownWin.isMinimized()) countdownWin.restore();
      countdownWin.show();
      countdownWin.focus();
      return;
    }
    const { x, y, width, height } = screen.getPrimaryDisplay().workArea;
    const w = 380;
    const h = 190;
    countdownWin = new BrowserWindow({
      width: w,
      height: h,
      x: Math.round(x + (width - w) / 2),
      y: Math.round(y + (height - h) / 2),
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      maximizable: false,
      minimizable: false,
      alwaysOnTop: true,
      show: false,
      title: "Downy",
      icon: icon("icon.png"),
      webPreferences: WEB_PREFERENCES,
    });
    countdownWin.removeMenu();
    countdownWin.loadFile(path.join(__dirname, "..", "renderer", "countdown.html"));
    countdownWin.once("ready-to-show", () => {
      countdownWin?.show();
      countdownWin?.focus();
    });
    // Closing the window any other way than Cancel, such as Alt+F4, cancels too. When Downy closes
    // it, the countdown is already over and this does nothing.
    countdownWin.on("closed", () => {
      countdownWin = null;
      scheduler.cancelCountdown();
    });
  }

  function show(focusId) {
    if (!win) createWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (focusId) whenLoaded(() => win?.webContents.send("focus-download", focusId));
  }

  // A window that was just created has no page to receive a message yet.
  function whenLoaded(send) {
    if (win.webContents.isLoading()) win.webContents.once("did-finish-load", send);
    else send();
  }

  // Opens the playlist picker for a link the extension sent.
  function showPlaylist(url) {
    show();
    whenLoaded(() => win?.webContents.send("playlist", url));
  }

  // The last page from the link grabber: { listing, cookies, userAgent }. Cookies stay in memory only.
  let grabbed = null;

  // Opens the link grabber's picker. Links Downy already has start unticked.
  function showGrab(g) {
    grabbed = g;
    let have = [];
    if (settings.get().warnDuplicates !== false) {
      const owned = manager.haveUrls(g.listing.entries.map((e) => e.url));
      have = g.listing.entries.filter((e) => owned.has(e.url)).map((e) => e.id);
    }
    show();
    whenLoaded(() => win?.webContents.send("grab", { ...g.listing, have }));
  }

  function reveal(id, select = true) {
    const file = id && manager.get(id)?.filepath;
    if (select && file && fs.existsSync(file)) shell.showItemInFolder(file);
    // The user may have picked a folder outside the download folder, which openFolder() refuses.
    else if (file && fs.existsSync(path.dirname(file))) shell.openPath(path.dirname(file));
    else openFolder();
  }

  // `folder` is a path inside the download folder, such as "Downloads" or "YouTube/1080p".
  function openFolder(folder) {
    const root = path.resolve(settings.get().downloadDir);
    let dir = folder ? path.resolve(root, folder) : root;
    const inside = path.relative(root, dir);
    if (path.isAbsolute(inside) || inside.split(path.sep)[0] === "..") dir = root;
    fs.mkdirSync(dir, { recursive: true });
    shell.openPath(dir);
  }

  let trayMenuKey = "";
  let trayTooltip = "";
  function updateTray(list) {
    if (!tray) return;
    let activeCount = 0;
    let offlineCount = 0;
    let speed = 0;
    let canPause = false;
    let canResume = false;
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      const st = d.status;
      if (st === "downloading") {
        activeCount++;
        speed += d.speed;
        canPause = true;
      } else if (st === "offline") {
        offlineCount++;
        canPause = true;
      } else if (st === "queued") {
        canPause = true;
      } else if (st === "paused") {
        canResume = true;
      }
    }
    const tip = activeCount
      ? `Downy: ${activeCount} downloading at ${formatSpeed(speed)}`
      : offlineCount
        ? "Downy: waiting for connection"
        : "Downy: no downloads running";
    if (tip !== trayTooltip) {
      trayTooltip = tip;
      tray.setToolTip(tip);
    }
    // Updates come several times a second while files run. The menu is rebuilt only when what it offers changes.
    const menuKey = `${canPause ? 1 : 0}|${canResume ? 1 : 0}|${updater?.ready ? updater.state.version : ""}`;
    if (menuKey === trayMenuKey) return;
    trayMenuKey = menuKey;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Open Downy", click: () => show() },
      { type: "separator" },
      { label: "Pause all", enabled: canPause, click: () => manager.pauseAll() },
      { label: "Resume all", enabled: canResume, click: () => manager.resumeAll() },
      { label: "Open download folder", click: () => openFolder() },
      { type: "separator" },
      ...(updater?.ready ? [{ label: `Restart to update to ${updater.state.version}`, click: restartToUpdate }] : []),
      { label: "Quit Downy", click: () => app.quit() },
    ]));
  }

  function extensionSeen(version) {
    if (extension.markSeen(version)) win?.webContents.send("extension", extension.status());
  }

  function formatSpeed(n) {
    if (!n) return "0 KB/s";
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB/s`;
    return `${(n / 1024 / 1024).toFixed(1)} MB/s`;
  }

  function applyLogin() {
    if (!app.isPackaged) return; // a dev build would register the bare electron.exe
    const openAtLogin = !!(settings.get().openAtLogin || manager.hasPendingScheduled());
    if (openAtLogin === lastLogin) return;
    lastLogin = openAtLogin;
    app.setLoginItemSettings({ openAtLogin, path: process.execPath, args: ["--hidden"] });
  }

  // downy:// links let the extension start Downy when it is not running.
  if (app.isPackaged) app.setAsDefaultProtocolClient("downy", process.execPath, []);
  app.on("second-instance", (_e, argv) => {
    if (argv.includes("--tray") || argv.includes("--hidden")) return;
    show();
  });

  app.whenReady().then(async () => {
    const dataDir = app.getPath("userData");
    installer = new Installer(dataDir);
    installer.on("change", (st) => win?.webContents.send("install", st));
    settings = new Settings(dataDir);
    cache = new InfoCache(path.join(dataDir, "cache"));
    manager = new Manager({ dataDir, cache, settings });
    const power = realPower({
      save: saveForExit,
      quit: (err) => {
        if (err) dialog.showErrorBox("Downy could not shut down Windows", `Your downloads are saved and Downy closes now.\n\n${err.message}`);
        app.exit(0);
      },
    });
    scheduler = new Scheduler({ dataDir, manager, power });
    cache.prune(manager.infoFiles());
    prompts = new Prompts({
      manager, cache, settings, icon: icon("icon.png"),
      // A finished file shows in its folder, a download still in the list shows in the window.
      reveal: (id) => (manager.get(id)?.status === "done" ? reveal(id) : show(id)),
      onStart: (d) => {
        if (settings.get().showOnStart) show(d.id);
      },
    });
    extension = new ExtensionCopy(dataDir);
    extension.sync();
    updater = new Updater();
    updater.on("change", (u) => {
      win?.webContents.send("update", u);
      updateTray(manager.list());
    });

    createWindow();
    tray = new Tray(icon("tray.png"));
    tray.on("click", () => show());
    updateTray(manager.list());
    applyLogin();

    manager.on("update", (list) => {
      if (win) win.webContents.send("downloads", listDelta.next(list));
      else listDelta.reset();
      updateTray(list);
      scheduler.tick();
      applyLogin();
    });
    scheduler.on("change", (view) => {
      win?.webContents.send("schedule", view);
      for (const box of prompts.boxes) box.win?.webContents.send("schedule", view);
      if (view.countdown) {
        openCountdown();
        countdownWin?.webContents.send("schedule", view);
      } else countdownWin?.close();
      applyLogin();
    });
    scheduler.start();
    const notify = (title, body, onClick) => {
      if (!settings.get().notify || !Notification.isSupported()) return;
      const n = new Notification({ title, body, icon: path.join(ASSETS, "icon.png") });
      n.on("click", onClick);
      n.show();
    };
    // Files in a batch get one notification when the batch ends, not one each.
    manager.on("finished", (d) => {
      if (d.batch) return;
      // A folder the user picked outside the download folder ("Other") goes by its own name.
      const where = d.dir === "Other" ? path.basename(path.dirname(d.filepath)) : (d.dir || d.folder).replace(/\//g, " / ");
      const body = [d.title, `Saved to ${where}`, d.note].filter(Boolean).join("\n");
      notify("Download saved", body, () => reveal(d.id));
    });
    manager.on("failed", (d) => {
      if (!d.batch) notify("Download failed", `${d.title}\n${d.error}`, () => show(d.id));
    });
    manager.on("batch-finished", (b) => {
      const body = [`${b.saved} saved`, b.failed ? `${b.failed} failed` : ""].filter(Boolean).join(", ");
      notify(`Batch of ${b.count} finished`, body, () => show(manager.batchJobs(b.id)[0]?.id));
    });
    settings.on("change", (next) => {
      applyLogin();
      manager.sweepParts(); // the download folder may have changed
      manager.schedule();
      win?.webContents.send("settings", next);
      countdownWin?.webContents.send("settings", next);
    });

    try {
      await startServer({ manager, cache, settings, tools, prompts, token: extension.token, extensionVersion: extension.version, actions: { show, reveal, extensionSeen, playlist: showPlaylist, grab: showGrab } });
    } catch (e) {
      dialog.showErrorBox("Downy could not start its helper",
        `The Chrome extension and the downy command can't reach Downy. If another program uses port ${PORT}, close it and start Downy again.\n\n${e.message}`);
    }
    manager.schedule();
    updater.start();
    installer.updateYtdlp();
  });

  function restartToUpdate() {
    if (!updater.ready) return;
    restartForUpdate = true;
    app.quit();
  }

  // With "Keep running in the tray" on, closing only hides the window, so this runs
  // when that setting is off. Quit through before-quit so downloads are saved as paused.
  // A second quit does not wait for the save, so windows that close during it must not cause one.
  app.on("window-all-closed", () => {
    if (!quitting && !settings?.get().closeToTray) app.quit();
  });

  async function saveForExit() {
    quitting = true;
    scheduler?.close();
    countdownWin?.close();
    // A restart for an update picks the running downloads up again once the new version starts.
    await manager?.shutdown({ resume: restartForUpdate });
    tray?.destroy();
  }

  app.on("before-quit", async (e) => {
    if (quitting) return;
    e.preventDefault();
    await saveForExit();
    updater?.install(restartForUpdate); // a downloaded update also installs when Downy quits from the tray
    app.exit(0);
  });

  // ----------------------------------------------------------------- IPC

  const handle = (name, fn) => ipcMain.handle(name, async (e, ...args) => {
    try {
      if (!fromApp(e)) throw new Error("This request did not come from Downy.");
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  handle("state", () => ({
    downloads: manager.list(),
    settings: settings.get(),
    schedule: scheduler.get(),
    tools: tools.status(),
    install: installer.state,
    extension: extension.status(),
    update: updater.state,
    maximized: win?.isMaximized() || false,
  }));
  handle("settings:get", () => settings.get());
  handle("settings:set", (patch) => settings.set(patch));
  handle("schedule:get", () => scheduler.get());
  handle("schedule:set", (patch) => scheduler.set(patch));
  handle("schedule:cancel", () => scheduler.cancelCountdown());
  handle("settings:choose-folder", async () => {
    const r = await dialog.showOpenDialog(win, {
      title: "Choose where Downy saves videos",
      defaultPath: settings.get().downloadDir,
      properties: ["openDirectory", "createDirectory"],
    });
    if (r.canceled || !r.filePaths[0]) return settings.get();
    return settings.set({ downloadDir: r.filePaths[0] });
  });
  // The folder for a folder rule, or null when the user closes the dialog.
  handle("rules:choose-folder", async (current) => {
    const r = await dialog.showOpenDialog(win, {
      title: "Choose where to save these files",
      defaultPath: typeof current === "string" && current ? current : settings.get().downloadDir,
      properties: ["openDirectory", "createDirectory"],
    });
    return r.canceled ? null : r.filePaths[0] || null;
  });
  handle("tools:recheck", () => {
    tools.resetCache();
    return tools.status();
  });
  handle("extension:open-chrome", () => {
    clipboard.writeText("chrome://extensions");
    return openChrome();
  });
  handle("extension:copy-path", () => clipboard.writeText(extension.dir));
  handle("copy-link", (text) => {
    if (typeof text !== "string" || !text.trim()) throw new Error("No link to copy");
    clipboard.writeText(text);
  });
  handle("checksum:verify", (id, value) => checksum.verify(String(id), value));
  handle("checksum:cancel", () => checksum.cancel());
  handle("extension:show-folder", () => {
    extension.sync(); // put the files back if someone deleted them
    shell.openPath(extension.dir);
  });
  handle("tools:install", async () => {
    const st = await installer.install();
    return { install: st, tools: tools.status() };
  });
  handle("update:check", () => updater.check());
  handle("update:restart", () => restartToUpdate());
  handle("formats", async (url) => {
    if (!isYoutubeUrl(url)) throw new Error("Paste a YouTube link, such as youtube.com/watch?v=...");
    // A playlist or channel link has no video to read formats from, so it goes to the playlist picker.
    // A video inside a playlist stays a video, and says which playlist it is in.
    const list = playlistUrl(url);
    if (list && !isSingleVideo(url)) return { list };
    const { info } = await cache.get(url);
    const tracks = subtitles.tracks(info);
    return {
      dupes: dupesOf({ url }),
      title: info.title, thumbnail: info.thumbnail, duration: info.duration, channel: info.channel || info.uploader,
      options: publicOptions(buildOptions(info)), storyboard: storyboard(info), list,
      subtitles: subtitles.publicTracks(tracks),
      subtitlePick: subtitles.preselect(tracks, settings.get().subtitleLangs),
    };
  });
  // Read again each time the picker opens, so a playlist that grew since the last look shows its new videos.
  handle("playlist", async (url) => {
    const list = playlistUrl(url);
    if (!list) throw new Error("That is not a YouTube playlist or channel");
    const listing = await cache.listing(list, { fresh: true });
    // Videos Downy already has start unticked.
    const s = settings.get();
    const have = s.warnDuplicates === false ? [] : manager.haveVideos(listing.entries.map((e) => e.id));
    const subtitlePick = subtitles.normalizeLangs(s.subtitleLangs);
    return {
      ...listing,
      qualities: publicQualities(),
      have,
      quality: s.lastQuality,
      subtitleLanguages: subtitles.languageOptions(subtitlePick),
      subtitlePick,
    };
  });
  handle("playlist:download", async (url, ids, qualityId, subs, schedule) => {
    const list = playlistUrl(url);
    if (!list) throw new Error("That is not a YouTube playlist or channel");
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw new Error("Pick at least one video");
    if (!quality(qualityId)) throw new Error("Pick a quality first");
    const validSubs = Array.isArray(subs) && subs.every((x) => typeof x === "string") ? subs : undefined;
    const { batch } = manager.addPlaylist(await cache.listing(list), ids, qualityId, { subtitleLangs: validSubs, schedule: !!schedule });
    return { batch };
  });
  handle("download", (url, option, clip, subs, schedule) => {
    if (!isHttpUrl(url)) throw new Error("Downy can only read http and https pages");
    if (typeof option !== "string") throw new Error("Pick a format first");
    const valid = Array.isArray(subs) && subs.every((x) => typeof x === "string") ? subs : undefined;
    return manager.add(url, option, { schedule: !!schedule }, clip, valid);
  });
  // Says whether a time range can be used for a video that is duration seconds long.
  handle("clip:check", (raw, duration) => parseClip(raw, Number(duration) || 0));
  // The composer's last file link, probed once: a pasted ZIP link shows its files, and Enter
  // on any link the composer already checked starts that draft without a second probe.
  let checked = null; // { url, draft, zip, at }
  async function checkLink(url) {
    if (typeof url !== "string") throw new Error("That is not a valid link"); // draftFile checks the rest
    if (checked?.url !== url || Date.now() - checked.at > 5 * 60 * 1000) {
      const draft = await manager.draftFile({ url });
      checked = { url, draft, zip: await readZip(draft), at: Date.now() };
    }
    return checked;
  }
  // Downloads Downy already has of a link, unless the warning is turned off in Settings.
  const dupesOf = (spec) => (settings.get().warnDuplicates === false ? [] : manager.duplicates(spec));
  const fileDupes = ({ url, draft }) => dupesOf({ url, filename: draft.filename, size: draft.expected });
  const zipOffer = (c) => ({ title: c.draft.filename, size: c.draft.expected, files: zipView(c.zip), dupes: fileDupes(c) });
  handle("file:check", async (url) => {
    const c = await checkLink(url);
    return c.zip ? zipOffer(c) : null;
  });
  // files: undefined asks for the file list of a ZIP, null takes the whole file, or entry indices.
  // A link Downy already has comes back as { dupe } unless `again` says to download it anyway.
  handle("add-file", async (url, files, schedule, again) => {
    const c = await checkLink(url);
    if (c.zip && files === undefined) return { zip: zipOffer(c) };
    if (!again && files === undefined) {
      const dupes = fileDupes(c);
      if (dupes.length) return { dupe: { title: c.draft.filename, size: c.draft.expected, ext: c.draft.ext, dupes } };
    }
    checked = null;
    return manager.commit(c.zip ? chooseEntries(c.draft, c.zip, files) : c.draft, { schedule: !!schedule });
  });
  // The files picked in the link grabber's picker, by their ids in the listing.
  handle("grab:download", async (id, ids, schedule) => {
    if (!grabbed || grabbed.listing.id !== id) throw new Error("This list of links is gone. Grab the page again.");
    if (!Array.isArray(ids) || !ids.length) throw new Error("Pick at least one file");
    const want = new Set(ids.map(String));
    const links = grabbed.listing.entries.filter((e) => want.has(e.id));
    const { listing, cookies, userAgent } = grabbed;
    const result = await manager.addLinks(links, { referrer: listing.page, userAgent, cookies, schedule: !!schedule });
    if (grabbed?.listing.id === id) grabbed = null; // drops the cookies once they are with the downloads
    return result;
  });
  // Several links pasted, dropped or typed into the composer at once, sorted into videos and files.
  // Links Downy already has come back in `have` by entry id, so they start unticked.
  handle("paste:parse", (input) => {
    if (typeof input !== "string" && !Array.isArray(input)) throw new Error("There are no links in that text");
    const { entries, hasVideos, hasFiles } = parsePaste(input);
    let have = [];
    if (settings.get().warnDuplicates !== false) {
      const videos = new Set(manager.haveVideos(entries.filter((e) => e.kind === "video").map((e) => e.videoId)));
      const owned = manager.haveUrls(entries.filter((e) => e.kind === "file").map((e) => e.url));
      have = entries.filter((e) => (e.kind === "video" ? videos.has(e.videoId) : owned.has(e.url))).map((e) => e.id);
    }
    return { entries, hasVideos, hasFiles, qualities: hasVideos ? publicQualities() : [], have, quality: settings.get().lastQuality };
  });
  // The links picked in the paste picker, in the pasted order. qualityId is for the YouTube videos among them.
  handle("paste:download", async (items, qualityId, schedule) => {
    if (!Array.isArray(items) || !items.length) throw new Error("Pick at least one link");
    const links = items.slice(0, MAX_LINKS).map((l) => {
      if (!l || typeof l !== "object" || !isHttpUrl(l.url)) throw new Error("Downy can only download http and https links");
      const video = l.kind === "video" && singleVideoId(l.url);
      return video
        ? { kind: "video", url: `https://www.youtube.com/watch?v=${video}`, videoId: video, name: String(l.name || ""), thumbnail: `https://i.ytimg.com/vi/${video}/mqdefault.jpg` }
        : { kind: "file", url: l.url, name: String(l.name || "") };
    });
    return manager.addPasted(links, { qualityId: String(qualityId || "v1080"), schedule: !!schedule });
  });
  handle("pause", (id) => manager.pause(id));
  handle("resume", (id) => manager.resume(id));
  handle("limit", (id, rate) => manager.setLimit(String(id), Number(rate)));
  handle("pause-all", () => manager.pauseAll());
  handle("resume-all", () => manager.resumeAll());
  handle("cancel", (id) => manager.cancel(id));
  // One id or a list of ids, for clearing a section of the list.
  handle("remove", (ids) => manager.remove(Array.isArray(ids) ? ids.map(String) : String(ids)));
  handle("move", (id, beforeId) => manager.move(String(id), beforeId ? String(beforeId) : null));
  handle("move-to-top", (id) => manager.moveToTop(String(id)));
  handle("batch:start", (ids, mode) => manager.startBatch((Array.isArray(ids) ? ids : [ids]).map(String), mode === "all" ? "all" : "one"));
  handle("batch:pause", (id) => manager.pauseBatch(String(id)));
  handle("batch:resume", (id) => manager.resumeBatch(String(id)));
  handle("batch:retry", (id) => manager.retryBatch(String(id)));
  handle("batch:cancel", (id) => manager.cancelBatch(String(id)));
  handle("batch:dismiss", (id) => manager.dismissBatch(String(id)));
  handle("open-file", async (id) => {
    const j = manager.get(id);
    if (!j?.filepath || !fs.existsSync(j.filepath)) throw new Error("The file was moved or deleted.");
    const error = await shell.openPath(j.filepath); // the reason as text, or "" when it opened
    if (error) throw new Error(`Windows could not open the file. ${error}`);
  });
  handle("reveal", (id) => reveal(id));
  handle("open-folder", (folder) => openFolder(folder));
  handle("window", (action) => {
    if (!win) return;
    if (action === "minimize") win.minimize();
    else if (action === "maximize") win.isMaximized() ? win.unmaximize() : win.maximize();
    else if (action === "close") win.close();
  });
}
