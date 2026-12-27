// Orders for the lists of finished and failed downloads.

// Made once, because the list is sorted again on every render and building a collator is slow.
const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

window.newestFirst = (a, b) => (b.finished || b.created) - (a.finished || a.created);

// The order the Finished tab uses for "newest", "name" or "largest".
// Name and size are the ones the row shows. Files that tie go newest first.
window.finishedOrder = (sort) => {
  if (sort === "name") {
    return (a, b) => nameCollator.compare(a.title || a.filename || "", b.title || b.filename || "") || window.newestFirst(a, b);
  }
  if (sort === "largest") return (a, b) => (b.expected || 0) - (a.expected || 0) || window.newestFirst(a, b);
  return window.newestFirst;
};
