#!/usr/bin/env node
/**
 * Compare two .srt subtitle files and highlight the differences.
 *
 * Subtitles are aligned by timing and text rather than by position, so an
 * inserted, removed, split or merged subtitle doesn't throw off everything
 * after it.
 *
 * Used by the web page (index.html) and as a command-line tool with Node.js:
 *
 *     node compare_srt.js old.srt new.srt [options]
 *
 * Run with --help for the options. Exit code: 0 if the files match, 1 if
 * there are differences, 2 for usage errors.
 *
 * This started as a port of py/compare_srt.py and gives the same results,
 * except that changes to only formatting tags or line breaks are shown as a
 * diff of the tags/line breaks instead of the before and after text.
 */

// ---------------------------------------------------------------- decoding

// Older subtitle files use a one-byte Windows code page instead of UTF-8.
// Each value is a display name and the most common letters of the languages
// that code page is used for, which guessLegacyEncoding() looks for.
export const LEGACY_ENCODINGS = {
  cp1255: ["Hebrew", "יוהמלאתבנשרכעדקפ"],
  cp1256: ["Arabic / Persian", "اليمنوهربتعكدسفقىةک"],
  cp1251: ["Cyrillic", "оеаинтсрвлкмдпуяыьі"],
  cp1253: ["Greek", "αοιετσνηυρπκμλάέίόήώ"],
  cp1252: ["Western European", ""],
  cp1250: ["Central European", ""],
  cp1254: ["Turkish", ""],
};

const webEncoding = (encoding) => "windows-" + encoding.slice(2); // cp1255 -> windows-1255

export function encodingName(encoding) {
  if (encoding in LEGACY_ENCODINGS) return `${LEGACY_ENCODINGS[encoding][0]} (windows-${encoding.slice(2)})`;
  return encoding.toUpperCase();
}

/**
 * Guess the code page of a file that isn't UTF-8.
 *
 * Mostly-ASCII text with some accented letters is Western European. For
 * non-Latin scripts, every code page turns the bytes into *some* letters,
 * so pick the one whose result is made of its language's common letters.
 */
export function guessLegacyEncoding(data) {
  let high = 0;
  let asciiLetters = 0;
  for (const b of data) {
    if (b >= 0x80) high++;
    else if ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) asciiLetters++;
  }
  if (high < 0.3 * (high + asciiLetters)) return "cp1252";

  let best = "cp1252";
  let bestScore = 0;
  for (const [encoding, [, common]] of Object.entries(LEGACY_ENCODINGS)) {
    if (!common) continue;
    let text;
    try {
      text = new TextDecoder(webEncoding(encoding), { fatal: true }).decode(data);
    } catch {
      continue; // byte that's unused in this code page
    }
    let letters = 0;
    let hits = 0;
    for (const c of text) {
      if (c.codePointAt(0) >= 0x80 && LETTER.test(c)) {
        letters++;
        if (common.includes(c.toLowerCase())) hits++;
      }
    }
    if (!letters) continue;
    const score = hits / letters;
    if (score > bestScore) [best, bestScore] = [encoding, score];
  }
  return bestScore >= 0.4 ? best : "cp1252";
}

/**
 * Decode a subtitle file (a Uint8Array); return [text, encoding used].
 *
 * UTF-8 and UTF-16 are recognized reliably and always win. Anything else is
 * decoded with `legacyEncoding` if given, otherwise with a guess.
 */
export function decode(data, legacyEncoding = null) {
  if (data[0] === 0xff && data[1] === 0xfe) return [new TextDecoder("utf-16le").decode(data), "utf-16"];
  if (data[0] === 0xfe && data[1] === 0xff) return [new TextDecoder("utf-16be").decode(data), "utf-16"];
  try {
    return [new TextDecoder("utf-8", { fatal: true }).decode(data), "utf-8"];
  } catch {
    // not UTF-8
  }
  const encoding = legacyEncoding || guessLegacyEncoding(data);
  return [new TextDecoder(webEncoding(encoding)).decode(data), encoding];
}

// ---------------------------------------------------------------- parsing

const TIME_RE = /(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)/;
const TAG_RE = /<[^>]+>|\{[^}]*\}/g; // <i>, </b>, {\an8}, ...

