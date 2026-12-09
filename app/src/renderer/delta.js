// Applies an update from ListDelta in src/main/delta.js to the rows the window has, by id.
// Returns the list in the order of `ids`, or null when a row is missing and the window must ask for the whole list.
window.applyDelta = (byId, { ids, rows }) => {
  for (let i = 0; i < rows.length; i++) byId.set(rows[i].id, rows[i]);
  const len = ids.length;
  const list = new Array(len);
  for (let i = 0; i < len; i++) {
    const d = byId.get(ids[i]);
    if (!d) return null;
    list[i] = d;
  }
  if (byId.size !== len) {
    const keep = new Set(ids);
    for (const id of byId.keys()) if (!keep.has(id)) byId.delete(id);
  }
  return list;
};
