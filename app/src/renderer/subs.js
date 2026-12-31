// The subtitle languages of a video, with a check box on each. Shared by the main window and the confirm window.
// Fills `list` with the tracks, names the picked ones in `label`, and keeps the `picked` set of track ids current.
window.fillSubs = (tracks, picked, label, list) => {
  const paint = () => {
    const names = tracks.filter((t) => picked.has(t.id)).map((t) => (t.auto ? `${t.name} (auto)` : t.name));
    label.replaceChildren("Subtitles: ", el("b", "", names.length ? names.join(", ") : "None"));
  };
  const rows = [];
  let autoShown = false;
  for (const t of tracks) {
    if (t.auto && !autoShown) {
      autoShown = true;
      rows.push(el("div", "subs-group", "Auto-generated"));
    }
    const row = el("label", "subs-item");
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = picked.has(t.id);
    cb.onchange = () => {
      if (cb.checked) picked.add(t.id);
      else picked.delete(t.id);
      paint();
    };
    row.append(cb, el("span", "", t.name));
    rows.push(row);
  }
  list.replaceChildren(...rows);
  paint();
};