const toMs = (h, m, s, frac) =>
  ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(frac.padEnd(3, "0").slice(0, 3));

export function fmtMs(ms) {
  const sign = ms < 0 ? "-" : "";
  ms = Math.abs(ms);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${sign}${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

/** Parse SRT text into a list of {index, start, end, text, direction}. */
export function parseSrt(content) {
  content = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const subs = [];
  for (const block of content.trim().split(/\n\s*\n/)) {
    const lines = block.split("\n");
    const k = lines.findIndex((line) => TIME_RE.test(line));
    if (k < 0) continue; // no timing line: not a subtitle block
    const g = TIME_RE.exec(lines[k]).slice(1);
    const idx = k > 0 ? lines[k - 1].trim() : "";
    const index = /^\d+$/.test(idx) ? Number(idx) : subs.length + 1;
    const text = lines.slice(k + 1).map((line) => line.trim()).join("\n").trim();
    subs.push({ index, start: toMs(...g.slice(0, 4)), end: toMs(...g.slice(4)), text, direction: "ltr" });
  }
  return subs;
}

/** Decode and parse one file: {name, subtitles, encoding}. */
export function loadSrt(data, name, legacyEncoding = null) {
  const [text, encoding] = decode(data, legacyEncoding);
  const subtitles = parseSrt(text);
  // Each subtitle goes by the majority of its own letters; subtitles with
  // no letters or an exact tie follow the majority of the whole file.
  const fileDirection = textDirection(subtitles.map((s) => normalize(s.text)).join(" ")) || "ltr";
  for (const sub of subtitles) sub.direction = textDirection(normalize(sub.text)) || fileDirection;
  return { name, subtitles, encoding };
}

// ---------------------------------------------------------------- similarity

/** Strip formatting tags and collapse all whitespace (incl. line breaks). */
export const normalize = (text) => words(text.replace(TAG_RE, "")).join(" ");

const words = (text) => text.split(/\s+/).filter(Boolean);

const LETTER = /\p{L}/u;
// Letters of right-to-left scripts. Excludes their combining marks (vowel
// points) and digits, which don't set the direction of the text.
const RTL_SCRIPT = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}\p{Script=Yezidi}]/u;
const NOT_DIRECTIONAL = /[\p{M}\p{N}]/u;
const LTR_CHAR = /[\p{L}\p{Mc}]/u;
// Characters outside those scripts that also count, as in Unicode's bidi
// classes: Arabic ؛ and ؟, the Arabic letter mark and the right-to-left mark
// (common in Hebrew/Arabic subtitles); the left-to-right mark counts as LTR.
const EXTRA_RTL = new Set(["؛", "؟", "؜", "‏"]);
const EXTRA_LTR = new Set(["‎"]);

/**
 * Return "rtl" if most letters are right-to-left (Hebrew, Arabic, ...),
 * "ltr" if most are left-to-right, or null if there are no letters or it's a tie.
 *
 * Counting all letters, rather than looking only at the first one, keeps a
 * Hebrew line that starts with a Latin word (or a tag like <i>) right-to-left.
 */
export function textDirection(text) {
  let rtl = 0;
  let ltr = 0;
  for (const c of text) {
    if (RTL_SCRIPT.test(c)) {
      if (!NOT_DIRECTIONAL.test(c)) rtl++;
    } else if (EXTRA_RTL.has(c)) {
      rtl++;
    } else if (EXTRA_LTR.has(c) || LTR_CHAR.test(c)) {
      ltr++;
    }
  }
  if (rtl > ltr) return "rtl";
  if (ltr > rtl) return "ltr";
  return null;
}

/**
 * Port of Python's difflib.SequenceMatcher (with autojunk=False and no junk),
 * so that text similarity and word diffs match py/compare_srt.py exactly.
 * `a` and `b` are arrays (of characters or words).
 */
class SequenceMatcher {
  constructor(a, b) {
    this.a = a;
    this.b = b;
    this.b2j = new Map();
    b.forEach((x, j) => {
      if (!this.b2j.has(x)) this.b2j.set(x, []);
      this.b2j.get(x).push(j);
    });
  }

