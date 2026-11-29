# compare_srt

Compare two `.srt` subtitle files and highlight what changed: edited text, timing changes, and subtitles that were added, removed, split in two or merged.

**Use it in your browser:** https://biochaos.github.io/compare_srt/

The web page runs everything locally in your browser (Python via [Pyodide](https://pyodide.org)). Your subtitle files are never uploaded anywhere.

## Command line

Requires Python 3.10+, no other dependencies.

```
python compare_srt.py old.srt new.srt
```

Options:

| Option | Meaning |
| --- | --- |
| `--tolerance MS` | ignore timing differences up to MS milliseconds (default 40) |
| `--offset MS` | the new file was re-timed by a fixed MS; undo that before comparing |
| `--all` | also show subtitles that are identical |
| `--no-color` | use `[-removed-]` / `{+added+}` markers instead of colors |

The exit code is 0 if the files match and 1 if they differ.

## How it works

Subtitles are matched by timing and text, not by position, so one inserted or deleted subtitle doesn't make everything after it look different. Text is compared word by word; changes that only affect line breaks or formatting tags such as `<i>` are reported separately.

`index.html` is the web page; it loads `compare_srt.py` and runs it unchanged.
