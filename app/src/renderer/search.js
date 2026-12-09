// Search helpers for the Finished tab.

window.parseQuery = (text) => {
  const seen = new Set();
  for (const part of String(text || "").toLocaleLowerCase().split(/\s+/)) {
    if (part) seen.add(part);
  }
  return [...seen];
};

window.siteOf = (url) => {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.startsWith("www.") ? host.slice(4) : host;
  } catch {
    return "";
  }
};

window.findTerms = (text, terms) => {
  if (!text || !terms || !terms.length) return [];
  const lower = text.toLocaleLowerCase();
  // Skip highlights when case folding changes string length so indexes stay aligned.
  if (lower.length !== text.length) return [];
  let ranges = null;
  for (let i = 0; i < terms.length; i++) {
    const raw = terms[i];
    if (!raw) continue;
    const needle = typeof raw === "string" ? raw.toLocaleLowerCase() : String(raw).toLocaleLowerCase();
    if (!needle) continue;
    let idx = lower.indexOf(needle, 0);
    if (idx < 0) continue;
    if (!ranges) ranges = [];
    const nlen = needle.length;
    while (idx >= 0) {
      ranges.push([idx, idx + nlen]);
      idx = lower.indexOf(needle, idx + 1);
    }
  }
  if (!ranges) return [];
  if (ranges.length === 1) return ranges;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [ranges[0]];
  let last = ranges[0];
  for (let i = 1; i < ranges.length; i++) {
    const cur = ranges[i];
    if (cur[0] <= last[1]) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push(cur);
      last = cur;
    }
  }
  return merged;
};

window.matchFields = (fields, terms) => {
  if (!terms || !terms.length) return true;
  if (!fields.length) return false;
  const hay = new Array(fields.length);
  for (let i = 0; i < fields.length; i++) hay[i] = String(fields[i] || "").toLocaleLowerCase();
  for (let t = 0; t < terms.length; t++) {
    const needle = String(terms[t] || "").toLocaleLowerCase();
    if (!needle) continue;
    let ok = false;
    for (let i = 0; i < hay.length; i++) {
      if (hay[i].includes(needle)) {
        ok = true;
        break;
      }
    }
    if (!ok) return false;
  }
  return true;
};