  findLongestMatch(alo, ahi, blo, bhi) {
    const { a, b, b2j } = this;
    let [besti, bestj, bestsize] = [alo, blo, 0];
    let j2len = new Map();
    for (let i = alo; i < ahi; i++) {
      const newj2len = new Map();
      for (const j of b2j.get(a[i]) || []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) || 0) + 1;
        newj2len.set(j, k);
        if (k > bestsize) [besti, bestj, bestsize] = [i - k + 1, j - k + 1, k];
      }
      j2len = newj2len;
    }
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) [besti, bestj, bestsize] = [besti - 1, bestj - 1, bestsize + 1];
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) bestsize++;
    return [besti, bestj, bestsize];
  }

  matchingBlocks() {
    if (this._blocks) return this._blocks;
    const [la, lb] = [this.a.length, this.b.length];
    const queue = [[0, la, 0, lb]];
    const blocks = [];
    while (queue.length) {
      const [alo, ahi, blo, bhi] = queue.pop();
      const [i, j, k] = this.findLongestMatch(alo, ahi, blo, bhi);
      if (k) {
        blocks.push([i, j, k]);
        if (alo < i && blo < j) queue.push([alo, i, blo, j]);
        if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
      }
    }
    blocks.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
    // Merge adjacent blocks.
    const merged = [];
    let [i1, j1, k1] = [0, 0, 0];
    for (const [i2, j2, k2] of blocks) {
      if (i1 + k1 === i2 && j1 + k1 === j2) k1 += k2;
      else {
        if (k1) merged.push([i1, j1, k1]);
        [i1, j1, k1] = [i2, j2, k2];
      }
    }
    if (k1) merged.push([i1, j1, k1]);
    merged.push([la, lb, 0]);
    return (this._blocks = merged);
  }

  ratio() {
    const matches = this.matchingBlocks().reduce((sum, [, , k]) => sum + k, 0);
    const total = this.a.length + this.b.length;
    return total ? (2 * matches) / total : 1;
  }

  opcodes() {
    let [i, j] = [0, 0];
    const ops = [];
    for (const [ai, bj, size] of this.matchingBlocks()) {
      const tag = i < ai && j < bj ? "replace" : i < ai ? "delete" : j < bj ? "insert" : "";
      if (tag) ops.push([tag, i, ai, j, bj]);
      [i, j] = [ai + size, bj + size];
      if (size) ops.push(["equal", ai, i, bj, j]);
    }
    return ops;
  }
}

const span = (group) => [group[0].start, group[group.length - 1].end];
const joined = (group) => group.map((s) => normalize(s.text)).join(" ");

function timeIou(a, b) {
  const [[s1, e1], [s2, e2]] = [span(a), span(b)];
  const inter = Math.max(0, Math.min(e1, e2) - Math.max(s1, s2));
  const union = Math.max(e1, e2) - Math.min(s1, s2);
  return union > 0 ? inter / union : 0;
}

const textRatio = (x, y) => (x === y ? 1 : new SequenceMatcher(Array.from(x), Array.from(y)).ratio());

const MATCH_THRESHOLD = 0.4; // minimum score to treat two groups as the same subtitle
const MAX_GROUP = 3; // largest split/merge detected (1:3 or 3:1)
const GROUP_PENALTY = 0.05; // prefer a plain 1:1 match when scores are close
const MAX_DRIFT = 2000; // ms; non-overlapping groups further apart than this never match

/** Fraction of `part`'s duration that falls inside the span of `group`. */
function covered(part, group) {
  const [s, e] = span(group);
  const inter = Math.max(0, Math.min(part.end, e) - Math.max(part.start, s));
  return part.end > part.start ? inter / (part.end - part.start) : 0;
}

function score(a, b) {
  // In a split/merge, every piece must sit mostly inside the single subtitle;
  // otherwise it's a neighbouring added/removed subtitle, not a piece of it.
  if (a.length > 1 && a.some((s) => covered(s, b) < 0.5)) return 0;
  if (b.length > 1 && b.some((s) => covered(s, a) < 0.5)) return 0;
  const iou = timeIou(a, b);
  if (iou === 0 && Math.abs(a[0].start - b[0].start) > MAX_DRIFT) return 0;
  return 0.6 * iou + 0.4 * textRatio(joined(a), joined(b));
}

