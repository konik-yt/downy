// Subtitle tracks of a video: which ones yt-dlp lists that Downy can fetch, how a remembered
// choice of languages maps onto them, and the ffmpeg arguments that embed or convert them.
// Everything here is pure, so manager.js only has to fetch the files and run ffmpeg.

const FETCHABLE = /^https?$/;
const ORIGINAL = / \(Original\)$/;

// What a file container stores subtitles as. WebM only takes WebVTT.
const CODECS = { mp4: "mov_text", mkv: "srt" };

// ISO 639-1 to ISO 639-2/T. MP4 reads the three-letter tag of a track and drops a two-letter one.
// The old codes YouTube still uses for Hebrew, Indonesian and Yiddish are listed beside the new ones.
const TERMINOLOGY = new Map(`
  aa:aar ab:abk ae:ave af:afr ak:aka am:amh an:arg ar:ara as:asm av:ava ay:aym az:aze
  ba:bak be:bel bg:bul bi:bis bm:bam bn:ben bo:bod br:bre bs:bos
  ca:cat ce:che ch:cha co:cos cr:cre cs:ces cu:chu cv:chv cy:cym
  da:dan de:deu dv:div dz:dzo ee:ewe el:ell en:eng eo:epo es:spa et:est eu:eus
  fa:fas ff:ful fi:fin fj:fij fo:fao fr:fra fy:fry
  ga:gle gd:gla gl:glg gn:grn gu:guj gv:glv
  ha:hau he:heb hi:hin ho:hmo hr:hrv ht:hat hu:hun hy:hye hz:her
  ia:ina id:ind ie:ile ig:ibo ii:iii ik:ipk in:ind io:ido is:isl it:ita iu:iku iw:heb
  ja:jpn ji:yid jv:jav
  ka:kat kg:kon ki:kik kj:kua kk:kaz kl:kal km:khm kn:kan ko:kor kr:kau ks:kas ku:kur kv:kom kw:cor ky:kir
  la:lat lb:ltz lg:lug li:lim ln:lin lo:lao lt:lit lu:lub lv:lav
  mg:mlg mh:mah mi:mri mk:mkd ml:mal mn:mon mr:mar ms:msa mt:mlt my:mya
  na:nau nb:nob nd:nde ne:nep ng:ndo nl:nld nn:nno no:nor nr:nbl nv:nav ny:nya
  oc:oci oj:oji om:orm or:ori os:oss
  pa:pan pi:pli pl:pol ps:pus pt:por qu:que rm:roh rn:run ro:ron ru:rus rw:kin
  sa:san sc:srd sd:snd se:sme sg:sag si:sin sk:slk sl:slv sm:smo sn:sna so:som sq:sqi sr:srp ss:ssw st:sot su:sun sv:swe sw:swa
  ta:tam te:tel tg:tgk th:tha ti:tir tk:tuk tl:tgl tn:tsn to:ton tr:tur ts:tso tt:tat tw:twi ty:tah
  ug:uig uk:ukr ur:urd uz:uzb ve:ven vi:vie vo:vol wa:wln wo:wol xh:xho yi:yid yo:yor za:zha zh:zho zu:zul
`.trim().split(/\s+/).map((pair) => pair.split(":")));

// Matroska wants ISO 639-2/B, which differs from the /T code for these 20 languages.
const BIBLIOGRAPHIC = {
  bod: "tib", ces: "cze", cym: "wel", deu: "ger", ell: "gre", eus: "baq", fas: "per", fra: "fre", hye: "arm", isl: "ice",
  kat: "geo", mkd: "mac", mri: "mao", msa: "may", mya: "bur", nld: "dut", ron: "rum", slk: "slo", sqi: "alb", zho: "chi",
};

// "de-AT" -> "deu" for MP4 and "ger" for MKV. The region is dropped, and an unknown language is "und".
function langTag(lang, container) {
  const primary = String(lang || "").toLowerCase().split(/[-_]/)[0];
  const code = /^[a-z]{3}$/.test(primary) ? primary : TERMINOLOGY.get(primary) || "und";
  return container === "mkv" ? BIBLIOGRAPHIC[code] || code : code;
}

