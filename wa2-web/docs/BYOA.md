# BYOA setup — run the game with your own assets

You need: (a) a legally-owned Japanese copy of WHITE ALBUM 2 Extended
Edition (installed, or the discs), (b) the MAO-TLs v2.1.0 English release
(`White_Album_2_Complete_English_Release_v2.1.0.zip`), (c) this repo. None
of (a)/(b) is committed or redistributed here.

## 1. Scenario text (required)

```sh
# from the v2.1.0 zip:
unzip -j White_Album_2_Complete_English_Release_v2.1.0.zip \
  "*/Windows/game files/en.pak" -d /tmp/wa2/main
unzip -j White_Album_2_Complete_English_Release_v2.1.0.zip \
  "*/Special Contents/patch/en.pak" -d /tmp/wa2/special
# build web data:
python3 tools/build.py /tmp/wa2/main/en.pak /tmp/wa2/special/en.pak ./build
cp -r build/data/* web/public/data/
```

`build.py` extracts (KCAP), parses (two-pass mega resolution), derives
flow/links, and runs the parity gate. It refuses to continue if any
engine choice is uncovered or any wording drifts.

Pin check (recommended): clone `https://github.com/MAO-TLs/white-album-2`
and run `tools/fetch_mao.py IR_MAIN IR_SPECIAL --clone <dir>` — asserts
script-data is exactly v2.1.0 and audits wording (expect ~0.98).

### A second translation (optional): TodokanaiTL as an in-game choice

The build can carry an extra translation next to the default and offer
it at New game (and in Settings). The TodokanaiTL human patch uses the
same en.pak overlay mechanism (two-stream exe; all 206 `.bnr` streams
byte-identical to MAO's — verified in docs/QA.md, 2026-11-24), so it is
drop-in:

```sh
# TodokanaiTL patch v1.0.3.0: the installer embeds en.pak.
# Its "Special Contents full patch (v1.0)" zip has the SC en.pak.
python3 tools/build.py /tmp/wa2/main/en.pak /tmp/wa2/special/en.pak \
  --game /path/to/game \
  --mao /path/to/mao-white-album-2/public/script-data \
  --alt todokanai=/tmp/wa2/td/en.pak,/tmp/wa2/td-sc/en.pak
cp -r build/data/* web/public/data/
```

What `--alt` does: builds the alt scenario IR on the JP spine with the
alt en.pak's own tokens (no manuscript exists for that patch, so display
text comes from the tokens with `.bnr`-anchored tail fragments rejoined —
2,761 folds corpus-wide), derives a per-translation `flow.json` (base
routing and walkthrough annotations, alt option wording, cfg-verified
goto association), gates it with `check_flow.py`, and publishes
`data/translations/index.json` (metadata from `data/translations.json`).
Scripts whose alt event stream does not align with the default build
(bonus content) keep their own stream but are dropped from the shared
voice map, so a scene plays silent instead of playing the wrong clip;
the filtered copy is only written when something drops (the loader
falls back to the shared map otherwise). Size: `data/translations/`
adds ~14 MB raw for a second translation (~4 MB gzipped).

Layout: `data/translations/<id>/{scripts/, flow.json}` (+ optional
`speakers.json`); everything else stays shared because anchors are
translation-independent (voice map, native-save positions, cfg, bgm).
Requires `--game` (the JP `script.pak` spine). Two known limits for a
no-manuscript alt: bonus-content scripts whose layout differs from the
default build parse to their own (still playable) event streams — the
shared voice map is kept off those scripts rather than playing the wrong
clip — and the printed-flow `annotate` notes stay worded for the default
translation. Delete `data/translations/` from the pack to ship a
single-translation build again (the chooser hides itself).

### Original Japanese

Add `--jp` to a build with `--game` to offer Japanese alongside the English
translations. The main Japanese archive supplies 182 scenarios. The build
copies the other 39 from the English base and prints a warning.

Use `--jp-special /path/to/special_script.pak` for Japanese Special Contents.
This option implies `--jp` and requires the combined script list to match the
base. The builder checks fresh output before replacing an existing translation.
If the check fails, verify that the special archive covers the reported IDs.

## 2. Images / audio / movies (optional, text-first without)

**Disc images (ISO):** the tools never run or install the game — they
read loose `*.pak` files only. Extract them from the disc images once
(ISO9660 is plain data; no Windows/Wine involved):

```sh
7z x disc1.iso -o~/wa2-discs/disc1        # or: sudo mount -o loop,ro disc1.iso /mnt/wa2
# then point the extractor at the dir that now contains the .pak files
```

The extractor reads only `*.pak` files and accepts ANY subset — you do
not need a full installed copy. Copy just the archives you want into a
scratch dir and point the tool at it; missing paks simply leave those
features as placeholders.

