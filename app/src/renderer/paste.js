/* global state, files, setHint, defaultHint, renderPicker */
// The paste picker: several links pasted, dropped or typed into the composer at once, with a check box on
// each. YouTube videos share one quality, and every other link is taken as a file.
(() => {
  const links = (n) => `${n} ${n === 1 ? "link" : "links"}`;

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
    const quality = res.data.qualities.some((q) => q.id === res.data.quality) ? res.data.quality : "v1080";
    state.picker = { paste: res.data, have, picked: new Set(res.data.entries.map((e) => e.id).filter((id) => !have.has(id))), quality };
    $("url").value = "";
    renderPicker();
    defaultHint();
  };

  window.renderPaste = (panel) => {
    const pk = state.picker;
    const ps = pk.paste;
    const videoCount = ps.entries.filter((e) => e.kind === "video").length;
    const fileCount = ps.entries.length - videoCount;
    const sub = [videoCount && `${videoCount} ${videoCount === 1 ? "video" : "videos"}`, fileCount && files(fileCount)].filter(Boolean).join(", ");
    const head = pickHead(el("span", "ft-tile", "LINKS"), `${links(ps.entries.length)} pasted`, sub);

    // One quality for every YouTube video in the list, only when there is one.
    const quality = ps.qualities.length ? [el("div", "pick-group", "Quality for videos"), qualityGrid(pk, ps.qualities, "YouTube")] : [];

    const { bar, list, actions, go } = checkList(pk, ps.entries, "Links to download", (row, e) => {
      const video = e.kind === "video";
      const tile = video ? videoThumb(e.thumbnail) : el("span", "gr-ext", e.ext ? e.ext.toUpperCase().slice(0, 4) : "LINK");
      fillLinkRow(pk, row, e, tile, video ? `YouTube video, ${e.host}` : e.host);
      row.classList.add("ps-row");
    }, (n) => (n ? `${state.scheduleMode ? "Schedule" : "Download"} ${links(n)}` : "Pick links to download"));

    go.onclick = () => {
      if (!pk.picked.size || pk.busy) return;
      // In pasted order, which is the order the batch runs in.
      const picked = ps.entries.filter((e) => pk.picked.has(e.id)).map(({ kind, url, name, videoId, thumbnail }) => ({ kind, url, name, videoId, thumbnail }));
      const toCheck = picked.filter((e) => e.kind !== "video").length;
      sendLinks(pk, links, toCheck, () => downy.downloadPaste(picked, pk.quality, state.scheduleMode));
    };

    panel.replaceChildren(head, ...quality, bar, list, actions);
    panel.hidden = false;
    go.focus();
  };
})();