// The file Downy fetches for a track: SRT if there is one, else VTT. An HLS playlist
// (protocol m3u8_native) has the same ext but is not a subtitle file.
function pickFile(files) {
  const list = Array.isArray(files) ? files : [];
  for (const ext of ["srt", "vtt"]) {
    const f = list.find((x) => x?.ext === ext && FETCHABLE.test(x.protocol || "https") && /^https?:\/\//i.test(x.url || ""));
    if (f) return f;
  }
  return null;
}

// YouTube makes every machine translation by adding tlang to the link of the original captions.
function translated(url) {
  if (!url.includes("tlang")) return false;
  try {
    return new URL(url).searchParams.has("tlang");
  } catch {
    return false;
  }
}

const byName = (a, b) => a.name.localeCompare(b.name, "en");

// The tracks of a yt-dlp info dict that can be fetched, manual ones first, each group by name.
// Machine translations are left out: YouTube offers about 160 of them for every video.
function tracks(info) {
  const manual = [];
  const subs = info?.subtitles;
  if (subs) {
    for (const key in subs) {
      const file = pickFile(subs[key]);
      if (!file) continue;
      const lang = key.endsWith("-orig") ? key.slice(0, -5) : key;
      manual.push({ id: key, key, lang, name: file.name || key, auto: false, url: file.url, ext: file.ext });
    }
    if (manual.length > 1) manual.sort(byName);
  }
  const auto = [];
  const autoCaps = info?.automatic_captions;
  if (autoCaps) {
    const hasOriginal = Object.keys(autoCaps).some((key) => key.endsWith("-orig") && pickFile(autoCaps[key]));
    for (const key in autoCaps) {
      if (hasOriginal && !key.endsWith("-orig")) continue;
      const file = pickFile(autoCaps[key]);
      if (!file) continue;
      if (!hasOriginal && translated(file.url)) continue;
      const lang = key.endsWith("-orig") ? key.slice(0, -5) : key;
      const name = file.name || key;
      auto.push({ id: `auto:${lang}`, key, lang, name: name.replace(ORIGINAL, ""), auto: true, url: file.url, ext: file.ext });
    }
    if (auto.length > 1) auto.sort(byName);
  }
  return [...manual, ...auto];
}

// What the windows get: no links, since they expire and the renderer has no use for them.
function publicTracks(list) {
  return list.map(({ id, lang, name, auto }) => ({ id, lang, name, auto }));
}

// The ids to tick for the languages remembered from earlier downloads. A human-made track wins over a generated one.
// Exact matches win over fallbacks. A base code also matches legacy synonyms (he/iw, id/in, yi/ji) and regional tracks (en -> en-US).
function preselect(list, langs) {
  if (!langs?.length || !list.length) return [];
  const manualByLang = new Map();
  const autoByLang = new Map();
  const manualByTag = new Map();
  const autoByTag = new Map();
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    const tag = langTag(t.lang, "mp4");
    if (!t.auto) {
      if (!manualByLang.has(t.lang)) manualByLang.set(t.lang, t.id);
      if (tag !== "und" && !manualByTag.has(tag)) manualByTag.set(tag, t.id);
    } else {
      if (!autoByLang.has(t.lang)) autoByLang.set(t.lang, t.id);
      if (tag !== "und" && !autoByTag.has(tag)) autoByTag.set(tag, t.id);
    }
  }
  const seen = new Set();
  const ids = [];
  for (let i = 0; i < langs.length; i++) {
    const lang = langs[i];
    const base = typeof lang === "string" && !/[-_]/.test(lang);
    const tag = base ? langTag(lang, "mp4") : "und";
    const id = manualByLang.get(lang)
      || (tag !== "und" && manualByTag.get(tag))
      || autoByLang.get(lang)
      || (tag !== "und" && autoByTag.get(tag))
      || null;
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function matchesLang(trackLang, requested) {
  if (trackLang === requested) return true;
  if (typeof requested !== "string" || /[-_]/.test(requested)) return false;
  const tag = langTag(requested, "mp4");
  return tag !== "und" && langTag(trackLang, "mp4") === tag;
}

// The remembered languages after a download. A language this video does not offer stays,
// so choosing German once still holds on the next video that has it. Base codes follow the
// same synonym and regional fallback rules as preselect(), so unticking removes them and
// keeping a fallback track does not store a duplicate code.
function remember(prev, list, pickedIds) {
  const pickedSet = new Set(pickedIds);
  const offered = new Set();
  const picked = [];
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    offered.add(t.lang);
    if (pickedSet.has(t.id)) picked.push(t.lang);
  }
  const out = new Set();
  const renewed = [];
  const covered = new Set();
  for (const l of prev || []) {
    const hasExact = offered.has(l);
    let anyOffered = hasExact;
    if (!anyOffered) {
      for (const lang of offered) {
        if (matchesLang(lang, l)) {
          anyOffered = true;
          break;
        }
      }
    }
    if (!anyOffered) {
      out.add(l);
    } else if (!hasExact) {
      let matched = false;
      for (const lang of picked) {
        if (matchesLang(lang, l)) {
          matched = true;
          covered.add(lang);
        }
      }
      if (matched) renewed.push(l);
    }
  }
  for (const lang of renewed) out.add(lang);
  for (const lang of picked) if (!covered.has(lang)) out.add(lang);
  return [...out];
}

// What a track is called in a player's menu and in a message.
const label = (t) => t.name + (t.auto ? " (auto-generated)" : "");

const LEGACY_LANGS = new Set(["iw", "in", "ji"]);
const LEGACY_CANON = { iw: "he", in: "id", ji: "yi" };
const LANG_NAMES = new Intl.DisplayNames(["en"], { type: "language" });

function languageName(code) {
  try {
    return LANG_NAMES.of(String(code).replace(/_/g, "-")) || code;
  } catch {
    return code;
  }
}

// Trims codes, maps legacy YouTube synonyms (iw/in/ji) to their modern codes, and removes duplicates.
function normalizeLangs(langs) {
  const out = new Set();
  for (const raw of langs || []) {
    if (typeof raw !== "string") continue;
    const code = raw.trim();
    if (code) out.add(LEGACY_CANON[code] || code);
  }
  return [...out];
}

// The languages the playlist picker offers, sorted by name, plus any remembered codes outside the base list.
function languageOptions(extra = []) {
  const remembered = new Set(normalizeLangs(extra));
  const out = [];
  const seenNames = new Set();
  const add = (code, keep) => {
    const name = languageName(code);
    // Electron ships a smaller ICU table that returns the raw code for some rare languages,
    // and maps aliases such as "tw" and "ak" to the same name.
    if (!keep && (name === code || seenNames.has(name))) return;
    if (seenNames.has(name)) return;
    seenNames.add(name);
    out.push({ id: code, lang: code, name, auto: false });
  };
  for (const code of remembered) add(code, true);
  for (const code of TERMINOLOGY.keys()) {
    if (!LEGACY_LANGS.has(code) && !remembered.has(code)) add(code, false);
  }
  return out.sort(byName);
}

// ffmpeg arguments for subtitles that are already .srt files: subs is [{ file, lang, name, auto }].
// The inputs go after the video's own inputs, which number firstIndex. The outputs go after
// "-c copy", since ffmpeg lets the last codec option that matches a stream win.
function muxArgs(subs, firstIndex, container) {
  if (!subs.length) return { inputs: [], outputs: [] };
  return {
    inputs: subs.flatMap((s) => ["-i", s.file]),
    outputs: [
      ...subs.flatMap((_, k) => ["-map", `${firstIndex + k}:0`]),
      "-c:s", CODECS[container],
      ...subs.flatMap((s, k) => [
        `-metadata:s:s:${k}`, `language=${langTag(s.lang, container)}`,
        `-metadata:s:s:${k}`, `title=${label(s)}`,
      ]),
    ],
  };
}

// Turns a fetched .srt or .vtt into an .srt. A clip is cut on the output side: on the input side
// ffmpeg gives a subtitle file the wrong cue times.
function convertArgs(src, out, clip) {
  return ["-i", src, ...(clip ? ["-ss", String(clip.start), "-t", String(clip.end - clip.start)] : []), out];
}

module.exports = { tracks, publicTracks, preselect, remember, normalizeLangs, languageOptions, langTag, label, muxArgs, convertArgs };
