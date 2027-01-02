/* global state, files, defaultHint, renderPicker */
// The link grabber's picker: the links to files on a page the Chrome extension sent, with a check box on
// each and a filter by type.
(() => {
  window.openGrab = (listing) => {
    const have = new Set(listing.have || []);
    state.picker = {
      grab: listing, have, type: "all",
      // Files Downy already has start unticked, so grabbing the same page again picks only what is new.
      picked: new Set(listing.entries.map((e) => e.id).filter((id) => !have.has(id))),
    };
    $("url").value = "";
    renderPicker();
    defaultHint();
  };

  window.renderGrab = (panel) => {
    const pk = state.picker;
    const g = pk.grab;
    const head = pickHead(el("span", "ft-tile", "LINKS"), g.title, `${files(g.entries.length)} linked on ${g.site}`);

    const { bar, list, actions, go } = checkList(pk, g.entries, "Files to download", (row, e) => {
      fillLinkRow(pk, row, e, el("span", "gr-ext", e.ext.toUpperCase().slice(0, 4)), e.text ? `${e.text}, ${e.host}` : e.host);
    }, (n) => (n ? `Download ${files(n)}` : "Pick files to download"));

    // One chip per type on the page, and All. A chip shows only that type; ticks stay as they are.
    const chips = el("div", "pick-grid gr-types");
    const paintType = () => {
      g.entries.forEach((e, i) => (list.children[i].hidden = pk.type !== "all" && e.type !== pk.type));
      for (const b of chips.children) b.setAttribute("aria-pressed", String(b.dataset.type === pk.type));
    };
    for (const t of [{ id: "all", label: "All", count: g.entries.length }, ...g.types]) {
      const b = el("button", "pick");
      b.type = "button";
      b.dataset.type = t.id;
      b.append(el("b", "", t.label), el("span", "", files(t.count)));
      b.onclick = () => {
        pk.type = t.id;
        paintType();
      };
      chips.append(b);
    }
    paintType();

    go.onclick = () => {
      if (!pk.picked.size || pk.busy) return;
      // In page order, which is the order the batch runs in.
      const ids = g.entries.filter((e) => pk.picked.has(e.id)).map((e) => e.id);
      sendLinks(pk, files, ids.length, () => downy.downloadLinks(g.id, ids, state.scheduleMode));
    };

    panel.replaceChildren(head, ...(g.types.length > 1 ? [chips] : []), bar, list, actions);
    panel.hidden = false;
    go.focus();
  };
})();