// ---------------------------------------------------------------- alignment

/** Align two subtitle lists into pairs: {kind, a: [...], b: [...]}. */
export function align(A, B) {
  const shapes = [[1, 1]];
  for (let k = 2; k <= MAX_GROUP; k++) shapes.push([1, k]);
  for (let k = 2; k <= MAX_GROUP; k++) shapes.push([k, 1]);

  let [i, j] = [0, 0];
  const out = [];
  while (i < A.length && j < B.length) {
    let best = [-1, 1, 1];
    for (const [na, nb] of shapes) {
      if (i + na > A.length || j + nb > B.length) continue;
      let s = score(A.slice(i, i + na), B.slice(j, j + nb));
      if (na !== 1 || nb !== 1) s -= GROUP_PENALTY;
      if (s > best[0]) best = [s, na, nb];
    }
    const [s, na, nb] = best;

    if (s >= MATCH_THRESHOLD) {
      const kind = na === 1 && nb === 1 ? "match" : na === 1 ? "split" : "merge";
      out.push({ kind, a: A.slice(i, i + na), b: B.slice(j, j + nb) });
      i += na;
      j += nb;
    } else if (A[i].start <= B[j].start) {
      out.push({ kind: "removed", a: [A[i]], b: [] });
      i++;
    } else {
      out.push({ kind: "added", a: [], b: [B[j]] });
      j++;
    }
  }
  for (const a of A.slice(i)) out.push({ kind: "removed", a: [a], b: [] });
  for (const b of B.slice(j)) out.push({ kind: "added", a: [], b: [b] });
  return out;
}

// ---------------------------------------------------------------- reporting

const escapeHtml = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

/**
 * Renders highlights as ANSI colors, plain-text markers, or HTML spans.
 *
 * In "html" mode every piece of subtitle text must go through either a
 * highlight method or text(), so that it gets escaped.
 */
class Style {
  constructor(mode) {
    this.mode = mode; // "ansi" | "plain" | "html"
  }

  text(s) {
    return this.mode === "html" ? escapeHtml(s) : s;
  }

  /**
   * Lay out already-rendered subtitle text in its own direction.
   *
   * Subtitle text may be right-to-left (Hebrew, Arabic, ...) while the
   * report line around it is left-to-right; <bdi> keeps the two apart,
   * so punctuation lands on the correct side.
   */
  isolate(rendered, direction) {
    return this.mode === "html" ? `<bdi dir="${direction}">${rendered}</bdi>` : rendered;
  }

  wrap(name, code, s, plain = (x) => x) {
    if (this.mode === "ansi") return `\x1b[${code}m${s}\x1b[0m`;
    if (this.mode === "html") return `<span class="${name}">${escapeHtml(s)}</span>`;
    return plain(s);
  }

  removed = (s) => this.wrap("removed", "9;31", s, (x) => `[-${x}-]`);
  added = (s) => this.wrap("added", "32", s, (x) => `{+${x}+}`);
  head = (s) => this.wrap("head", "1;36", s);
  dim = (s) => this.wrap("dim", "2", s);
  red = (s) => this.wrap("red", "31", s);
  green = (s) => this.wrap("green", "32", s);
  yellow = (s) => this.wrap("yellow", "33", s);
}

function wordDiff(oldText, newText, direction, st) {
  const [a, b] = [words(oldText), words(newText)];
  const parts = [];
  for (const [op, i1, i2, j1, j2] of new SequenceMatcher(a, b).opcodes()) {
    if (op === "equal") {
      parts.push(st.text(a.slice(i1, i2).join(" ")));
      continue;
    }
    if (i2 > i1) parts.push(st.removed(a.slice(i1, i2).join(" ")));
    if (j2 > j1) parts.push(st.added(b.slice(j1, j2).join(" ")));
  }
  return st.isolate(parts.join(" "), direction);
}

const oneLine = (text) => text.replace(/\n/g, " / ");

