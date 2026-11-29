# compare_srt

Compare two `.srt` subtitle files and highlight what changed: edited text, timing changes, and subtitles that were added, removed, split in two or merged.

**Use it in your browser:** https://biochaos.github.io/compare_srt/

The web page runs everything locally in your browser. Your subtitle files are never uploaded anywhere.

The page counts visits with [GoatCounter](https://www.goatcounter.com), which uses no cookies and doesn't track people. Besides page views, it counts an event each time two files are compared; only the event name is sent, never anything about the files.

## Command line

Requires [Node.js](https://nodejs.org) 18 or newer, no other dependencies.

```
node compare_srt.js old.srt new.srt
```

Options:

| Option | Meaning |
| --- | --- |
| `--tolerance MS` | ignore timing differences up to MS milliseconds (default 40) |
| `--offset MS` | the new file was re-timed by a fixed MS; undo that before comparing |
| `--all` | also show subtitles that are identical |
| `--no-color` | use `[-removed-]` / `{+added+}` markers instead of colors |
| `--encoding CODEPAGE` | code page for files that aren't UTF-8, instead of guessing it: `cp1255` (Hebrew), `cp1256` (Arabic / Persian), `cp1251` (Cyrillic), `cp1253` (Greek), `cp1252` (Western European), `cp1250` (Central European), `cp1254` (Turkish) |

The exit code is 0 if the files match and 1 if they differ.

## How it works

Subtitles are matched by timing and text, not by position, so one inserted or deleted subtitle doesn't make everything after it look different. Text is compared word by word; changes that only affect line breaks or formatting tags such as `<i>` are reported separately.

Right-to-left subtitles (Hebrew, Arabic, Persian, ...) are displayed right-to-left on the web page; each subtitle's direction follows the majority of its letters.

Files in UTF-8 or UTF-16 are always read correctly. For older files in a one-byte Windows code page, the code page is guessed (Hebrew, Arabic / Persian, Cyrillic, Greek, or Western European); if the text comes out garbled, choose it with `--encoding` or the menu on the web page. Central European and Turkish files are never detected automatically and need to be chosen by hand.

## Files

- `compare_srt.js`: all the comparison logic. The web page uses it, and it's also the command-line tool.
- `index.html`: the web page.

## Limitations

- Text changes are highlighted word by word, using the spaces between words. Chinese, Japanese and Thai don't put spaces between words, so there even a one-character change highlights the whole line as removed and added. Timing changes and added, removed, split or merged subtitles are still found as usual.
- A file re-timed by a fixed amount needs `--offset` (or the shift option on the web page); otherwise every subtitle shows up as changed. Gradual drift, as from a frame-rate conversion, isn't handled.
- Merges and splits of more than three subtitles aren't detected.
- In a terminal, right-to-left text may be shown in the wrong order; that depends on the terminal, not the script.