| archives (game root, and `IC/` for the intro chapter) | size | unlocks |
|---|---|---|
| `script.pak` | 5M | JP coordinate spine for exact voice anchoring (`--game` builds) |
| `bak.pak` + `fnt.pak` | 0.8G | backdrops, filters, fonts |
| `char.pak` | 0.5G | character sprites |
| `grp.pak` | 0.4G | event CGs, overlays |
| `BGM.PAK` + `SE.PAK` | 1.1G | music + sound effects |
| `VOICE.PAK` | 1.4G | voiced lines |
| `mv*.pak` | 2.5G | movies (also needs ffmpeg) |

The `IC/` intro directory is a separate set of the same archive types
(~1.9G); the reference install measures **8.0 GB** total. `todokanai/subtitles`
is optional (voice-cue timing).

Typical light setups:

```sh
# text-only play (no game files at all): stop after section 1
mkdir -p ~/wa2-min && cp /path/to/game/{script,bak,fnt,char,grp}.pak ~/wa2-min/
cp -r /path/to/game/IC ~/wa2-min/          # optional, intro chapter
python3 tools/extract_assets.py ~/wa2-min build/assets \
  --en-pak /tmp/wa2/main/en.pak --en-pak /tmp/wa2/special/en.pak
cp -r build/assets web/public/assets
```

From your INSTALLED game dir it works the same, just slower to scan:

```sh
python3 tools/extract_assets.py /path/to/game build/assets \
  --en-pak /tmp/wa2/main/en.pak --en-pak /tmp/wa2/special/en.pak
cp -r build/assets web/public/assets
```

Needs: Python Pillow (`pip install pillow`) for TGA→PNG and `ffmpeg`
for movie transcode (ASF/WMV are not browser-playable). Without them the
tool reports exactly what's missing (`missing.json`) and the player keeps
working with placeholders. Movie size can be tuned with
`--movie-crf` (default 21), `--movie-preset` and `--movie-height 720`
(web-size tier; see docs/PACKAGING.md). Leaf `.px` sprites and `.g` audio need
`arc_unpacker` (`--dec=leaf/...`; archived GPLv3 tool) — see
`tools/extract_assets.py` for the command ladder; contributions welcome.

**Movie subtitles.** The v2.1.0 release ships its movie subtitle sources at
`Main Game/Movie Patcher/assets/ass/*.ass`. The extractor converts them to
WebVTT (`subs/<mvNNN>.vtt`, listed under `subtitles` in `manifest.json`) so
movies play with captions; the directory is auto-discovered relative to a
supplied `--en-pak`, or passed explicitly with `--ass-dir DIR`.

What survives the conversion:

- **Italic/bold from two sources.** `[V4+ Styles]` `Bold`/`Italic` flags
  (nonzero = on, so `-1` counts) wrap the whole cue — MAO marks
  `Narrative`/`Spoken` italic and `Profile`/`Credit` bold — and inline
  `\i0`/`\i1`, `\b0`/`\b1`, `\r` / `\rStyleName` override or reset them
  per span. Tags are balanced and closed at the end of the cue, so an
  inline `\i0` inside an italic style renders as `<i>…</i>plain`.
- **Vertical band.** `PlayResX`/`PlayResY` from `[Script Info]` turn
  `\pos(x,y)` into a frame fraction; a cue anchored above 45% of the
  height is emitted with `line:8%` (lyrics/overlays), anything lower stays
  on the bottom. Songs on the `SongTop` style and top `\an` values without
  a `\pos` also map to the top band. This is why mv010's narrative block
  (`\an8\pos(640,410)` = 57% of the frame) and mv240's credits
  (`\an7\pos(90,562)` = 78%) stay at the bottom where they actually render.
- **Horizontal column.** A `\pos` whose text block is noticeably
  off-centre (>= 8% of the width) emits `position:<x>%`, so the
  side-by-side profile columns in mv020/mv081/mv201 keep their own column
  instead of collapsing onto centre. Centred cues carry `align:center`.

`.ass`/`.vtt` files are game content and are gitignored. To regenerate only
the captions after an `optimize_assets.py` pass, without re-transcoding any
movie:

```sh
python3 tools/extract_assets.py build/assets --subs-only \
  --ass-dir "/path/to/.../Main Game/Movie Patcher/assets/ass"
```

`--subs-only` **requires an existing `<OUT>/manifest.json`** — it updates
that file's `subtitles` table in place and refuses to run otherwise. (A
fresh manifest would carry empty image/audio/movie tables and make every
asset look missing.) The refresh also prunes stale entries: a `subtitles`
key whose `.ass` source is gone, and any orphaned `subs/*.vtt` that no
longer has a source, are removed so the player never requests a caption
file that is not produced. If the `--ass-dir` itself is missing, pruning
is skipped — the old mapping still points at good files.