/** One subtitle on one line: prefix, index, times, then its text. */
function subLine(prefix, sub, st, color) {
  const meta = `${prefix}#${String(sub.index).padEnd(5)} ${fmtMs(sub.start)} --> ${fmtMs(sub.end)}  `;
  return color(meta) + st.isolate(color(oneLine(sub.text)), sub.direction);
}

const ids = (group) => group.map((s) => `#${s.index}`).join("+");

// Raw subtitle text split into formatting tags, line breaks and words.
const RAW_TOKEN = /<[^>]+>|\{[^}]*\}|\n|[^\s<{]+|[<{]/g;
const IS_TAG = /^(?:<[^>]+>|\{[^}]*\})$/;

/**
 * Split raw text into tokens {text, space, tag}: `space` says whether the
 * token was preceded by whitespace (so the text can be put back together),
 * `tag` marks formatting tags. Line breaks become a "/" token.
 */
function rawTokens(raw) {
  const tokens = [];
  let last = 0;
  let afterBreak = false;
  for (const m of raw.matchAll(RAW_TOKEN)) {
    const space = afterBreak || /\s/.test(raw.slice(last, m.index));
    last = m.index + m[0].length;
    afterBreak = m[0] === "\n";
    const tag = IS_TAG.test(m[0]);
    tokens.push({ text: afterBreak ? "/" : m[0], space: space || afterBreak, tag, word: !tag && !afterBreak });
  }
  return tokens;
}

/**
 * Pair up the tokens of two texts. When both have the same words (the usual
 * case here), each word is pinned in place and only the tags and line breaks
 * between words are diffed, so a moved line break shows as a moved "/"
 * rather than as a moved word. Returns opcodes like SequenceMatcher's.
 */
function rawOpcodes(a, b) {
  const wordsOf = (tokens) => tokens.filter((t) => t.word).map((t) => t.text);
  if (JSON.stringify(wordsOf(a)) !== JSON.stringify(wordsOf(b))) {
    return new SequenceMatcher(a.map((t) => t.text), b.map((t) => t.text)).opcodes(); // e.g. a tag inside a word
  }
  const ops = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    // The run of tags/line breaks before the next word (or the end).
    let [i2, j2] = [i, j];
    while (i2 < a.length && !a[i2].word) i2++;
    while (j2 < b.length && !b[j2].word) j2++;
    const gap = new SequenceMatcher(a.slice(i, i2).map((t) => t.text), b.slice(j, j2).map((t) => t.text));
    for (const [op, x1, x2, y1, y2] of gap.opcodes()) ops.push([op, i + x1, i + x2, j + y1, j + y2]);
    if (i2 < a.length) ops.push(["equal", i2, i2 + 1, j2, j2 + 1]); // the word itself
    [i, j] = [i2 + 1, j2 + 1];
  }
  return ops;
}

/**
 * Diff two raw texts that differ only in formatting tags, line breaks or
 * spacing, highlighting just the tags and line breaks that changed. Each tag
 * is isolated as left-to-right, so "<i>" isn't reversed or mirrored inside
 * right-to-left text.
 */
function rawDiff(rawA, rawB, direction, st) {
  const [a, b] = [rawTokens(rawA), rawTokens(rawB)];
  let out = "";
  const emit = (tokens, style) => {
    let buffer = "";
    const flush = () => {
      if (buffer) out += style(buffer);
      buffer = "";
    };
    for (const tok of tokens) {
      // The space before a highlighted run goes outside the highlight.
      const space = (out || buffer) && tok.space ? " " : "";
      if (tok.tag) {
        flush();
        out += st.text(space) + st.isolate(style(tok.text), "ltr");
      } else if (!buffer) {
        out += st.text(space);
        buffer = tok.text;
      } else {
        buffer += space + tok.text;
      }
    }
    flush();
  };
  for (const [op, i1, i2, j1, j2] of rawOpcodes(a, b)) {
    if (op === "equal") emit(a.slice(i1, i2), (s) => st.text(s));
    else {
      emit(a.slice(i1, i2), st.removed);
      emit(b.slice(j1, j2), st.added);
    }
  }
  return st.isolate(out, direction);
}

