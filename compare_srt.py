#!/usr/bin/env python3
"""Compare two .srt subtitle files and highlight the differences.

Subtitles are aligned by timing and text rather than by position, so an
inserted, removed, split or merged subtitle doesn't throw off everything
after it.

Usage:
    python compare_srt.py old.srt new.srt [options]

Options:
    --tolerance MS   timing differences up to MS are ignored (default 40)
    --offset MS      shift the second file by -MS before comparing, for a
                     file that was re-synced by a constant amount
    --all            also print subtitles that are identical
    --no-color       plain-text markers instead of ANSI colors

Exit code: 0 if the files match, 1 if there are differences.
"""

import argparse
import difflib
import html
import os
import re
import sys
from dataclasses import dataclass, field

# ---------------------------------------------------------------- model


@dataclass
class Subtitle:
    index: int
    start: int  # milliseconds
    end: int  # milliseconds
    text: str  # raw text, line breaks kept


@dataclass
class SRT:
    path: str
    subtitles: list[Subtitle] = field(default_factory=list)

    @classmethod
    def load(cls, path: str) -> "SRT":
        return cls(path, parse_srt(read_text(path)))

    def shift(self, ms: int) -> None:
        for sub in self.subtitles:
            sub.start += ms
            sub.end += ms


@dataclass
class Pair:
    """One aligned unit: subtitle(s) from A matched with subtitle(s) from B."""

    kind: str  # match | split | merge | removed | added
    a: list[Subtitle]
    b: list[Subtitle]


# ---------------------------------------------------------------- parsing

TIME_RE = re.compile(
    r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)"
)
TAG_RE = re.compile(r"<[^>]+>|\{[^}]*\}")  # <i>, </b>, {\an8}, ...


def read_text(path: str) -> str:
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            with open(path, encoding=encoding) as f:
                return f.read()
        except UnicodeDecodeError:
            continue
    with open(path, encoding="latin-1") as f:  # never fails
        return f.read()


def to_ms(h: str, m: str, s: str, frac: str) -> int:
    return ((int(h) * 60 + int(m)) * 60 + int(s)) * 1000 + int(frac.ljust(3, "0")[:3])


def fmt_ms(ms: int) -> str:
    sign = "-" if ms < 0 else ""
    ms = abs(ms)
    h, rem = divmod(ms, 3_600_000)
    m, rem = divmod(rem, 60_000)
    s, ms = divmod(rem, 1000)
    return f"{sign}{h:02}:{m:02}:{s:02},{ms:03}"


def parse_srt(content: str) -> list[Subtitle]:
    content = content.replace("\r\n", "\n").replace("\r", "\n")
    subs: list[Subtitle] = []
    for block in re.split(r"\n\s*\n", content.strip()):
        lines = block.split("\n")
        for k, line in enumerate(lines):
            m = TIME_RE.search(line)
            if m:
                break
        else:
            continue  # no timing line: not a subtitle block
        g = m.groups()
        idx = lines[k - 1].strip() if k > 0 else ""
        index = int(idx) if idx.isdigit() else len(subs) + 1
        text = "\n".join(line.strip() for line in lines[k + 1 :]).strip()
        subs.append(Subtitle(index, to_ms(*g[:4]), to_ms(*g[4:]), text))
    return subs


# ---------------------------------------------------------------- similarity


def normalize(text: str) -> str:
    """Strip formatting tags and collapse all whitespace (incl. line breaks)."""
    return " ".join(TAG_RE.sub("", text).split())


def span(group: list[Subtitle]) -> tuple[int, int]:
    return group[0].start, group[-1].end


def joined(group: list[Subtitle]) -> str:
    return " ".join(normalize(s.text) for s in group)


def time_iou(a: list[Subtitle], b: list[Subtitle]) -> float:
    (s1, e1), (s2, e2) = span(a), span(b)
    inter = max(0, min(e1, e2) - max(s1, s2))
    union = max(e1, e2) - min(s1, s2)
    return inter / union if union > 0 else 0.0


def text_ratio(x: str, y: str) -> float:
    if x == y:
        return 1.0
    return difflib.SequenceMatcher(None, x, y, autojunk=False).ratio()


MATCH_THRESHOLD = 0.4  # minimum score to treat two groups as the same subtitle
MAX_GROUP = 3  # largest split/merge detected (1:3 or 3:1)
GROUP_PENALTY = 0.05  # prefer a plain 1:1 match when scores are close
MAX_DRIFT = 2000  # ms; non-overlapping groups further apart than this never match


def covered(part: Subtitle, group: list[Subtitle]) -> float:
    """Fraction of `part`'s duration that falls inside the span of `group`."""
    s, e = span(group)
    inter = max(0, min(part.end, e) - max(part.start, s))
    return inter / (part.end - part.start) if part.end > part.start else 0.0


