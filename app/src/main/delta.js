// The main window keeps its own copy of the download list. Each update sends the ids in list order and
// only the rows that changed since the last send. With thousands of finished files, copying the whole
// list to the window on every progress tick cost more than drawing it.
class ListDelta {
  constructor() {
    this.sent = new Map(); // id -> the row as the window last got it
  }

  // The window reloaded or is new, so the next send carries every row.
  reset() {
    this.sent = new Map();
  }

  next(list) {
    const sent = this.sent;
    const len = list.length;
    const ids = new Array(len);
    const rows = [];
    for (let i = 0; i < len; i++) {
      const d = list[i];
      const id = d.id;
      ids[i] = id;
      const old = sent.get(id);
      if (old === d) continue;
      if (!old || !sameRow(old, d)) rows.push(d);
      sent.set(id, d);
    }
    if (sent.size !== len) {
      const keep = new Set(ids);
      for (const id of sent.keys()) if (!keep.has(id)) sent.delete(id);
    }
    return { ids, rows };
  }
}

const hasOwn = Object.prototype.hasOwnProperty;

function sameValue(x, y) {
  if (x === y) return true;
  if (!x || !y || typeof x !== "object" || typeof y !== "object") return false;
  if (Array.isArray(x)) {
    if (!Array.isArray(y) || x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) {
      if (!sameValue(x[i], y[i])) return false;
    }
    return true;
  }
  if (Array.isArray(y)) return false;
  let countX = 0;
  for (const k in x) {
    if (!hasOwn.call(x, k)) continue;
    countX++;
    if (!hasOwn.call(y, k) || !sameValue(x[k], y[k])) return false;
  }
  let countY = 0;
  for (const k in y) {
    if (hasOwn.call(y, k)) countY++;
  }
  return countX === countY;
}

// Rows from Manager.public: plain values, with a few small objects and arrays such as segments.
function sameRow(a, b) {
  if (a === b) return true;
  return sameValue(a, b);
}

module.exports = { ListDelta, sameRow };