/** Describe how the text differs, or null if it is identical. */
function textChange(a, b, st) {
  const rawA = a.map((s) => s.text).join("\n");
  const rawB = b.map((s) => s.text).join("\n");
  const [normA, normB] = [joined(a), joined(b)];
  if (normA !== normB) {
    const direction = textDirection(normA + " " + normB) || b[0].direction;
    return wordDiff(normA, normB, direction, st);
  }
  if (a.length !== b.length || rawA === rawB) return null; // split/merge with same words, or truly identical
  const label = words(rawA).join(" ") === words(rawB).join(" ") ? "line breaks / spacing only" : "formatting tags only";
  return st.yellow(label) + st.text("   ") + rawDiff(rawA, rawB, a[0].direction, st);
}

function timingChange(a, b, tolerance) {
  const [[s1, e1], [s2, e2]] = [span(a), span(b)];
  const [ds, de] = [s2 - s1, e2 - e1];
  const signed = (n) => (n >= 0 ? "+" : "") + n;
  const parts = [];
  if (Math.abs(ds) > tolerance) parts.push(`start ${signed(ds)} ms`);
  if (Math.abs(de) > tolerance) parts.push(`end ${signed(de)} ms`);
  return parts.join(", ") || null;
}

/** Turn aligned pairs into report lines, plus a count of each kind. */
function render(pairs, tolerance, showAll, st) {
  const counts = { identical: 0, changed: 0, split: 0, merge: 0, removed: 0, added: 0 };
  const out = [];

  for (const p of pairs) {
    if (p.kind === "removed") {
      counts.removed++;
      out.push(subLine("- REMOVED  ", p.a[0], st, st.red));
      continue;
    }
    if (p.kind === "added") {
      counts.added++;
      out.push(subLine("+ ADDED    ", p.b[0], st, st.green));
      continue;
    }

    const timing = timingChange(p.a, p.b, tolerance);
    const text = textChange(p.a, p.b, st);

    if (p.kind === "match") {
      if (!timing && !text) {
        counts.identical++;
        if (showAll) out.push(subLine("  SAME     ", p.a[0], st, st.dim));
        continue;
      }
      counts.changed++;
      const [a, b] = [p.a[0], p.b[0]];
      out.push(st.head(`~ CHANGED  #${a.index} -> #${b.index}`) + st.text(`   ${fmtMs(a.start)} --> ${fmtMs(a.end)}`));
    } else {
      counts[p.kind]++;
      const label = p.kind === "split" ? "SPLIT   " : "MERGED  ";
      out.push(st.head(`~ ${label} ${ids(p.a)} -> ${ids(p.b)}`));
      for (const s of p.a) out.push(subLine("    old ", s, st, st.dim));
      for (const s of p.b) out.push(subLine("    new ", s, st, st.dim));
    }

    if (timing) out.push(st.text(`    timing: ${timing}`));
    if (text) out.push(st.text("    text:   ") + text);
  }

  return { lines: out, counts };
}

/**
 * Decode, align and render two files (Uint8Arrays). Used by both the web
 * page and the command line. Returns {old, new, lines, counts}, where old
 * and new are {name, subtitles, encoding}.
 */
export function compare(oldData, newData, options = {}) {
  const {
    tolerance = 40, // ignore timing differences up to this many ms
    offset = 0, // the new file is shifted by this many ms; undo that first
    showAll = false, // also list identical subtitles
    mode = "plain", // "plain" | "ansi" | "html"
    encoding = null, // code page for files that aren't UTF-8, instead of guessing
    oldName = "old",
    newName = "new",
  } = options;
  const oldSrt = loadSrt(oldData, oldName, encoding);
  const newSrt = loadSrt(newData, newName, encoding);
  if (offset) {
    for (const sub of newSrt.subtitles) {
      sub.start -= offset;
      sub.end -= offset;
    }
  }
  const { lines, counts } = render(align(oldSrt.subtitles, newSrt.subtitles), tolerance, showAll, new Style(mode));
  return { old: oldSrt, new: newSrt, lines, counts };
}

// ---------------------------------------------------------------- command line