def score(a: list[Subtitle], b: list[Subtitle]) -> float:
    # In a split/merge, every piece must sit mostly inside the single subtitle;
    # otherwise it's a neighbouring added/removed subtitle, not a piece of it.
    if len(a) > 1 and any(covered(s, b) < 0.5 for s in a):
        return 0.0
    if len(b) > 1 and any(covered(s, a) < 0.5 for s in b):
        return 0.0
    iou = time_iou(a, b)
    if iou == 0 and abs(a[0].start - b[0].start) > MAX_DRIFT:
        return 0.0
    return 0.6 * iou + 0.4 * text_ratio(joined(a), joined(b))


# ---------------------------------------------------------------- alignment


def align(A: list[Subtitle], B: list[Subtitle]) -> list[Pair]:
    shapes = (
        [(1, 1)]
        + [(1, k) for k in range(2, MAX_GROUP + 1)]
        + [(k, 1) for k in range(2, MAX_GROUP + 1)]
    )
    i = j = 0
    out: list[Pair] = []
    while i < len(A) and j < len(B):
        best = (-1.0, 1, 1)
        for na, nb in shapes:
            if i + na > len(A) or j + nb > len(B):
                continue
            s = score(A[i : i + na], B[j : j + nb])
            if (na, nb) != (1, 1):
                s -= GROUP_PENALTY
            if s > best[0]:
                best = (s, na, nb)
        s, na, nb = best

        if s >= MATCH_THRESHOLD:
            kind = "match" if na == nb == 1 else ("split" if na == 1 else "merge")
            out.append(Pair(kind, A[i : i + na], B[j : j + nb]))
            i += na
            j += nb
        elif A[i].start <= B[j].start:
            out.append(Pair("removed", [A[i]], []))
            i += 1
        else:
            out.append(Pair("added", [], [B[j]]))
            j += 1

    out += [Pair("removed", [a], []) for a in A[i:]]
    out += [Pair("added", [], [b]) for b in B[j:]]
    return out


# ---------------------------------------------------------------- reporting


class Style:
    """Renders highlights as ANSI colors, plain-text markers, or HTML spans.

    In "html" mode every piece of subtitle text must go through either a
    highlight method or text(), so that it gets escaped.
    """

    def __init__(self, mode: str):  # "ansi" | "plain" | "html"
        self.mode = mode

    def text(self, s: str) -> str:
        return html.escape(s) if self.mode == "html" else s

    def isolate(self, rendered: str) -> str:
        """Mark already-rendered subtitle text as having its own direction.

        Subtitle text may be right-to-left (Hebrew, Arabic, ...) while the
        report line around it is left-to-right; <bdi> lets the browser lay
        out each part in its own direction, so punctuation lands correctly.
        """
        return f"<bdi>{rendered}</bdi>" if self.mode == "html" else rendered

    def _wrap(self, name: str, code: str, s: str, plain: str = "{}") -> str:
        if self.mode == "ansi":
            return f"\033[{code}m{s}\033[0m"
        if self.mode == "html":
            return f'<span class="{name}">{html.escape(s)}</span>'
        return plain.format(s)

    def removed(self, s: str) -> str:
        return self._wrap("removed", "9;31", s, "[-{}-]")

    def added(self, s: str) -> str:
        return self._wrap("added", "32", s, "{{+{}+}}")

    def head(self, s: str) -> str:
        return self._wrap("head", "1;36", s)

    def dim(self, s: str) -> str:
        return self._wrap("dim", "2", s)

    def red(self, s: str) -> str:
        return self._wrap("red", "31", s)

    def green(self, s: str) -> str:
        return self._wrap("green", "32", s)

    def yellow(self, s: str) -> str:
        return self._wrap("yellow", "33", s)


def word_diff(old: str, new: str, st: Style) -> str:
    a, b = old.split(), new.split()
    parts = []
    for op, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if op == "equal":
            parts.append(st.text(" ".join(a[i1:i2])))
            continue
        if i2 > i1:
            parts.append(st.removed(" ".join(a[i1:i2])))
        if j2 > j1:
            parts.append(st.added(" ".join(b[j1:j2])))
    return st.isolate(" ".join(parts))


def one_line(text: str) -> str:
    return text.replace("\n", " / ")


def sub_line(prefix: str, sub: Subtitle, st: Style, color) -> str:
    """One subtitle on one line: prefix, index, times, then its text."""
    meta = f"{prefix}#{sub.index:<5} {fmt_ms(sub.start)} --> {fmt_ms(sub.end)}  "
    return color(meta) + st.isolate(color(one_line(sub.text)))


def ids(group: list[Subtitle]) -> str:
    return "+".join(f"#{s.index}" for s in group)


def text_change(a: list[Subtitle], b: list[Subtitle], st: Style) -> str | None:
    """Describe how the text differs, or None if it is identical."""
    raw_a = "\n".join(s.text for s in a)
    raw_b = "\n".join(s.text for s in b)
    norm_a, norm_b = joined(a), joined(b)
    if norm_a != norm_b:
        return word_diff(norm_a, norm_b, st)
    if len(a) != len(b) or raw_a == raw_b:
        return None  # split/merge with same words, or truly identical
    if " ".join(raw_a.split()) == " ".join(raw_b.split()):
        label = "line breaks / spacing only"
    else:
        label = "formatting tags only"
    return (
        st.yellow(label)
        + st.dim("   ")
        + st.isolate(st.dim(repr(one_line(raw_a))))
        + st.dim(" -> ")
        + st.isolate(st.dim(repr(one_line(raw_b))))
    )