Voice: `VOICE.PAK` filenames are XOR-0xFF `{script}_{token}_{take}.OGG`;
the parser records the raw token index (`tok`) on every say/narrate event
and the player auto-plays the clip (46k lines, ic-namespaced).
BGM/SE: `BGM.PAK`/`SE.PAK` names are the same XOR-0xFF cipher
(`BGM_001_A.OGG`, `SE_0000.WAV`); the extractor decodes them to real names
(older builds misnamed them `voice-*` — rerun `tools/fix_audio_names.py`
once per assets copy to repair). Music timing comes from `.bnr` opcode
(4,158) via `tools/build_bgm.py` → `data/bgm.json` (build artifact, kept
next to the other generated data).

Digital-novel PDFs are not part of any pak and are never bundled: copy the
two PDFs from your copy of the bonus disc to
`web/public/data/novels/` (exact filenames are linked from the Special
screen) if you want those buttons to work.

## 3. Play

```sh
cd web && npm install && npm run dev     # dev, hot reload
npm run build && npm run preview         # production preview
```

Saves: `Save / Load` screen — progress lives in a file YOU own
(download JSON or full backup, re-import anywhere) plus 100 browser
slots, quick save, and autosave (shared across active translations). The
reader also has Q.Save / Q.Load; Save/Load imports original-PC
`save_XX.sav` / `save_Q.sav` files across any English translation in the
pack as well as `Sys.sav` global progress (`readKeys`, endings, CGs,
music, and movies; see docs/PARSING.md).

## 4. External pack URL (`VITE_PACK_URL` / `?pack=`)

When serving the built `data/` + `assets/` tree from an external
CORS-enabled static host, configure `VITE_PACK_URL` at build time (the
main path for decoupled hosting):

```sh
VITE_PACK_URL=https://your-host.example/wa2-pack npm run build
```

You can also override the pack URL per visit via `?pack=https://your-host.example/wa2-pack`.
The pack root must contain `data/` and `assets/manifest.json` side by side,
as produced by `build.py` + `extract_assets.py` (or by `pack_site.py`).
To minimize HTTP requests and object counts on external static hosts, run
`tools/optimize_assets.py` followed by `tools/pack_bundle.py --data <pack>/data --assets <pack>/assets --prune-data --prune-audio`
to merge `data/` into `data/bundle.json` and chunk `voice/` + `sfx/` into `assets/vpk/*.vpk`.
The player has no server component and fetches the pack directly from the
browser. See [LEGAL.md](LEGAL.md).

## 5. Timed captions (optional)

`data/captions.json` adds optional timed captions to voice clips and sound
effects. It is BYOA input like the rest of `data/`: the repository ships no
caption/subtitle text, and nothing breaks when the file is absent. Put it
next to `bgm.json`/`bnr.json` (`web/public/data/captions.json` for a local
build, `data/captions.json` under an external pack root).

```json
{
  "version": 1,
  "voice": {
    "1008_0199": [
      { "begin": 0, "end": 1400, "text": "…" },
      { "begin": 1400, "end": 2650, "text": "…" }
    ]
  },
  "se": {
    "1234": [
      { "begin": 250, "end": 900, "text": "…" }
    ]
  }
}
```

- `version` is `1`.
- `voice` maps a **manifest voice key** to its cues. Keys are the same
  strings used in `assets/manifest.json` under `voice`: `{script}_{line}`
  for the main game (for example `1008_0199`) and `ic/{script}_{line}` for
  the introductory chapter (for example `ic/1002_0000`). To find one, open
  your generated `assets/manifest.json` and read the keys of the `voice`
  object (the value is the clip path), or read `data/voicemap.json` —
  `map[script][event]` holds that key for a voiced line (a string value is
  the exact manifest key). Older packs may use a numeric BNR token instead;
  those lines have no manifest key and cannot bind a caption until the map
  is rebuilt. Variant scripts share their family's clip, so use the key the
  manifest actually contains.
  This schema is inspired by the peer `galhack/WhiteAlbum2_iOS` timed
  subtitle format (Apache-2.0); the JSON shape and controller here are
  independent. See the root README credits.
- `se` maps a numeric sound-effect id (as a JSON string) to its cues.
  Sound-effect ids appear in `data/bnr.json` as `recs[script][].se`
  (opcode `(4,164)`) and as `amb.se` (ambient, `(4,165)`); a cue is timed
  from the start of that clip.
- Every cue is `{begin, end, text}` with millisecond offsets from the start
  of the clip. The interval is half-open: `begin` is inclusive, `end` is
  exclusive. Cues for one key are independent; overlaps are allowed.
- `text` is whatever you supply (your own translation or description).
  Captions are presentation data, never a replacement for the scenario
  text, and are not redistributed by this repository.
