/* global state, call, setHint, defaultHint, closePicker, renderPicker */
// The playlist picker: the videos of a playlist or channel tab with a check box on each, and one quality
// for the whole set.
(() => {
  const videos = (n) => `${n} ${n === 1 ? "video" : "videos"}`;

  // Only the newest lookup may open the picker, and only while the box holds what it held at the start.
  let request = 0;

  window.openPlaylist = async (listUrl) => {
    const req = ++request;
    const typed = $("url").value;
    setHint("Reading the playlist", false, "loader");
    const res = await downy.playlist(listUrl);
    if (req !== request || $("url").value !== typed) return;
    if (!res.ok) return setHint(res.error, true, "alert");
    const { qualities, subtitleLanguages = [], subtitlePick = [], ...listing } = res.data;
    if (!listing.entries.length) return setHint("This playlist has no videos Downy can download", true, "alert");
    // Videos Downy already has start unticked and say so on their row.
    const have = new Set(listing.have || []);
    const quality = qualities.some((q) => q.id === listing.quality) ? listing.quality : "v1080";
    const subs = new Set((subtitlePick || []).filter((id) => subtitleLanguages.some((l) => l.id === id)));
    state.picker = {
      url: listUrl, playlist: listing, qualities, have,
      picked: new Set(listing.entries.map((e) => e.id).filter((id) => !have.has(id))),
      quality, subtitleLanguages, subs,
    };
    renderPicker();
    defaultHint();
  };

  // The "Whole playlist" link in the head of the single-video picker, for a video that sits in a playlist.
  window.playlistLink = (listUrl) => {
    const b = el("button", "link pick-whole", "Whole playlist");
    b.type = "button";
    b.title = "Pick videos from the playlist this video is in";
    b.onclick = () => window.openPlaylist(listUrl);
    return b;
  };

  window.renderPlaylist = (panel) => {
    const pk = state.picker;
    const pl = pk.playlist;
    const cover = el("img");
    cover.src = pl.entries[0].thumbnail;
    cover.alt = "";
    cover.referrerPolicy = "no-referrer";
    const head = pickHead(cover, pl.title, [videos(pl.entries.length), pl.channel].filter(Boolean).join(", "));
    const grid = qualityGrid(pk, pk.qualities, "a playlist folder inside YouTube");
    const isVideoQuality = () => pk.qualities.find((q) => q.id === pk.quality)?.kind === "video";
    const subs = pk.subtitleLanguages?.length ? window.subsControl(pk.subtitleLanguages, pk.subs) : null;
    if (subs) subs.hidden = !isVideoQuality();
    pk.onQuality = () => {
      if (subs) subs.hidden = !isVideoQuality();
    };

    const { bar, list, actions, go } = checkList(pk, pl.entries, "Videos to download", (row, e) => {
      const title = el("span", "pl-title", e.title);
      title.title = e.title;
      if (pk.have.has(e.id)) {
        title.prepend(el("span", "pl-have", "Have it"));
        title.title = `${e.title}\nDowny already has this video`;
      }
      row.append(videoThumb(e.thumbnail), title, el("span", "pl-dur", e.duration ? formatTime(e.duration) : ""));
    }, (n) => (n ? `${state.scheduleMode ? "Schedule" : "Download"} ${videos(n)}` : "Pick videos to download"));

    go.onclick = async () => {
      if (!pk.picked.size || pk.busy) return;
      pk.busy = true;
      pk.paint();
      let batch;
      const pickedSubs = isVideoQuality() && pk.subtitleLanguages?.length ? [...pk.subs] : undefined;
      try {
        ({ batch } = await call(downy.downloadPlaylist, pk.url, [...pk.picked], pk.quality, pickedSubs, state.scheduleMode));
      } catch {
        pk.busy = false;
        return pk.paint();
      }
      // The picker may have been closed, or the box used for another link, while Downy added the videos.
      if (state.picker === pk) {
        closePicker();
        $("url").value = "";
        defaultHint();
      }
      openBatch(batch);
    };

    panel.replaceChildren(head, el("div", "pick-group", "Quality for every video"), grid, ...(subs ? [subs] : []), bar, list, actions);
    panel.hidden = false;
    grid.querySelector('[aria-pressed="true"]')?.focus();
  };
})();