const HELP = `usage: node compare_srt.js old.srt new.srt [options]

Compare two .srt files and highlight the differences.

options:
  --tolerance MS       ignore timing differences up to MS milliseconds (default 40)
  --offset MS          the new file is shifted by MS ms; undo that before comparing
  --all                also print identical subtitles
  --no-color           use text markers instead of colors
  --encoding CODEPAGE  code page for files that aren't UTF-8, instead of
                       guessing: ${Object.entries(LEGACY_ENCODINGS)
                         .map(([k, [name]]) => `${k} (${name})`)
                         .join(", ")}
  -h, --help           show this help

Exit code: 0 if the files match, 1 if there are differences.`;

function parseArgs(argv) {
  const usageError = (msg) => {
    process.stderr.write(`${HELP.split("\n")[0]}\ncompare_srt.js: error: ${msg}\n`);
    process.exit(2);
  };
  const opts = { tolerance: 40, offset: 0, all: false, noColor: false, encoding: null, files: [] };
  for (let i = 0; i < argv.length; i++) {
    let [arg, value] = argv[i].startsWith("--") && argv[i].includes("=") ? argv[i].split(/=(.*)/s) : [argv[i]];
    const takeValue = () => {
      if (value === undefined) {
        if (i + 1 >= argv.length) usageError(`argument ${arg}: expected one argument`);
        value = argv[++i];
      }
      return value;
    };
    const takeInt = () => {
      const v = takeValue();
      if (!/^[+-]?\d+$/.test(v.trim())) usageError(`argument ${arg}: invalid int value: '${v}'`);
      return Number(v);
    };
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(HELP + "\n");
      process.exit(0);
    } else if (arg === "--tolerance") opts.tolerance = takeInt();
    else if (arg === "--offset") opts.offset = takeInt();
    else if (arg === "--all") opts.all = true;
    else if (arg === "--no-color") opts.noColor = true;
    else if (arg === "--encoding") {
      const v = takeValue();
      if (!(v in LEGACY_ENCODINGS)) usageError(`argument --encoding: invalid choice: '${v}' (choose from ${Object.keys(LEGACY_ENCODINGS).join(", ")})`);
      opts.encoding = v;
    } else if (arg.startsWith("-") && arg !== "-" && !/^-\d/.test(arg)) usageError(`unrecognized arguments: ${arg}`);
    else opts.files.push(arg);
  }
  if (opts.files.length !== 2) usageError("expected two files: old.srt new.srt");
  return opts;
}

async function main() {
  const { readFileSync } = await import("node:fs");
  const args = parseArgs(process.argv.slice(2));
  const [oldPath, newPath] = args.files;
  const mode = !args.noColor && process.stdout.isTTY ? "ansi" : "plain";

  let result;
  try {
    result = compare(readFileSync(oldPath), readFileSync(newPath), {
      tolerance: args.tolerance,
      offset: args.offset,
      showAll: args.all,
      mode,
      encoding: args.encoding,
      oldName: oldPath,
      newName: newPath,
    });
  } catch (e) {
    if (e.code !== "ENOENT" && e.code !== "EISDIR") throw e;
    process.stderr.write(`compare_srt.js: can't read ${e.path}\n`);
    process.exit(2);
  }

  const st = new Style(mode);
  const out = [];
  for (const [label, srt] of [["old", result.old], ["new", result.new]])
    out.push(st.dim(`${label}: ${srt.name} (${srt.subtitles.length} subtitles, ${encodingName(srt.encoding)})`));
  if (args.offset) out.push(st.dim(`new file shifted by ${-args.offset >= 0 ? "+" : ""}${-args.offset} ms before comparing`));
  out.push("", ...result.lines, "");
  out.push(Object.entries(result.counts).map(([k, v]) => `${v} ${k}`).join(", "));
  process.stdout.write(out.join("\n") + "\n");

  const differences = Object.entries(result.counts).reduce((sum, [k, v]) => sum + (k === "identical" ? 0 : v), 0);
  process.exitCode = differences ? 1 : 0;
}

// Run main() only when started from the command line, not when imported.
if (typeof process !== "undefined" && process.argv?.[1]) {
  const { fileURLToPath } = await import("node:url");
  const { resolve } = await import("node:path");
  const same = (p, q) => (process.platform === "win32" ? p.toLowerCase() === q.toLowerCase() : p === q);
  if (same(fileURLToPath(import.meta.url), resolve(process.argv[1]))) await main();
}
