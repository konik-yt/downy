// The note about a download Downy already has, shared by the main window and the confirm window.
// `dupes` comes from Manager.duplicates(), newest first.

// ["1080p", "MP3", "720p"] -> "1080p, MP3 and 720p"
const joinAnd = (list) => (list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`);

const dupeTimeFmt = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" });
const dupeDateFmt = new Intl.DateTimeFormat([], { day: "numeric", month: "short" });

// "today at 14:05", "yesterday" or "on 2 Dec".
function savedWhen(ts, now = Date.now()) {
  if (!ts) return "";
  const day = new Date(ts).toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1); // a day is not always 24 hours
  if (day === new Date(now).toDateString()) return `today at ${dupeTimeFmt.format(ts)}`;
  if (day === yesterday.toDateString()) return "yesterday";
  return `on ${dupeDateFmt.format(ts)}`;
}

function liveState(d) {
  if (d.status === "downloading") return `${Math.round((d.progress || 0) * 100)}% done`;
  if (d.status === "paused") return "paused";
  if (d.status === "offline") return "waiting for connection";
  if (d.status === "scheduled") return "on the schedule";
  if (d.status === "queued") return "waiting in line";
  return "almost done"; // merging or converting
}

// "You already have this as 1080p and MP3, saved yesterday" or "This is already downloading, 45% done".
// Empty when there is nothing to say.
window.dupeNote = (dupes, now = Date.now()) => {
  if (!dupes?.length) return "";
  const as = (list) => {
    const labels = [...new Set(list.filter((d) => d.kind !== "file" && d.label).map((d) => d.label))];
    return labels.length ? ` as ${joinAnd(labels)}` : "";
  };
  const live = dupes.filter((d) => d.status !== "done");
  if (live.length) return `This is already in your downloads${as(live)}, ${liveState(live[0])}`;
  const when = savedWhen(dupes[0].finished, now);
  return `You already have this${as(dupes)}${when ? `, saved ${when}` : ""}`;
};

// The button on the note: a saved file opens its folder, a download still running shows its row.
window.dupeAction = (dupes) => (dupes?.some((d) => d.status !== "done") ? "Show download" : "Show file");
