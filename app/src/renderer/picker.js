/* global state, toast, setHint, defaultHint, closePicker, render, showBatch */
// Parts shared by the pickers that fill the composer's #picker panel: the playlist, paste and link grabber
// pickers, whose state.picker holds { have, picked }, and the single file, ZIP and video ones in app.js.
(() => {
  window.pickHead = (picture, title, sub) => {
    const head = el("div", "pick-head");
    const text = el("div");
    text.append(el("div", "pick-title", title), el("div", "pick-sub", sub));
    head.append(picture, text);
    return head;
  };

  // The name of a format on its button: 1080p, MP3 or M4A.
  window.shortQuality = (q) => (q.kind === "video" ? q.label.replace(/^MP4 file, quality /, "") : q.kind === "mp3" ? "MP3" : "M4A");

  // One quality for every video in the list. `place` is where the tooltip says a quality's folder is.
  window.qualityGrid = (pk, qualities, place) => {
    const grid = el("div", "pick-grid pl-grid");
    for (const q of qualities) {
      const b = el("button", "pick");
      b.type = "button";
      b.append(el("b", "", shortQuality(q)), el("span", "", q.kind === "video" ? "MP4" : "Audio"));
      b.title = state.settings?.organize ? `${q.label}, saved in ${place} / ${q.folder}` : q.label;
      b.setAttribute("aria-pressed", String(q.id === pk.quality));
      b.onclick = () => {
        pk.quality = q.id;
        for (const other of grid.children) other.setAttribute("aria-pressed", String(other === b));
        pk.onQuality?.(q);
      };
      grid.append(b);
    }
    return grid;
  };

  // The list with a check box per entry, the bar above it and the buttons under it. fillRow(row, e) adds what
  // follows the check box, and goText(n) is the main button's text with n entries picked.
  window.checkList = (pk, entries, label, fillRow, goText) => {
    const all = el("button", "link", "Select all");
    const none = el("button", "link", "Select none");
    const count = el("span", "pl-count");
    count.setAttribute("aria-live", "polite");
    const bar = el("div", "pl-bar");
    bar.append(all, none, count);

    // One pass over the entries: the list can hold hundreds of videos.
    const list = el("div", "pl-list");
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", label);
    const rows = document.createDocumentFragment();
    for (const e of entries) {
      const row = el("label", "pl-row");
      const box = el("input", "pl-check");
      box.type = "checkbox";
      box.checked = pk.picked.has(e.id);
      box.dataset.id = e.id;
      row.append(box);
      fillRow(row, e);
      rows.append(row);
    }
    list.append(rows);

    const go = el("button", "btn primary");
    const cancel = el("button", "btn ghost", "Cancel");
    const actions = el("div", "pick-actions");
    actions.append(go, cancel);
    for (const b of [all, none, go, cancel]) b.type = "button";

    // A tick or a click only changes the count and the buttons, never the list. The schedule button draws
    // the paste picker again, so a check that ends later must find the buttons now on screen.
    pk.paint = () => {
      const n = pk.picked.size;
      count.textContent = `${n} of ${entries.length} picked` + (pk.have.size ? `, ${pk.have.size} you already have` : "");
      go.textContent = pk.checking || goText(n);
      go.disabled = !n || !!pk.busy;
      cancel.disabled = !!pk.checking;
    };
    const tick = (box) => (box.checked ? pk.picked.add(box.dataset.id) : pk.picked.delete(box.dataset.id));
    list.addEventListener("change", (ev) => {
      tick(ev.target);
      pk.paint();
    });
    // Select all and Select none act on the rows a filter leaves on screen.
    const pickAll = (on) => {
      for (const box of list.querySelectorAll(".pl-row:not([hidden]) input")) {
        box.checked = on;
        tick(box);
      }
      pk.paint();
    };
    all.onclick = () => pickAll(true);
    none.onclick = () => pickAll(false);
    cancel.onclick = closePicker;
    pk.paint();
    return { bar, list, actions, go };
  };

  // What follows the check box of a link: a tile, its name and where it comes from.
  window.fillLinkRow = (pk, row, e, tile, where) => {
    const name = el("span", "pl-title", e.name);
    if (pk.have.has(e.id)) name.prepend(el("span", "pl-have", "Have it"));
    const words = el("span", "gr-text");
    words.append(name, el("span", "gr-where", where));
    row.classList.add("gr-row");
    row.title = e.url;
    row.append(tile, words);
  };

  window.videoThumb = (src) => {
    const img = el("img");
    img.loading = "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.alt = "";
    img.width = 64;
    img.height = 36;
    img.src = src;
    return img;
  };

  // Opens the Downloads tab on a batch the picker just added.
  window.openBatch = (batch) => {
    state.tab = "downloads";
    state.folder = null;
    render();
    showBatch(batch);
  };

  // Runs send(), which checks the picked links and adds the ones that work as a batch. words(n) names n links,
  // and `files` is how many of them get checked.
  window.sendLinks = async (pk, words, files, send) => {
    pk.busy = true;
    pk.checking = `Checking ${words(pk.picked.size)}`;
    pk.paint();
    const hint = `Checking ${files === 1 ? "the link" : `${files} links`}`;
    if (files) setHint(hint, false, "loader");
    const res = await send();
    pk.busy = false;
    pk.checking = "";
    // The picker may be closed by now and the hint may say something newer.
    if ($("composerHint").textContent === hint) defaultHint();
    if (!res.ok) {
      if (state.picker !== pk) return toast(res.error, true);
      setHint(res.error, true, "alert");
      return pk.paint();
    }
    const { batch, added, failed } = res.data;
    if (state.picker === pk) {
      closePicker();
      defaultHint();
    }
    if (failed.length) {
      const first = failed[0];
      toast(`${words(added)} added. ${failed.length} could not be downloaded: ${first.name} (${first.error})${failed.length > 1 ? " and more" : ""}`, true);
    }
    openBatch(batch);
  };
})();