def timing_change(a: list[Subtitle], b: list[Subtitle], tolerance: int) -> str | None:
    (s1, e1), (s2, e2) = span(a), span(b)
    ds, de = s2 - s1, e2 - e1
    parts = []
    if abs(ds) > tolerance:
        parts.append(f"start {ds:+d} ms")
    if abs(de) > tolerance:
        parts.append(f"end {de:+d} ms")
    return ", ".join(parts) or None


def render(
    pairs: list[Pair], tolerance: int, show_all: bool, st: Style
) -> tuple[list[str], dict[str, int]]:
    """Turn aligned pairs into report lines, plus a count of each kind."""
    counts = {k: 0 for k in ("identical", "changed", "split", "merge", "removed", "added")}
    out: list[str] = []

    for p in pairs:
        if p.kind == "removed":
            counts["removed"] += 1
            out.append(sub_line("- REMOVED  ", p.a[0], st, st.red))
            continue
        if p.kind == "added":
            counts["added"] += 1
            out.append(sub_line("+ ADDED    ", p.b[0], st, st.green))
            continue

        timing = timing_change(p.a, p.b, tolerance)
        text = text_change(p.a, p.b, st)

        if p.kind == "match":
            if not timing and not text:
                counts["identical"] += 1
                if show_all:
                    out.append(sub_line("  SAME     ", p.a[0], st, st.dim))
                continue
            counts["changed"] += 1
            a, b = p.a[0], p.b[0]
            out.append(
                st.head(f"~ CHANGED  #{a.index} -> #{b.index}")
                + st.text(f"   {fmt_ms(a.start)} --> {fmt_ms(a.end)}")
            )
        else:
            counts[p.kind] += 1
            label = "SPLIT   " if p.kind == "split" else "MERGED  "
            out.append(st.head(f"~ {label} {ids(p.a)} -> {ids(p.b)}"))
            for s in p.a:
                out.append(sub_line("    old ", s, st, st.dim))
            for s in p.b:
                out.append(sub_line("    new ", s, st, st.dim))

        if timing:
            out.append(st.text(f"    timing: {timing}"))
        if text:
            out.append(st.text("    text:   ") + text)

    return out, counts


def compare_files(
    old_path: str,
    new_path: str,
    tolerance: int = 40,
    offset: int = 0,
    show_all: bool = False,
    mode: str = "plain",
) -> tuple[SRT, SRT, list[str], dict[str, int]]:
    """Load, align and render. Used by both the command line and the web page."""
    old, new = SRT.load(old_path), SRT.load(new_path)
    if offset:
        new.shift(-offset)
    lines, counts = render(align(old.subtitles, new.subtitles), tolerance, show_all, Style(mode))
    return old, new, lines, counts


# ---------------------------------------------------------------- main


def main() -> int:
    ap = argparse.ArgumentParser(description="Compare two .srt files and highlight the differences.")
    ap.add_argument("old", help="first (reference) .srt file")
    ap.add_argument("new", help="second .srt file")
    ap.add_argument("--tolerance", type=int, default=40, metavar="MS",
                    help="ignore timing differences up to MS milliseconds (default 40)")
    ap.add_argument("--offset", type=int, default=0, metavar="MS",
                    help="the new file is shifted by MS ms; undo that before comparing")
    ap.add_argument("--all", action="store_true", help="also print identical subtitles")
    ap.add_argument("--no-color", action="store_true", help="use text markers instead of colors")
    args = ap.parse_args()

    # Piped/redirected output on Windows defaults to cp1252, which can't
    # encode Hebrew, Arabic, etc.
    sys.stdout.reconfigure(encoding="utf-8")

    color = not args.no_color and sys.stdout.isatty()
    if color and os.name == "nt":
        os.system("")  # enables ANSI escape codes in the Windows console
    mode = "ansi" if color else "plain"

    old, new, lines, counts = compare_files(
        args.old, args.new, args.tolerance, args.offset, args.all, mode
    )

    st = Style(mode)
    print(st.dim(f"old: {old.path} ({len(old.subtitles)} subtitles)"))
    print(st.dim(f"new: {new.path} ({len(new.subtitles)} subtitles)"))
    if args.offset:
        print(st.dim(f"new file shifted by {-args.offset:+d} ms before comparing"))
    print()
    print("\n".join(lines))
    print()
    print(", ".join(f"{v} {k}" for k, v in counts.items()))
    differences = sum(v for k, v in counts.items() if k != "identical")
    return 1 if differences else 0


if __name__ == "__main__":
    sys.exit(main())
