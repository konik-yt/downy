/* global $, el, state, toast, setHint, defaultHint, closePicker, renderPicker, render, showBatch */
// The paste picker: several links pasted, dropped or typed into the composer at once, with a check box on
// each. YouTube videos share one quality, and every other link is taken as a file. It fills the composer's
// #picker panel, like the playlist picker and the link grabber.
(() => {
  const links = (n) => `${n} ${n === 1 ? "link" : "links"}`;
  // The same shortening the playlist picker uses for its quality buttons.
  const short = (q) => (q.kind === "video" ? q.label.replace(/^MP4 file, quality /, "") : q.kind === "mp3" ? "MP3" : "M4A");

  // Only the newest paste may open the picker.
  let request = 0;

  window.cancelPaste = () => {
    request++;
  };

  // `one`, when given, takes the link instead of the picker when the text holds only one.
  window.openPaste = async (text, one) => {
    const req = ++request;
    setHint("Reading the links", false, "loader");
    const res = await downy.parsePaste(text);
    if (req !== request) return;
    if (!res.ok) return setHint(res.error, true, "alert");
    if (!res.data.entries.length) return setHint("There are no http or https links in that text", true, "alert");
    if (one && res.data.entries.length === 1) {
      defaultHint();
      return one(res.data.entries[0].url);
    }
    // Links Downy already has start unticked and say so on their row.
    const have = new Set(res.data.have || []);
    state.picker = { paste: res.data, have, picked: new Set(res.data.entries.map((e) => e.id).filter((id) => !have.has(id))), quality: "v1080" };
    $("url").value = "";
    renderPicker();
    defaultHint();
  };

  window.renderPaste = (panel) => {
    const pk = state.picker;
    const ps = pk.paste;
    const n = ps.entries.length;
    const videoCount = ps.entries.filter((e) => e.kind === "video").length;

    const head = el("div", "pick-head");
    const text = el("div");
    const parts = [videoCount && `${videoCount} ${videoCount === 1 ? "video" : "videos"}`, n - videoCount && `${n - videoCount} ${n - videoCount === 1 ? "file" : "files"}`];
    text.append(el("div", "pick-title", `${links(n)} pasted`), el("div", "pick-sub", parts.filter(Boolean).join(", ")));
    head.append(el("span", "ft-tile", "LINKS"), text);

    // One quality for every YouTube video in the list, only when there is one.
    const grid = el("div", "pick-grid pl-grid");
    const chips = new Map();
    for (const q of ps.qualities) {
      const b = el("button", "pick");
      b.type = "button";
      b.append(el("b", "", short(q)), el("span", "", q.kind === "video" ? "MP4" : "Audio"));
      b.title = state.settings?.organize ? `${q.label}, saved in YouTube / ${q.folder}` : q.label;
      b.onclick = () => {
        pk.quality = q.id;
        paintChips();
      };
      chips.set(q.id, b);
      grid.append(b);
    }

    const all = el("button", "link", "Select all");
    const none = el("button", "link", "Select none");
    for (const b of [all, none]) b.type = "button";
    const count = el("span", "pl-count");
    count.setAttribute("aria-live", "polite");
    const bar = el("div", "pl-bar");
    bar.append(all, none, count);

    const list = el("div", "pl-list gr-list");
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", "Links to download");
    const frag = document.createDocumentFragment();
    for (const e of ps.entries) {
      const row = el("label", "pl-row gr-row ps-row");
      const box = el("input", "pl-check");
      box.type = "checkbox";
      box.checked = pk.picked.has(e.id);
      box.dataset.id = e.id;
      let tile;
      if (e.kind === "video") {
        tile = el("img");
        tile.loading = "lazy";
        tile.decoding = "async";
        tile.referrerPolicy = "no-referrer";
        tile.alt = "";
        tile.width = 64;
        tile.height = 36;
        tile.src = e.thumbnail;
      } else {
        tile = el("span", "gr-ext", e.ext ? e.ext.toUpperCase().slice(0, 4) : "LINK");
      }
      const name = el("span", "pl-title", e.name);
      if (pk.have.has(e.id)) name.prepend(el("span", "pl-have", "Have it"));
      const words = el("span", "gr-text");
      words.append(name, el("span", "gr-where", e.kind === "video" ? `YouTube video, ${e.host}` : e.host));
      row.title = e.url;
      row.append(box, tile, words);
      frag.append(row);
    }
    list.append(frag);
    const boxes = list.querySelectorAll("input");

    const go = el("button", "btn primary");
    const cancel = el("button", "btn ghost", "Cancel");
    for (const b of [go, cancel]) b.type = "button";
    const actions = el("div", "pick-actions");
    actions.append(go, cancel);

    const paintCount = () => {
      const k = pk.picked.size;
      count.textContent = `${k} of ${n} picked` + (pk.have.size ? `, ${pk.have.size} you already have` : "");
      if (pk.busy) {
        go.textContent = pk.busyLabel || `Checking ${links(k)}`;
        go.disabled = true;
        cancel.disabled = true;
        return;
      }
      go.textContent = k ? `${state.scheduleMode ? "Schedule" : "Download"} ${links(k)}` : "Pick links to download";
      go.disabled = !k;
      cancel.disabled = false;
    };
    const paintChips = () => {
      for (const [id, b] of chips) b.setAttribute("aria-pressed", String(id === pk.quality));
    };
    const pickAll = (on) => {
      for (const b of boxes) b.checked = on;
      pk.picked = new Set(on ? ps.entries.map((e) => e.id) : []);
      paintCount();
    };
    list.addEventListener("change", (ev) => {
      if (ev.target.checked) pk.picked.add(ev.target.dataset.id);
      else pk.picked.delete(ev.target.dataset.id);
      paintCount();
    });
    all.onclick = () => pickAll(true);
    none.onclick = () => pickAll(false);
    cancel.onclick = closePicker;
    go.onclick = async () => {
      if (!pk.picked.size || pk.busy) return;
      // In pasted order, which is the order the batch runs in.
      const picked = ps.entries.filter((e) => pk.picked.has(e.id)).map(({ kind, url, name, videoId, thumbnail }) => ({ kind, url, name, videoId, thumbnail }));
      const files = picked.filter((e) => e.kind !== "video").length;
      pk.busy = true;
      pk.busyLabel = `Checking ${links(picked.length)}`;
      paintCount();
      const checking = `Checking ${files === 1 ? "the link" : `${files} links`}`;
      if (files) setHint(checking, false, "loader");
      const res = await downy.downloadPaste(picked, pk.quality, state.scheduleMode);
      pk.busy = false;
      pk.busyLabel = "";
      // The picker may be closed by now and the hint may say something newer.
      if ($("composerHint").textContent === checking) defaultHint();
      if (!res.ok) {
        if (state.picker !== pk) return toast(res.error, true);
        setHint(res.error, true, "alert");
        return pk.paintCount();
      }
      const { batch, added, failed } = res.data;
      if (state.picker === pk) {
        closePicker();
        defaultHint();
      }
      if (failed.length) {
        const first = failed[0];
        toast(`${links(added)} added. ${failed.length} could not be downloaded: ${first.name} (${first.error})${failed.length > 1 ? " and more" : ""}`, true);
      }
      state.tab = "downloads";
      state.folder = null;
      render();
      showBatch(batch);
    };

    const quality = chips.size ? [el("div", "pick-group", "Quality for videos"), grid] : [];
    panel.replaceChildren(head, ...quality, bar, list, actions);
    panel.hidden = false;
    paintChips();
    paintCount();
    // The schedule button draws the picker again, so a check that ends later must find the buttons now on screen.
    pk.paintCount = paintCount;
    go.focus();
  };
})();
