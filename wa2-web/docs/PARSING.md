# PARSING — Leaf WA2 scenario `.txt` format (as implemented)

Source: 205 + 49 Shift-JIS token streams from KCAP `en.pak` archives
(MAO-TLs v2.1.0). Zero newlines per file; in-text breaks are literal
`\n`, page breaks literal `\k`. Comma-separated with `"` quote awareness.

## Token kinds

| shape | event |
|---|---|
| `""` | noop |
| `"..."` | dialogue (`say`, speaker = latch) |
| bare `Name` + quoted next | speaker latch |
| bare text | narration |
| `mvNN` | movie cue |
| `<img>.tga` + `bak`/`grp` | image cue + layer (also `.ani` + layer) |
| `<name>.AMP` | scene color-grade filter (exact LUT in data/luts.json) |
| `N. text` runs | choice UI (trailing bare ids map to options 1..K; options past the last id fall through) |
| bare `NNNN[_NNN]` | preload HINT (flow-neutral; proof: `2016` at 2015:1, else the documented 2015:212 choice would be unreachable) |
| `CATCH`/`CATCH2`/`CATCH3` | voice/sync marker (flow-neutral; 174/176 mid-file) |
| `<F16"...">`, `[F16...]` | whisper-size line/span (italic, MAO v2.1.0 reader parity) |
| other `<F..>`/`[S..]` | stripped, text kept |
| `<Wn>`/`[Wn]` | per-char timing, stripped |
| `[Rbase^reading]`, `[Rbase\|reading]`, `<Rbase\|reading>` | ruby (all three forms occur; the angle form is what the engine's JP lines carry) |

### Dialogue markup and translation overlays

The Japanese token supplies dialogue brackets around a translated payload.
Keep matching angle closers when stripping those brackets. In TodokanaiTL
`2033` token 150, the payload itself is a complete lowercase `<s0"…">`
speed scope. Both `s` and `S` are controls. The web reader uses the player's
text speed and hides the scope and dialogue quotes. Adjacent style scopes
remain separate only when the first scope closes at depth zero. Timing
tags inside a whisper stay inside that scope. Parse numeric arguments
before removing dialogue quotes so leading digits survive. Both the
parser and reader remove unmatched dialogue closers inside a final style
or before a wait while retaining quoted phrases. The reader restores
missing nested closers in legacy packs for the typewriter, full line and
plain text.

## Speaker latch validation (`valid_name`)

A bare token immediately followed by a quoted line *may* be a speaker
latch. Every candidate must pass `parse_txt.valid_name`, which rejects:

- empty tokens and anything longer than 28 chars (a sentence, not a name);
- **punctuation anywhere in the token** —
  `~ . , : ; ! ? … ～ ' " “ ” ‘ ’ \ < > [ ] 。 、 ！ ？ 「 」 『 』`.
  The Japanese set is required because JP narration rows
  (e.g. `あ、い。う？「え」`) otherwise latch as the speaker and
  steal the next line's attribution; the ASCII set covers MAO's narration
  fragments (`And then~ she declared:`). The **curly quotes** `“”‘’` are
  MAO typography for a quoted beat — a critic's quoted phrase arrives as
  `“仮語”` and it must stay narration, never become a speaker name
  for the three lines that follow;
- tokens with no word character at all (`…`, `………`, `--`): pure pause
  beats render as their own line and never enter the name census.

`???` / `？？？` are the one punctuation-only exception: they are genuine
unattributed-speaker tags (ASCII from MAO en.pak, fullwidth from the JP
spine) and latch as themselves. `build_ir._replay_spine` normalizes the
fullwidth form to ASCII `???` so the player never shows `？？？` beside an
English cast list, and `parse_tokens` never consumes either form as a
`CATCH` voice-context argument (that dropped the latch and shifted every
later event index: 1007 tok 1187, 3012 tok 288).

Speaker names come from the JP spine, not the EN payload. In the hybrid
stream a latch event carries the EN name in `name`; only a hybrid event
that is *itself* a latch may fall back to its `text`. A hybrid **narrate**
event never donates text as a name — that was the "EN narration promoted
to speaker" regression (`Someone had scolded me for no reason.`).

## Curly quotes and `？？？` normalization

MAO's manuscript typography reaches the IR through two paths:

- `_QMAP` (build_ir) maps `“ ”` → `"` and `‘ ’` → `'` for **manuscript**
  text, so displayed lines carry straight quotes;
- EN **token** payloads are not remapped, so a curly-quoted beat still
  arrives as `“仮語”` and is rejected by `valid_name` as punctuation.

`？？？` → `???` happens in three places, all for display only: the latch
name and speaker replay in `build_ir._replay_spine`, and the
`speaker_name_map` default in `build_voice.py`. The engine tag itself is
never rewritten in the JP txt — only in the emitted IR/speakers.json.

## Mega-tokens (the hard part)

987 tokens across 153 files merge whole conversations (`"A~,B,"C",D,…`)
because quote parity breaks around structural tokens. `resplit_mega`
recovers display units: structural cut (`mv/tga/AMP/CATCH/ids/options/
layers`), then `,Name,` speaker cuts (~240-name validated latch census;
see `valid_name`), `\k` page
cuts; fragments classified by edge quotes (dialogue iff opens/unbalanced).
Adjacent 1-option choices merge (options interleaved with speaker tags).

This recovered 5 walkthrough-documented choices invisible to naive
parsing (2004 accept/decline, 2013 today/tomorrow, 2014 talk/leave,
2503 concert/stay, 3003 propose/together).

## MAO en.pak layout (two-stream overlay — proven)

**The patched WA2.exe runs two script streams: JP `script.pak` is the
spine, MAO `en.pak` is overlaid per line.** Exe evidence: 4× `script`
string pushes at 0x4177f5/0x417819/0x417945/0x417977 (JP exe: one at
0x41cfe1); `en.pak` string at RVA 0x4a4294. Consequences (all
corpus-verified):

- **EN token *i* == JP token *i* (naive comma split, 1:1).** The exe
  displays EN payload over JP structure — EN tokens only ever replace
  the *text* of the JP token at the same ordinal. Parsing the EN txt
  standalone (old pipeline) produced truncated lines + orphan
  fragments = scrambled dialogue/speakers/staging.
- **Long EN tokens are truncated to the engine token budget; overflow
  fragments are appended at file end in source-line order** (1002:
  35 extras; 143/174 scripts differ by >5 tokens). The exe joins them
  via the `.bnr` sync labels: e.g. `(3,204),(4,131),(3,858),(4,131)`
  = "the line at JP token 204 continues at tail token 858".
- **Line-sync labels in `.bnr`/`.bgm` streams carry `(3,X)` where X is
  the JP naive comma-token index.** Label ops: `(4,131)` [21577×],
  `(4,144)` [15288×], `(131,131)` double form [941×] (source+fragment
  pairs). A record executes at the next label at-or-after it →
  **exact anchors** (tools/bnr_anchor.py), replacing the old
  fractional `idx/n_stmts × m_events` guess everywhere
  (decode_bnr.py, build_bgm.py, build_voice.py).
- **MAO replaced in-text commas with `~`** (the comma is the token
  delimiter); JP options use fullwidth digits (`１．`), MAO EN uses
  ASCII — the OPTION regex accepts both (parse_txt.py).
- **tools/build_ir.py** (JP-spine IR builder): JP tokens →
  shape-preserving EN substitution → spine-classified events → MAO
  manuscript text for say/narrate (ruby-aware JP containment) and
  choice options (manuscript `N．text` rows). Emit rule: all JP pak
  scripts + standalone EN-only omake ids (5200/5400/7000-class, pinned
  by terminals.json) but NOT MAO's `NNNN_N` EN-only splits (2031_2
  etc. — unreachable toolchain splits of inline JP content). Before
  hybrid substitution, `merge_split_tokens` folds translated tokens
  (with their own `.bnr` tail fragments rejoined) from `_N` split
  overlays into untranslated JP slots of the base script — both the 24
  EN-only `_2`/`_3`/`_4` splits (same spine indices) and the JP-present
  tail split `1012_030_2` (tokens `[1:]` match `1012_030[493:]` 1:1) —
  so manuscript-less builds (e.g. TodokanaiTL) stay 100% translated.
  Event stream is 1:1 with the JP spine (zero drift corpus-wide),
  so `.bnr` `(3,X)` anchors resolve exactly.

## Voice addressing

Voice clips are addressed by the `.bnr` voice index NNN from `(4,138)`
records `[A,256,0,0,NNN]` (A = speaker slot) — NOT by the script
comma-token. The namespace is per scene-family: base 1008 plays NNN
0-198, variant 1008_020 continues 199-214 (main VOICE.PAK), 1008_030
continues 215-376 — proven by 020's 16 records exactly filling ic's 16
key gaps. **Exact anchor chain (proven, replaces the fractional guess):**
every `(4,138)` record is followed (within 3 statements) by a `(4,131)`
statement carrying `(3,X)` where **X is the JP comma-token of the voiced
line** — verified 41464/41464 exact against JP `script.pak` (100.00%).
MAO's en.pak builds **rebuild** the `.bnr` payloads (0/174 files identical
to JP script.pak) but preserve the `(4,138)`+`(3,X)` anchors in JP
coordinates (1002 anchors run to X=852 while the EN txt has 560 tokens —
the patched engine keeps the JP txt as its coordinate spine).
tools/build_voice.py resolves each anchor exactly: NNN → (3,X) → JP
display line (tok X) → MAO manuscript line (ruby-aware JP containment +
ordinal gap fill) → EN IR event (fetch_mao normalization containment) →
voice-archive line key (`{base}_{NNN:04d}`, family-base chain for
variants) read from the VOICE.PAK/IC LAC names. 35871/48504 records chain
exact; the rest are special-disc variant scripts whose JP txt is absent
from script.pak — they keep the fractional statement-position assignment
(with resolved keys so the right file plays). Output data/voicemap.json
v2 `{script: {ev: key}}` plus data/speakers.json (JP speaker labels →
MAO `speakerEn` by script-scoped name votes — never text position; a
wrong displayed name is worse than a JP one). Events without NNN are
unvoiced.

### Control-flow offsets (corpus-validated)

The `op==0` sub-codes decode as `2`=IF(else_off, end_off),
`3`=ELSEIF(next_off), `4`=ELSE, `5`=FOR, `6`=WHILE(end_off),
`7`=SWITCH, `12`=GOTO(target_off), and each offset is a **byte offset from
the start of the entry's code**, pointing at an instruction start.

This is validated structurally rather than by reading the interpreter: if
any operand width in `decode_entry_insns` were wrong, the instruction grid
would drift and jump targets would land mid-instruction. Over all 206
`en_main.pak` `.bnr` files there are **2,147** IF/ELSEIF/WHILE/GOTO
targets and **2,146 land exactly on an instruction boundary**.

The single exception is retail-data damage, not a decode error:
`2313.bnr` @`2212` has `GOTO 215304`, which is the *argument word* of the
2-word `(4,143)` instruction at `215300` (raw words `0x4` then `0x8f`).
Decoding around it is clean — neighbouring statements parse and terminate
normally — and the compiled CFG for `2313` still bounds every `play` span
to the script's 2,609 events, so it has no effect on output. It is pinned
in `tests/test_build_cfg.py::test_corpus_jump_targets_land_on_instruction_boundaries`
so a decoder regression cannot turn one anomaly into many.

Comma-tok coincides with NNN only while a translation stays token-aligned
(1008) and plays wrong-scene clips otherwise: 1002 comma-toks run to 558
while NNN runs 0-353, and 1008 base toks 199-213 collide with 1008_020's
NNN 199-214 (same 16 files — positional truth decides).

### Engine voice playback (decompiled, high confidence)

`WA2.exe` `FUN_0040eda0` (`0x40eda0`-`0x40f3fe`) is the voice cue player.
Pseudocode obtained with Ghidra 12.1.4 headless (`rea decompile-all`,
target sha256 `c395d93f…3990b`). The filename is built with
`wsprintfA`, so the arguments are unambiguous:

```c
wsprintfA(buf, "%04d_%04d_%02d.ogg", script, line, take);
```

- `take` is argument 2, `script` argument 3, **`line` argument 4** — so the
  engine indexes voice by *script id + line number*, never by comma-token.
- `line` is offset before formatting: `03 2d ec 91 a3 00` at **`0x40edc9`**
  (`add ebp,[0xa391ec]`). `DAT_00a391ec` is a persistent **line base**:
  written to save slot `[0x445]` by **`0x423a1c`** (`89 93 14 11 00 00` =
  `mov [ebx+0x1114], edx`; `0x1114/4 = 0x445`) and restored at
  **`0x423e31`** (`89 1d ec 91 a3 00` = `mov [0xa391ec], ebx`); read back
  at `0x423fff`. Our importer does not read `0x445` yet; it is 0 in every
  observed save, so no current divergence. 
- Lookup order is CC first, then IC: `FUN_00461400(...,2,...)` (CC table)
  is tried, and only if it fails does the `DAT_00a730b4`/`DAT_00a730b8`
  branch try `FUN_00461400(...,5,...)` (IC table). Confirmed by the log
  strings `PLAY_CC` (`0x4a25a9`), `ERR_NO_FILE_CC` (`0x4a2625`) then
  `PLAY_IC` (`0x4a25c5`), `ERR_NO_FILE_IC` (`0x4a25e1`). (`0x4a2558` /
  `0x4a2578` are instead the `FIND_FILE_CC` / `FIND_FILE_IC` messages,
  used by the pre-check branch at `0x40f3xx` — an earlier revision cited
  those two as the PLAY strings, which was wrong.)
- `_a` variant: when `DAT_00a391fc != 0` the engine formats
  `"%04d_%04d_%02d_a"` first and falls back to the plain form (the
  `0x4a2644` format push is at `0x40ef71`). Nothing in the image stores to
  `0x00a391fc` — a
  scan for `A2`/`A3`/`88 05`/`89 05`/`C6 05`/`C7 05` stores at that
  address finds none, and both references (`0xe31d`, `0xe6c7`) are
  `cmp [0xa391fc],0` reads — so the flag stays at its `.data` default and
  the branch is dead. Consistent with retail `VOICE.PAK`/`IC/VOICE.PAK`
  shipping **zero** `_a` clips (0 of 46,007 entry names checked).
- `voice\buf\%s` is the streaming copy target (`CopyFileA` import call at
  `0x40ee50`, the `0x4a1068` IAT slot), not a second asset namespace.

Fast-forward voice policy is cross-checked against the peer source
`upstream/whitealbum2-Android/engine/scene_voices.cpp` (`play`, lines 48–50):
it records the cue, then skips ordinary (`loop == 0`) voice creation while
skip is active; looped/forced voice remains allowed. The web reader follows
that ordinary-voice policy while preserving voice during idle playback and at
an unread line where read-only skip halts. This pass did not prove the same
skip branch directly in the PC executable, so the cross-check is peer-source
evidence rather than a new high-confidence executable decode.

Cross-checked against the LAC archives: the five hardcoded cues in
`0x41f990` — `(0,1,0x9c7,99)`, `(0,2,0x7d2,0xf2)`, `(0,3,0x7eb,0xdf)`,
`(0,4,0x7d1,0x56)`, `(0,5,0x7d1,0xc6)` — format to
`2503_0099_01.OGG`, `2002_0242_02.OGG`, `2027_0223_03.OGG`,
`2001_0086_04.OGG`, `2001_0198_05.OGG`, and **all five exist** in
`VOICE.PAK`, which proves the CC-vs-IC order and the argument positions.

### Volume stages (decompiled, high confidence)

`FUN_00432a50` reads four independent gains from the game config with
`FUN_0044d4e0`:

| config key | global | exe `.data` default |
|---|---|---|
| `all_vol` | `0x4be02c` | 195 / 255 |
| `bgm_vol` | `0x4be030` | 134 / 255 |
| `se_vol` | `0x4be034` | 195 / 255 |
| `voice_vol` | `0x4be038` | 195 / 255 |

SE paths (`0x40f400`/`0x4065d0`) multiply `all_vol * se_vol`; voice
(`0x40eda0` / `SceneVoices::apply`) multiplies `all_vol * voice_vol * line_vol / 255`;
BGM & movies multiply `all_vol * bgm_vol`. The web port models all four stages:
`allVol` (`wa2web.allVol`, default `195/255`), `bgmVol`, `seVol`, and `voiceVol`
via `effectiveChannelGain(allVol, channelVol)` plus `(4,138)` arg1 line
attenuation (`voicemap.vols`, 140 attenuated lines across 45 scripts). Setting
changes apply live mid-scene across `#bgm`, `#voice`, `ch 1..3` external voices,
ambient channels, and the active `<video>` movie player.

### MAO `_N` split timelines (whole record stream)

MAO's `2504_2.bnr`-style splits are **not** continuation files the player
opens: their `.txt` is absent from `script.pak`, so `build_ir` folds their
tokens into the base and `scripts/index.json` never lists them. Everything
the split carries therefore has to be decoded **into** the base, or it is
lost for the whole segment the split covers.

Their `(3,X)` labels are JP token coordinates, so `tools/decode_bnr.py`
anchors the split's statement stream through the base JP spine's
`next_event_map` (`split_records`, which shares `decode_statements` with
`decode_script`). That carries images/CGs, BGM `(4,158/159/161)`, SE and
ambience `(4,164/165/166/167/168)`, waits `(4,194)`, sprites, BMP overlays,
mode toggles and VFX. 2504's `v204900`/`v205000`/`v205001` CGs land
at ev 730/886/973; the player's CFG executed-range filter keeps CGs from
unchosen branches off-stage.

The split decoder starts with the latest known `(4,170)` before its first
anchored event in the unsplit JP bytecode. The EN base supplies that state
when the JP archive supplies only the text spine. Within a fragment, a local
`(4,170)` updates the mode for the next backdrop. The corpus check for #17
found 49 named split backdrops across 23 fragments, all matching the native
JP stem at the same event. Each already follows a local time-mode command.

`build_bgm.py` projects the same high-confidence split music records into
the base script's `bgm.json` cues in statement order. The reader uses that
lookup after transition settlement and when loading or seeking. For `2504`,
both timelines place `BGM_046` at ev 730, after the base's stop at ev 727.
The reader corpus test checks forward playback, Skip, and a fresh load at
ev 731, plus the image-load and error paths before the fade and wait. Other
reader corpus cases check the mid-fade click at `3906:773`, ambient volume
and stop fades at `2031:1793` and `3904:322–326`, and packed WaitSE completion
or cancellation at `1006:1389`.

Two invariants, both pinned by tests:

- **The split's body is disjoint from the base's.** Across all 23 merged
  splits the base `.bnr` emits **zero** records inside the fragment's own
  event window, and the split's voice NNN values are the exact complement of
  the base's. `dedupe_recs` cannot protect this: it only collapses
  *adjacent* identical rows and never collapses waits, so overlap would
  double-emit. `test_split_windows_are_disjoint_from_base_corpus` measures
  the window overlap for every merged split. Decoding images only (the
  previous behaviour) left every split-owned segment with no BGM cue at
  all — 2504 stops BGM at ev 727 and the split's `BGM_046` at ev 730 was
  dropped, so the scene played silent for ~330 lines.
- **A duplicate split is skipped.** `3901_2`'s `.txt` is byte-identical to
  `3901.txt` (same 490 tokens) — a copy, not a continuation. Real splits are
  re-cuts of comparable size (92–100% of the base's token count), never
  byte-equal, so equality is the discriminator. Merging it doubled every wait
  on the same events; `_same_txt` rejects it, pinned on both the helper and
  the `main()` call site.

For a split's tail, the decoder finds the unique final split sync token in the
unsplit JP stream and compares consecutive statement bodies up to the next
native sync. The matching prefix executes at that next event, before the
base continuation in both `bnr.json` and `bgm.json`. This places all 22
displaced waits and both BGM stops after the split's final line. For example,
`3907_3` stops BGM and waits 330 frames at `3907:1592`, after displaying
`3907:1591`. `2312_2` waits 30 frames, stops BGM, clears the backdrop and waits
210 frames at `2312:1037`. The same evidence places the 21 mode exits and
other adjacent presentation cues in order. A tail without a matching native
continuation remains `conf: "hypothesis"`. The terminal fragments `1006_2`
and `3904_2` have no later display sync for these commands.

The EN base contains a prelude to `SCall(split, 0)` at these boundaries.
At 22 split boundaries (the 20 resumed `(4,132)/(4,143)` preludes plus
terminal `3904_2` and script-opening `3015_2`), that prelude matches the exact native
statement sequence at the split's entry event (`entry_ev`), immediately
followed by the split's first statement. Because the next sync token in
the EN base lies after the call, forward anchoring had pinned those
statements to the wrong event (`resume_ev`, `3904:320`, or `3015:738`)
instead of `entry_ev`, and omitting them outright dropped real native
entry cues (notably `2031_2`'s `effct ""` and `chroma 255` sepia exit at
`ev 917`, `2401_2`'s `amb 8404` at `ev 249`, `2402_3`'s
`ambStop`/`bakClear` at `ev 2430`, `3902_2`'s `vs` at `ev 342`, `3906_2`'s
`bgm 8` at `ev 613`, `3904_2`'s `bgmStop`/`bakClear`/`amb 8246` at
`ev 321`, and `3015_2`'s `bgmStop`/`tod`/`bakClear`/`amb 1908` at `ev 2`).
Both timeline builders omit the mis-anchored prelude from the base stream
(`_base_split_call_stmts` for the 20 resumed splits;
`_base_entry_prelude_stmts` for `3904_2` and `3015_2`), and
`_decode_split_prelude` re-anchors it verbatim onto `entry_ev` ahead of
the split's opening records whenever the native match is unique (failing
closed otherwise). Post-call statements remain in order, including
legitimately repeated waits.

At `3015:737`, native `Wait(360)` precedes `SCall(3014_3, 0)` and the
next parent display sync occurs after that call returns. The decoder
marks the wait at the bare jump with `beforeCall`. During forward play,
the reader queues it before the called scene's entry cues when the
previous cursor and the actual destination match that jump.

Voice clips for split segments are resolved by `tools/build_voice.py`
(`split_voice_anchors`), which applies the same anchoring to the split's
`(4,138)` records and fills only events the base `.bnr` never addresses.


Archive layout (both `VOICE.PAK` and `IC/VOICE.PAK`): `LAC\0`, u32 count,
then `count × 40`-byte records — 32-byte XOR-0xFF name (NUL padded), u32
size, u32 payload offset — payloads at `8 + count*40`. Verified exactly:
main `38736 × 40 + 8 = 1549448` = first `OggS`, and the sum of entry sizes
equals the byte length after that offset (`1447111922`).

Counts below are what `extract_assets.py` (`voice_line_key`, rule
`[A-Za-z0-9]+(?:_[0-9]+)+_[0-9]+`) actually keeps, not a strict
`%04d_%04d_%02d` match — the two differ:

| | entries | kept line keys | dropped |
|---|---|---|---|
| `VOICE.PAK` | 38,736 | **38,728** | 2 |
| `IC/VOICE.PAK` | 7,271 | **7,267** | 0 |

Dropped in main: `1010_0230B_04.OGG` and
`3012_9010_01\x81H.OGG` (the latter has non-ASCII bytes). The union of both
archives is **45,993** distinct keys (2 keys appear in both). Note that
names such as `3204_0075126_02.OGG` and `1012_03625_10.OGG` violate the
strict `%04d_%04d_%02d` shape but are **kept** by the extractor, because it
accepts any run of numeric groups before the take; only the two above are
discarded. Keys with two takes (first wins): 6 in main (`2406_8000/9000/
9001/9002`, `2411_0070/0330`) and 4 in IC (`1005_0838`, `1007_0364`,
`1010_0779`, `1011_0629`).

## `.bnr` presentation bytecode (LSCR, decoded statically)

Each `NNN.bnr` (LZSS in en.pak) is a u32-LE statement stream split on the
`(6,30)` boundary. Push tags: `(5,3,X)` int, `(5,4,F)` float; ops are
`(2|3|4|6, arg)` pairs. `(3,X)` counters are JP token indices: in the JP
build they index the JP txt stream; MAO's en.pak keeps them in JP
coordinates even though its own txt is restructured (the patched engine
resolves them against the still-installed JP script.pak). Decoders:
tools/proto_bgm.py (report:
tools/proto_bgm_report.md), tools/build_bgm.py (timeline),
tools/decode_bnr.py (fades/cams).

### `(6,N)` sub-op table and its evidence

`tools/build_cfg.py` maps the `(6,N)` sub-code to expression operators via
`ASSIGN_OPS`/`BIN_OPS`. Corpus census over all 206 EN `en_main.pak` `.bnr`
files (statement stream decoded with the project's own
`decode_entry_insns`):

| sub | 0 | 1 | 2 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 21 | 22 | 23 | 25 | 27 | 30 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| count | 1385 | 59 | 1 | 129 | 6 | 157 | 12 | 314 | 0 | 310 | 0 | 14632 | 251 | 556 | 500 | 41 | 119 | 11888 | 12 | 2804 | 300153 |

`30` (300,153×) is the statement terminator, `27` (2,804×) the array-index
op, `23` (11,888×) unary minus, `16` add. **13 and 15 never occur**, which
is why `&&`/`||` at 13/14 cannot both be right. `OP0(13)` is the IF-condition
**terminator**: `build_cfg.py` reads condition ops *up to* `("OP0",13)` and
then consumes the following `(6,30)`.

Sub 14 = `||` is **shape inference, not verification**. The window cited
earlier — `1010_020.bnr` entry 9999 offsets `196 (4,205)`, `204 (6,14)`,
`212 (4,206)`, `220 (6,14)`, `228 (0,13)` — is byte-identical boilerplate
in **153 of 206** scripts' entry 9999, so it does not discriminate between
operators. `OP0(13)` there *terminates* the condition
(`build_cfg.py` reads cond ops up to `("OP0",13)`, then consumes the
following `(6,30)`).

The operators are in fact disambiguated by the exe, in `FUN_00451a60`
(entered from `FUN_00453d30` at `0x4542c6`), which is a dense switch on
sub-ops `0x8`–`0x1a`: `8` `==`, `9` `<`, `0xa` `>`, `0xb` `<=`, `0xc` `>=`,
`0xd` `&&`, `0xe` `||`, `0xf` `!=`, `0x10` `+`, `0x11` `−`, `0x12` `*`,
`0x13` `/`, `0x14` `%`, `0x15` `&`, `0x16` `|`, and `0x17`–`0x1a` unary
`−`, `!`, `++`, `--`. In decimal that is exactly `build_cfg.py`'s
`BIN_OPS` (8–22) and the 23/24/25/26 unary codes — the table in
`tools/build_cfg.py` matches the engine 1:1 and needs no change. The
census itself is also confirmed: all 21 cells reproduce, and subs
3–7, 13, 15, 20, 24, 26 and 28–40 are unused by this corpus.

| shape | meaning | confidence |
|---|---|---|
| `(5,3,track),(5,3,fade),(5,3,1),(5,3,vol),(4,158)` | BGM play `BGM_%03d` (vol 0..255, default 255). `fade` stays in native frames; build data keeps it and adds `fadeMs` only for positive values. Playback fades the incoming track up and the outgoing track down. | high (exe `0x455660` → `0x40fb80` + 2-slot music updater + census) |
| same pushes + `(6,23)` prefix | BGM play (channel variant) | high |
| `(5,3,fade),(4,159)` | BGM stop (`MS`, primary StopBGM: 1,257 uses across 204 main scripts). Positive `fade` is converted to optional `fadeMs`; zero and negative values keep their prior immediate/legacy handling. | high (exe `0x455690` → `0x406d00` → `0x406b40` + `SceneMusic::stop`) |
| `(fade,1,255),(4,5),(3,X),(4,158)` | BGM stop via `track > 199` fallback (`0x40fb85` → `0x40fbbe` → `0x406d00`) | high |
| `(5,3,vol),(5,3,fade),(4,161)` | BGM volume (`MV`, 39 uses across 12 main scripts; ramps active BGM to `clamp(vol,0,255)`). Positive `fade` is emitted as `fadeMs`, e.g. `1002` `ev=51`/`ev=124` ducks BGM to `40/255` under Haruki's guitar. | high (exe `0x4556c0` → `0x406d90` → `0x406bd0` + `SceneMusic::volume`) |
| track `0` | treated as a stop for existing packs, preserving its positive fade duration | hypothesis (track-zero semantics unverified) |
| `(5,3,mode),(5,3,1000),(6,16)` | arithmetic expression; no standalone backdrop fade emitted | high (`6,16` also occurs in sprite arithmetic; the old shape was not a reliable image cue) |
| `(6,27)…(5,4,float)…(6,18)` | camera/zoom | medium (reference only) |
| `(4,132)` + `[ignored]` | EndMessage; cancels an active finite-duration shake and returns immediately; continuous shakes remain active | high (Android `scene_dialogue.cpp` / `scene_shake.hpp`; 445×/2001) |
| `(5,3,0),(5,3,SCRIPT),(4,137)` | VI voice-chapter selector (two arguments) | high |
| `(5,3,SE),(5,3,255),(4,164)` | sound effect `SE_%04d` (2 pushes only; vol hardcoded 255) | high (thunk→allocator chain + 12/12 census) |
| `(4,165)` + `[ch, se, fade_frames, loop, vol, mode]` | channel SE play: ch 0-15 (16 records at `0x5e7360`, stride `0x34`; valid 6-push shapes use 0-6), **fade in is measured in 60 Hz frames** (`-1`/`-2` select 15/30 frames), **loop flag** (raw main corpus 1: 955×, 0: 3528×), volume 0-255 (255/128/80/180/60 seen), mode 0/1/2. **Mode 0 plays; mode 1 prepares silently and replaces the previous channel; mode 2 starts a prepared handle.** Positive mode-0 durations and mode-2 start durations become optional `fadeMs`; mode 1's duration is ignored because preparation is silent. The player emits `ambPrepare` and `ambStart`, reconstructs the prepared handle in statement order, and starts that handle with mode 2's volume and duration. Starts without a matching preparation or with a changed loop flag are ignored. The JP script.pak corpus has 37 mode-1 and 37 mode-2 records; all 37 starts have a preceding same-script preparation with matching sound and loop flag (e.g. 1002.bnr statement 422, offset 21344). **Valid shape is op-first with six pushes**; intro statements like `(4,5),(3,1),(4,165)` carry only five and are not this handler. Thunk `0x40f400` closes the old handle on a new play. **loop=0 is a one-shot**: the 16-channel updater (`0x40f8f0` → `0x40fa54`) frees the record when the non-looping handle ends, so it must never persist as channel state; loop=1 keeps playing until replaced or `(4,166)`. 645/646 distinct ids are `SE_%04d` in SE.PAK (99%; only id 180 absent, sfx max 9801) | high (dispatch entry 37 → 0x40f400 + channel updater 0x40f8f0 + shape census) |
| `(4,166)` + `[ch, V]` | channel **end**, not a volume set: `0x40f590` → `0x4067a0(ch, target_volume=0, duration=V)`. Positive `V` fades the channel to silence and is emitted as optional `ambStopFadeMs`; nonpositive `V` stops immediately. The legacy numeric `ambStop` channel field remains unchanged. | high (0x40f590 → 0x4067a0 + 2-push census) |
| `(4,167)` + `[ch, vol, fade_frames]` | channel SE volume (`SEV`, 162 uses across 50 main scripts; handler `0x455790` ramps channel `ch` volume to `clamp(vol,0,255)`). Positive durations are emitted as `ambVol.fadeMs`, e.g. `1002` `ev=181` fades in Kazusa's piano `SE_9700` on ch 2 from `0` to `150`. `-1` and `-2` select 15 and 30 frames. A volume command received while a packed one-shot is loading keeps its target and duration and starts the ramp once the asset can play. | high (exe `0x455790` + `SceneEffects::volume` + corpus) |
| `(4,2)` + `[entry]` | same-script `call` to a helper entry point (peer `Wa2Func` id `0x02`, `call`); `entry` is an LSCR point index, **not** a byte offset. Compiled story scripts emit 68 calls, all to `9999` (timer/BMP helper); corpus-wide 113 of 129 `(4,2)` calls target 9999, the rest are `99`/`199` in `catch*.bnr` (engine-internal) and `9994`/`9995` inside ≥9000 helper entries. `build_cfg.py` skips helper entries ≥9000, emits `{t:"call",entry}` and the CFG VM deliberately has no handler for it (no-op) | high (peer cross-validation + OP0-aware corpus census; cfg-vm no-op) |
| `(4,138)` + `[sp,vol,loop,ch,line]` | primary dialogue/SFX-style voice trigger (`VV`, `0x454db0` → `0x40eda0`: `ch=v3, sp=v0, chp=-1, line=v4, vol=v1, loop=v2`). `build_voice.py` anchors `(4,138)` onto `(4,131)/(4,144)` primary or `(4,130)` fallback within 14 statements (stopping at the next `138`), emitting exact voice keys (`38,085` exact + `2,882` fractional of `44,523`), speaker slots across all `189/189` voiced scripts, and `voicemap.vols` (`140` lines with `vol < 256`) | high (`WA2.exe 0x454db0` + `SceneVoices::dispatch(138)` + corpus) |
| `(4,139)` + `[sp,chp,loop,vol,line,ch]` | external / overlapping voice (`VX`, `0x454de0` → `0x40eda0`: **`ch=v5, sp=v0, chp=v2, line=v1, vol=v3, loop=v4`** — note `WA2_jp.exe 0x454de0` order verified against `VOICE.PAK`/`IC/VOICE.PAK` 375/375 main hits; emits `384` `vx` records across 4-channel voice pool `ch 0..3`). Under Skip (`scene_voices.cpp:50`), `loop==0` stays muted while `loop!=0` stays audible | high (`WA2_jp.exe 0x454de0` + `VOICE.PAK` census) |
| `(4,140)` / `(4,141)` / `(4,235)` | `VW` (`[ch, interruptible]`, `41` corpus hits, wait barrier on voice `ch 0..3`), `VS` (`[fade, ch]`, `156` corpus hits, fade-out & stopping lock against `VXV`), and `VXV` (`[vol, fade, ch]`, `7` corpus hits, gain ramp) | high (`WA2.exe 0x454e10`/`0x454e40`/`0x456630` + `scene_voices.cpp`) |
| `(4,150)` / `(4,231)` / `(4,151)` | screen shake (`SetShake` `[type,strength,frames,dir,speed]`, `SetShake2` `[...,scope]` where `scope` is `0`/`0x100` dialogue/`0x200` both, and `StopShake` `[]`). Supports all 7 proven types `{0,1,2,9,12,13,15}` (`93` corpus hits: `0×7, 1×58, 9×28`), compass `direction`, `speed`, `-1=15f`/`-2=30f` sentinels, `frames==0` continuous shakes, native `(4,150)` finite-shake blocking before follow-up cues, and `(4,231)` `wait` flag (`v5 != 0`). Emitted as `shake` / `shakeStop` and stepped at 60 Hz (`weather.ts`) | high (`WA2.exe 0x4552f0`/`0x456530` + `scene_shake.cpp` + corpus) |
| `(4,172)` + `[file,selector]` | per-layer `.AMP` palette (`SetEffctMode`, `0x455840` → `0x4018c0`, `465` corpus hits): `selector 0=both, 1=background, 2=character`; `""` clears. Composes `chroma -> LUT -> SceneColour`, while TOD `1/2/3` auto-palettes (`b%04d%d%d` or `evening`/`night`/`indoor`) tint characters only | high (`WA2.exe 0x455840` + `scene_controls.cpp` + corpus) |
| `(4,173)` / `(4,229)` + `[mode,sx,sy,count,flag2,index(,turb)]` | weather start (`0xad` SetWeather → `0x455860` / `0xe5` SetWeather2 → `0x4564b0`, both calling `0x40fe50(mode,sx,sy,turb,count,flag2,index)`). Carries `flag2` priority (`0/1/2` z-order relative to overlays/dialogue), `code & 0xe00` snow flags (`1539 = 0x603`), and `雨640x360.ani` (`mode == 0`) via `manifest.animations`. Ordinary non-CG background completion (`scope == 0`) stops immediately (`WA2.exe 0x40b8fe`–`0x40b914`) | high (exe `0x455860`/`0x4564b0`/`0x40b8fe` + `scene_weather.cpp` + corpus) |
| `(4,174)` / `(4,230)` + `[sx,sy,count,flag2,index(,turb)]` | weather change (`0xae` ChangeWeather / `0xe6` ChangeWeather2 → `0x4564e0`): `-1000` (`0xFFFFFC18`) keeps previous value; updates changed fields including `flag2` layer priority and `index` scope | high (exe `0x455890`/`0x4564e0` + `scene_weather.cpp` + corpus) |
| `(4,175)` (no pushes) | weather stop (`ResetWeather`): sets `stopping_=true`, retiring remaining active particles naturally off-screen on forward play (immediate clear on seek/load/movie/settled `bak` transitions) | high (`scene_weather.cpp:112-121` + corpus) |
| `(4,203)` + `[year,month,day,dow,display]` | Calendar date; `dow == -1` computes Sunday-zero weekday. `display=0` cancels a visible stamp; nonzero displays it. The renderer gates display to recovered years 201, 2010–2013 and weekdays 0–6; weekday 7 is accepted only for non-displaying calls. `OP0 ELSE` headers are consumed before the five pushes. | high (Android `scene_calendar.cpp`; 232 main statement shapes) |
| `(4,176)` / `(4,177)` | BMP overlay load (`LoadBmp`, `22` corpus hits) & animated BMP (`LoadBmpAnime`, `9` corpus hits, `INAS` `.ani` spritesheets extracted to `manifest.animations`, stepped at 60 Hz via canvas player). Positional `args[6]` `folder` and `args[7]` `independent` split foreground BMPs into `.reader > .stage-bmp-space-fg` (`z: 68`) outside `.stage` isolation | high (`scene_bitmaps.cpp:38-47` + `sprite_animation.cpp` + corpus) |
| `(4,185)` + `[id,mode,alpha,frames]` | BMP opacity/fade start: `mode` 1/3/4/6 (3 additive, 4 screen, 6 multiply), `alpha` 0-255, `frames` at the 60 Hz engine clock; emitted as `bmpAlpha` and sequenced with `(4,194)` waits | high (`scene_bitmaps.cpp` blend mapping + corpus shapes) |
| `(4,192)` + `[id,x,y,angle]` | SetBmpRoll sets pivot and angle; peer converts the signed 32-bit product `angle * 360` divided by 4096 to degrees. No corpus uses; not emitted or rendered. | high (`scene_bitmaps.cpp` case 192) |
| `(4,180)` / `(4,188)` / `(4,190)` / `(4,191)` | BMP release `[id]`, move `[id,x,y]`, rect `[id,x,y,w,h]`, zoom `[id,pivotX,pivotY,scale]`; emitted as `bmpRelease`/`bmpMove`/`bmpScale` (`z` `0..255`, `scale` `0..100` matching `scene_bitmaps.cpp:72`). Zoom changes pivot, not position. **`(4,190)` `SetBmpZoom` stays gated**: all 17 corpus statements load runtime globals `(2,49)/(2,50)/(2,48)/(2,33)` (`BMP-1`) | high (`scene_bitmaps.cpp` 188–191 + corpus audit) |
| `(4,210..214)` | dynamic 60 Hz background camera: `S` `210` pan (`675` hits), `Z` `211` zoom+pivot (`124` hits), `R` `212` angle+pivot, `WSZ` `213` barrier (`5` hits), `StopSZR` `214` pause/stop (`11` hits); easings `0..4` match `WA2.exe 0x401920` / `SceneCamera::ease` | high (`WA2.exe 0x455e50..0x455ef0` + `scene_camera.cpp` + corpus) |
| Oversized CG crop | The stage centers the raster, so translate by half of each excess dimension minus the requested source coordinate, before scale and rotation. An explicit zero selects the top left. Stills without camera metadata retain centered framing. In `2033` ev 139, `(4,227)` at EN offset `0x4e28` starts the 1280×2160 image at Y 1440. `(4,210)` at `0x4ed0` pans to 0 over 1750 ticks. | high (native pan handler `0x455e50`, centering arithmetic `0x401b27..0x401b56`, Android `SceneBackground::update` and `SceneCamera::dispatch`, six BYOA panorama moves) |
| `(4,135)` / `(4,136)` / `(4,233)` / `(4,234)` / `(4,236)` | `K` (`waitKey`, `2` hits; auto-completes during `DemoMode`/`autoDelay`), `SetDemoMode` (`demoMode`, `49` hits, 60 Hz `ticks`), `NB`/`NBR` (`novelHide`, `555` hits, fades `.reader.novel-mode .reader-bottom` only during transition phases while keeping settled destination message text visible under `.novel-backing-hidden`), `Wait2` (`[frames, rel, uninterruptible, readable]`, `135` readable waits, `waitRelative` ms mode + `waitReadable` unread click lock cleared once read or in Scene Replay) | high (`WA2.exe 0x40add0`/`0x40af20`/`0x403e7f` + `scene_controls.cpp` + `scene_novel.cpp` + corpus) |
| `(4,194)` + `[frames,0,flag]` | engine Wait in 60 Hz frames (`6,650` main-pak statements, max `600` frames). Emitted as `wait` for all scripts in `bnr.json` (including MAO `_N` splits such as `2504_2`, with `waitUninterruptible: true` when `flag != 0` as in `2010`'s 16 uses; ms-mode `arg1 != 0` stays gated) and consumed by the inter-event transition sequencer (`web/src/ui/transition.ts`) + BMP clock on forward playback; clicks settle immediately, Skip honors `waitUninterruptible`, and seeks/save-loads never wait | high (Android `SceneControls::dispatch` case 194; corpus census) |
| `(4,220)` + `[flag]` / `(4,221)` + `[flag,ignored]` | NovelMode / EroMode state toggles (peer `0xdc`/`0xdd`). Emitted as `novel`/`ero`; NovelMode restyles the text plate. EroMode drives the original `ero_voice` filter: when **Female voices only** is checked, the protagonist (speaker 0 from `(4,138)` arg0) is muted; other speakers remain audible; default unchecked = 通常再生 (`ero_voice=0`). The data is `voicemap.chars` | high (Android `scene_controls.cpp` and `scene_voices.cpp`; peer handlers) |
| `(4,168)` + `[ch, flag]` | wait for SE/ambient channel `ch` to finish (`SEW`, `1,748` `[ch, 0]` main-pak statements across channels `0/1/2/3/5`; compound `1007` `0x303c4` stays gated). Emitted as `ambWait` (plus `ambWaitUninterruptible` when `flag != 0`) and honored by the inter-event sequencer (`web/src/ui/transition.ts` + `reader.ts`); stops channel on click-settle (honoring `ambWaitUninterruptible` under Skip) and never hangs if audio is muted/blocked/missing. Evaluated inline BGM ops (`(4,158)`/`(4,159)`/`(4,161)` via `inline_bgm_records`, gating tainted variable operands like `3008:66` and folding unary minus like `1003` `-2`) are also emitted as `bgm` in `bnr.json` in exact statement order while `bgm.json` remains intact for timeline seeking and legacy packs | high (Android `SceneEffects::dispatch` case 168 + corpus census) |
| `(4,146)` / `(4,225)` + `[…,X,Y,F,…]` | bak filename mapping & clear-sprites: handlers **0x454f30** (`146`) / **0x456130** (`225`) push `arg2=0, arg3=0` into **0x4167e0** (`B%04d%1d%1d.tga`). `X=0,Y=0` loads black `B00000{tod}.tga`; `X=-2,Y=0` sets `bgReuse` (`0x4168f1`); `0x416833` checks `edi == 0` (`arg2`), calls `0x437db0()`, and clears standing sprites (`0x402680`). Emits `effect` (`11..14` zoom/bounce, `16..19` slide, `>=128` mask `f0%03d.bmp` + `maskMode` `0..3`) | high (`WA2.exe` `0x454f96`/`0x45617e`/`0x416833`/`0x4168af` + `scene_background.cpp`) |
| `(4,147)` / `(4,226)` + `[…,X,Y,F,…]` | bak show preserving sprites: handlers **0x454fc0** (`147`) / **0x4561c0** (`226`) are byte-identical to `146`/`225` except **`0x455026` / `0x45620e` push `arg2=1`** (`edi = [esp+0x338] = 1`), branching at `0x416833` past `0x41689d` to keep standing sprites loaded | high (`WA2.exe` `0x455026`/`0x45620e` + `0x416833` + corpus) |
| `(4,148)` / `(4,227)` + `[…,X,Y,F,…]` | event-visual filename mapping (grp): handlers **0x455050** (`148`) / **0x456250** (`227`) use `v%06d.tga` (0x4a2a1c) and `arg3=1`, with `arg2=0` clearing standing sprites via `0x416833` → `0x402680` (**341/341** `148` + **41/41** main `227` grp hits, also carries `effect`/`maskMode` transitions) | high (`WA2.exe` `0x455050`/`0x456250` + corpus) |
| `(4,225/226/227)` + `[effect,image,variant,fade,mode,x,y,sx,sy,angle,wait]` | Extended image camera values at args 5–9 are source pan `x/y`, frame-relative scale `sx/sy`, and angle in degrees; `arg10 == 0` emits `bgAsync: true` (e.g. `2001:5`) so the sequencer yields only until image `onload` without adding `fadeMs` to a following `Wait`. Native `WA2.exe` `.text` handlers at file offsets `0x55530/0x555c0/0x55650` call image primitive `0x4167e0` at `0x55585/0x55615/0x5571f`; Android `SceneBackground::begin/update` maps arguments 5–9 into the camera pose. BNR v2 emits `bgTransform` only for the exact 11-value, untainted shape with native-valid finite values. `10000` means retain the other camera bank's previous value and stays gated because the web cue resolver has no corresponding camera bank state; non-canonical arities (including two 14-value special-disc rows) are also gated. A selected resolvable bak/grp image carries its own transform, fade, and chroma identity. | high for explicit operands; stateful retain sentinels and non-canonical arity unsupported |
| `(4,170)` + push / `[(4,5),(3,val),…]` | sets global **tod** at **ds:0x5218ac** (handler **0x455800** → 0x401870; default 0). Last int push when non-empty; else val after `(4,5),(3,val)` in ops. Drives the third digit in `B%04d%1d%1d.tga` (0..3) | high (0x41680c load + 0x41696c..97 format) |
| `(4,208)` + `[99,0,0]`/`[99,3,1]`/`[1,1,1]` | choice-present marker (exactly on choice toks; `[99,3,1]` = goto-carrying option) | high (32/32 gate) |
| `(4,209)` + `[0,0,1]` + `(2,0),(6,27),(4,209),(6,16),(6,0)` | choice-commit (1 per choice; payload identical across options — deltas are engine-side) | high |
| `(4,137)` | VI voice-chapter selector, two arguments; head values correlate with variants but do not establish control flow. | high |
| `(4,196)` + single ms value | timing/staging cue (0, 1000, …, 112770 — not audio) | medium |

Opcode census and peer cross-validation: `tools/opcode_census.py PAK …`
prints raw `(4,id)` pair totals plus the OP0-width-aware decoded distinct
ids (en_main: 318,810 raw pairs / 83 distinct; en_special: 32,344 / 63;
JP script.pak: 319,708 / 84) without reading game text. The `(4,2)`, `(4,150)`, `(4,173)`–`(4,175)` and
`(4,203)` rows were cross-validated against the Apache-2.0 peer port
`galhack/WhiteAlbum2_iOS` (commit `d2dec8f`, `Wa2Func.cs` /
`Wa2EngineMain.cs`); only numeric ids and functional semantics are
recorded here, no peer or game text.

SE triggers unmapped: ascending integer runs below the SE.PAK entry count
in voice-adjacent records (1008_030.bnr body offsets 5029-5485, X in
447..817, each 1×, all < 1132 yet > token count) are the leading
candidates, but corpus-wide filters catch JP token counters just as easily
(false positives verified), so nothing is emitted. The `(5,4,F)` tag and
`(6,21)/(6,19)` neighbors are the next static leads. `.bnr` files contain
zero filenames (only ASCII run in any `.bnr` is `LSCR`) but address `.txt`
by token index (verified: 1008_030 image anchors 44/46/65/67/90/92/107/109
occur exactly 2× each).

## Character sprite system (DECODED — proven ops + corpus proof)

Static findings from WA2.exe (.text 0x401000, .rdata 0x4a1000; see
docs/QA.md verification log):

- LSCR function dispatch is **two separate pointer arrays** in `.data`:
  - `0x4c25c0` — **19** entries (indices 0–18), terminated by a NULL at
    `0x4c260c` (index 19).
  - `0x4c2610` — a **separate 112-entry** block running to `0x4c27d0`,
    where the next word is NULL again.
  `FUN_004178f0`/`FUN_00417a40` register the second one as the **`script`
  (index 9)** function table via
  `FUN_004505c0("LFScriptFuncEx.fnc", &PTR_LAB_004c2610)` after
  `FUN_00452ae0(0,"script",9,0,0)` (push sites `0x4179c3`/`0x417b3a`).
  `FUN_004505c0` reads the `.fnc` header count and, when it exceeds `0x7f`,
  copies `param_2` into the runtime array `DAT_00b92440` (in `.bss`, so
  absent from the file image).

  The live dispatch is `FUN_00453d30` @`0x453f8c`:

  ```
  453f8c: 8b 86 3c 8b 00 00      mov  eax,[esi+0x8b3c]   ; current fn id
  453f92: 3d 80 00 00 00         cmp  eax,0x80
  453f9e: 7d 34                  jge  0x453fd4          ; ids >= 128
  453fc9: 8b 0c 85 c0 25 4c 00   mov  ecx,[eax*4+0x4c25c0]  ; 3<=id<128
  453fd4: 8b 14 85 40 24 b9 00   mov  edx,[eax*4+0xb92440]  ; id >= 128
  ```

  So the `0x4c25c0` read is the **fall-through for ids < 128** that are not
  0/1/2 (those three are inlined: `FUN_00452490`, `FUN_00453c10`,
  `FUN_00453ca0`), and ids ≥ 128 read the `.bss` array `0xb92440`.
  Because the `.fnc` copy places `param_2[id−128]` at `0xb92440 + id*4`,
  the effective handler for `id >= 128` is
  `0x4c2610 + (id−128)*4`. The two bases are **80 bytes apart**
  (`0x4c2610 − 0x4c25c0 = 0x50` = 20 entries), so these are different
  addresses whenever the index differs: e.g. `id=146` gives
  `0x4c2658` via `0x4c2610` but `0x4c2808` via raw-id indexing of
  `0x4c25c0` — a **432-byte** (`108×4`) gap, which is why element 146 read
  from `0x4c25c0` returns unrelated data (`0x22c9f00f`). An earlier
  revision asserted `0x4c2610+(id−128)*4 == 0x4c25c0+id*4`, which is false.

  Handlers verified at `0x4c2610 + (id−128)*4`: `(4,146)`→`0x454f30`,
  `(4,147)`→`0x454fc0`, `(4,148)`→`0x455050`, `(4,164)`→`0x455720`,
  `(4,165)`→`0x455740`, `(4,170)`→`0x455800`, all matching the rows below.
  `0x454f30` decompiles to a `FUN_004167e0` call with **arg3 = 0** exactly
  as the `(4,146)` row claims; `0x455740` pushes **6** arguments and calls
  `0x40f400`; `0x455720` pushes 2. Reading `0x4c25c0` at a raw index ≥ 19
  returns data past that array (e.g. index 146 → `0x4c2808` → `0x22c9f00f`),
  which is why the `id−128` form is the one to use.
  **handler index = opcode − 128** (validated: entry 36 = op 164 = SE
  thunk 0x455720, entry 37 = op 165 = channel-SE 0x40f400). Push values
  reach handlers from ctx `+0x18 + 0x14*i` (push[i] at 0x18, 0x2c, 0x40…).
- **Sprite show = (4,154)/(4,155).** The evaluated arguments begin with
  `[char_id, number, position, layer]`. Opcode 154 has eight arguments and
  opcode 155 has six (Android `scene_characters.cpp` dispatch). The executable
  handlers `0x4553f0` and `0x455590` call `0x4160e0`, which uses the number
  and slot's prefix to format `char\{prefix}{number:06d}.tga`. Raw pushes
  often split the number into two or three operands. For example, `1002`
  at `0x350` adds `111 + 1000` and passes position 1, while `1005` at
  `0x651c` adds `115 + 1000 + 100000` and passes position 1. Emit only
  known direct calls with the expected arity and a statically resolved number.
- **Sprite timing/style evidence (SPR-2/3).** WA2.exe's `0x4160e0` updates
  per-character records: `0x4162bd–0x416315` preserves prior byte/word values,
  stores new values and transition inputs, and clears elapsed-state fields;
  `0x415f74–0x41606d` submits character slots to render helpers. The show and
  hide handlers `0x4553f0`/`0x455590` and `0x4555e0` pass these arguments into
  the record update. Android `scene_characters.cpp` labels the evaluated
  fields as layer/alpha/effect/duration and supplies the readable transition
  formulas; those labels/formulas are Android evidence, while WA2.exe confirms
  old/new state and timed inputs reach the renderer. The web port uses the
  decoded layer/alpha and applies a simple opacity fade/cross-fade for
  positive mode-0 durations (the only animated show/hide mode found in the
  JP corpus). Exact easing and effect-specific slide/zoom geometry in the
  render helpers at `0x4496a0`, `0x449870`, and `0x449d70–0x449d80` remain
  unresolved in WA2.exe, so those spatial transitions are unsupported.
- **Prefix table** (exe .rdata 0x4a2904–0x4a2980 as a stack array built
  at 0x415bf8; ids 6–9 are dud 'a'/uninitialized slots that never occur
  in the corpus): 0 har, 1 kaz, 2 set, 3 koh, 4 izu, 5 mar, 10 tak,
  11 ioo, 12 chi, 13 pap, 14 mam, 15 oto, 16 you, 17 tan, 18 shi,
  19 tom, 20 sat, 21 hon, 22 nak, 23 say, 24 aco, 25 mih, 26 mhh,
  27 ueh, 28 yos, 29 tan, 30 ham, 31 mat, 32 kiz, 33 suz, 34 saw,
  35 miy, 36 yan. (29 and 17 both reference the 'tan' string — exactly
  as written in the exe; id 17's two statements use tan-range files.)
- **Slot records are keyed by character id.** The slot-finder `0x402220`
  scans 8 sprite slots. Position indexes the x-offset table at `0x4be0bc`:
  `[-288, 0, +288, -384, +384, -480, +480, -480, -160, +160, +480]` px
  from centre on the 1280-wide stage.
- **Hide = dedicated ops (4,156) `[char_id, mode, param]` and (4,157)
  `[char_id]`** → shared sprite-clear routine `0x402610` (handlers
  `0x4555e0` and `0x455640`). The raw `4000` literal in the compound
  `1008_030` statement at `0x58fc` is followed by timer arithmetic. It
  does not establish a hide sentinel on the sprite opcode.
- **Backdrop sprite wipe proven (SPR-4):** Static disassembly of `WA2.exe`
  confirms `(4,146)` (`0x454f96`) and `(4,225)` (`0x45617e`) push `arg2 = 0` while
  `(4,147)` (`0x455026`) and `(4,226)` (`0x45620e`) push `arg2 = 1` — the sole
  difference between those handler pairs. Inside `0x4167e0`, `mov edi, [esp+0x338]`
  (`0x416805`) loads `arg2`, and `test edi, edi; je 0x41689d` (`0x416833`)
  branches directly to `0x437db0()` (`mov eax, ds:0xb34430`) and `call 0x402680`
  (`0x4168af`, clear all standing sprites) only when `arg2 == 0`. Thus the
  player's rule (`146/148/225/227` clear standing sprites, `147/226` retain)
  matches `WA2.exe` 1:1.

- The player renders this timeline (web/src/ui/reader.ts
  resolveSprites, test-pinned): char-keyed state, hide/sprClear clear,
  x from the 0x4be0bc table, hypothesis recs ignored.
- Corpus tests ruled ops 143/159/161/166/168/170/180/185 out as
  sprite-SHOW opcodes (143 appears once with the 4000 sentinel but is
  otherwise unrelated; 156/157 are the hide ops above); op 176 is the
  txt-named image driver (MODE 14 =
  .tga grp, already decoded for event art). (4,153) is a color-fade op
  (args are color/intensity values), not sprite-related.

## Engine flag tables (script.pak, decoded statically)

- `Global.vrb`: Shift-JIS CSV `type,name,init` — 29 live vars: timers,
  affection (`FLG_雪菜/小春/千晶/麻理好意度`, `FLG_かずさ本気度`,
  `FLG_かずさ浮気度` = uwaki), route-kill (`FLG_*ルート消滅`), per-choice
  pick flags (`FLG_第２部03選択肢１` → script 2003 option 1; 条件 = branch
  condition, e.g. `FLG_第３部15条件２` proves the 3015 switch is gated).
  15/15 pick flags map to real scripts (tools/build_flags.py --ir).
- `GFLAG.dat`: 4-byte `u32` record count (`62`) followed by 62 × 260 B records
  of `(u32 slot, char name[256])` (`_GFLAG_EV_*` names — chapter clears,
  `２周目以降` replay, novel clears, all route endings, and the choice-band
  base at slot `900`). Record 0 holds `slot 0` (`ic-end`), record 61 holds
  `slot 900`, and two records alias `slot 210`; `build_flags.py` emits that as
  `gflagSlots` in `flags.json`.
- `LFScriptFunc{,Ex}.fnc`: opcode vocabulary (SetGameFlag/GetGameFlag,
  SetSelect/SetSelectMess, LoadBmp/SetBmp*, GetReplayMode, EroMode).
  Group numbers in `(4,X)`/`(6,X)` statements are NOT .fnc indices.
- `tools/build_cfg.py` compiles every `.bnr` LSCR bytecode stream (control-flow
  `op 0` subcodes `IF/ELSEIF/ELSE/FOR/WHILE/SWITCH/GOTO`, locals `op 1`, globals
  `op 2`, txt tokens `op 3`, system calls `op 4`, pushes `op 5`, RPN stack ops
  `op 6`) into `cfg.json` v1 (`play` spans `[from, to)`, `setG`/`setL`,
  `setGFlag`, `if`, `choice`, `sload`, `scall`, `ret`, `gotitle`).

## Native PC save files (sample-backed, static format map)

The original build writes fixed-size slot saves and a separate system save.
The samples used for this map were user-supplied and are not committed.

- `save_%02d.sav` and `save_Q.sav`: **0x54fd0 bytes** (348,112) each.
  Header fields confirmed across 11 independent saves:
  - `0x00` u32 version (2)
  - `0x04` u32 story classification
  - `0x08` `SYSTEMTIME` (8 × u16: year, month, weekday, day, hour,
    minute, second, milliseconds)
  - `0x18` CP932 current-line preview, 64-byte buffer
  - `0x112c2` CP932 full current line (soft-wrapped, `~`/`…` separators,
    literal `\n`)
  - `0x116c4` CP932 speaker
  - `0x11714`/`0x11814`/`0x11914` CP932 choice buffers, 256 bytes apart
  - `0x203d8` CP932 script id (e.g. `2003`, `2503`), followed by a
    route/mode string (`2` for IC, `030` for CC/Coda in the samples)
  - the rest is engine VM/graphics state plus two appended blobs written
    by `WriteFile`/append; it is not needed for position import.
- The current **script id + full line + choice buffers** are enough to map
  back to the web IR: exact normalized text finds the line; if the line
  cannot be matched, the three option buffers match a choice event.
  `native-save.ts` implements this and the BYOA corpus test
  (`WA2_NATIVE_SAVES=… WA2_DATA_DIR=… vitest run native-save.corpus`)
  maps 11/11 sample saves. Identical repeated lines are returned as separate
  candidates; Save/Load shows them as option N/M instead of silently
  choosing a scene.
- `Sys.sav`: **0x269480 bytes** (2,528,384), shared by all slots, with no
  header, magic, version or checksum. Three fixed regions. Byte/bit layout
  below is from static reads of `WA2.exe` plus the 2026-11-13 sample save;
  `tools/build_sys_table.py` regenerates the committed id tables and
  `data/sys-slots.json` holds them (functional ids only — no game text).
  Pass `--gflag PATH_TO_SCRIPT_PAK` to certify the 24 replay selectors against
  `9999.bnr`. The table carries `sceneReplayVersion` only after that comparison
  succeeds. The player requires the marker for Extras scene replay.

  **Region A `0x000000..0x07FFFF`** — read-line bitmaps, 512 KB = 4096
  slots × `0x200` bytes. Bit *i* is at byte `i >> 3` with mask
  `0x80 >> (i & 7)` (MSB-first). The bit index is the **read-line counter**
  within the script: one bit per message line, plus a trailing sentinel, so
  a slot's bit count is at most `messageLines + 1`. Verified against the JP
  `script.pak` scripts for the 2026-11-13 sample (`high`): no slot exceeds
  `lines + 1`, and **82 fully-read slots equal exactly `lines + 1` with a
  contiguous run from bit 0** (`1002`: 503 bits / 502 lines; `1003`:
  380/379; `1004`: 357/356; `1007`: 1439/1438; `1008`: 297/296; …).
  Counterexamples to the strong "always `t`" reading: partially read
  scripts stop early (`1012_030`: 310 of 634 lines), and branching scripts
  can leave gaps in the run (`2023`: 296 bits / 302 lines with a gap at
  22→29; `2313`, `2401`, `2402`, `2504` likewise). The three `catch*`
  helper scripts are image-only and set a single bit. So derive per-line
  read state from the ordered message stream against this counter — never
  from raw token ids.
  Slot index = position in the 185-entry `char*` script table at `0x4be530`
  (NULL-terminated). Slot 0 is **excluded/untrusted (`open`)**: the
  script→slot resolver `0x40ea10` compares the incoming id against every
  table entry (scan bound `0x400`) and falls back to index 0 when nothing
  matches, so ids absent from the table (and internal callers) accumulate
  there. The sample shows slot 0 with 1,710 bits, one 52-bit gap (63→115)
  and a tail to bit 1760 while `1001` alone has only 85 message lines.
  Treat slot 0 as reference data, never as a read profile.

  **Region B `0x080000..0x26847F`** — 2,000,000 bytes, one byte per CG id,
  index = `part * 1_000_000 + cgId` (`part 0` → `v%06d.tga`, `part 1` →
  `h%06d.tga`). Writer `0x405290` stores exactly
  `base[part * 0x0f4240 + cgId]`; `0x4c01b0` is the gallery table the
  gallery UI indexes (168 rows × 10 `u32`, ends at `0x4c1bf0` where the
  20-byte-stride ero-scene record list starts: 272 distinct CG ids).
  Sample-save ids are a strict subset of that table.

  **Region C `0x268480..0x26947F`** — 4,096 bytes = 1024 `u32` LE global
  flags, the array behind `GetGameFlag`/`SetGameFlag` (the guarded setter
  `0x405320` writes the in-memory copy at `0x521930`; `0x4760` flushes the
  0x1000-byte block). Ids are assigned by `GFLAG.dat` (`script.pak`, 4-byte
  `u32` count + 62 records × 260 B of `(u32 slot, char name[256])`, emitted as
  `gflagSlots`). Two shipped records alias slot 210; record 0 holds slot `0`
  (`ic-end`) and record 61 holds slot `900` (`choiceBandBase`). Bands (all
  `high`):

  | slots | meaning |
  | --- | --- |
  | `0,1,2,3,4,5,10..15,20..25,30..33` | chapter/route clear + ending flags |
  | `99` | choice-system placeholder (`SetSelectMess` compares `GetGameFlag(99)` == 0; setter rejects 99) |
  | `100 + trackId` | music unlocks (~`101..174` in the sample) |
  | `200 + movieId` | movie unlocks (`200..224`) |
  | `80`, `300..322` | ero-scene unlocks |
  | `900 + 4*choiceIdx + nodeIdx` | choice bitmasks (see below) |

  - **Choice bitmasks** start at `900 + 4 * scriptIdx + nodeIdx`, where
    `scriptIdx` is the position in the 23-entry `u32` choice table at
    `0x4be4d0` (`0x7d3` = 2003 … `0xffffffff`-terminated). That order is
    identical to the ordered unique scripts of `flow.json`. Bit `k`
    (`1 << k`) means option `k + 1` was chosen at least once. The sample
    save shows values `2/3/7` in that band, i.e. multi-bit option history.
    `nodeIdx` is the zero-based group passed by `SetSelect(nodeIdx)`, not an
    option number. `build_cfg.py` preserves it on each `choice` op. In the
    installed `script.pak` corpus, all 32 choices across the 23 indexed
    scripts use groups `0..N-1` in script/event order (the largest group is
    2 in 3013); this is why the Sys.sav importer can join the band back to
    `flow.json` nodes by their sorted event order. Runtime picks OR
    `1 << (option-1)` into that same save flag and merge the option into the
    existing `SysProfile.seenPicks` field.
  - **`900` collides**: `GFLAG.dat` also names slot `900` in record 61, so read
    the 23×4 choice band from the choice table first and leave any other
    `900..991` bits unclassified (`open`).
  - **Ending slots** (all 11 `high`, verified 1:1 from `GFLAG.dat` + `.bnr`
    `SetGameFlag`) map to `endings.json` ids: `0 ic-end`, `20 cc-normal1`,
    `21 cc-setsuna`, `22 cc-koharu`, `23 cc-chiaki-true`,
    `24 cc-chiaki-normal`, `25 cc-mari`, `30 coda-normal`,
    `31 coda-kazusa-true`, `32 coda-cheating`, `33 coda-setsuna-true`.
  - **Slot 99 is system-reserved.** The guarded setter `0x405320` rejects
    index `99` (prints a reserved-slot warning at `0x4a2018` and substitutes
    index `0`); `SetSelectMess` uses `flagId = 99` as its dummy/unconditional-false
    lookup (`GetGameFlag(99)` == 0). It is not an ending slot.
  - Gate slots used by the menu logic and scripts: `1` Chiaki-normal (gates
    `2003-242` opt1 + IC replay extras), `2` replay (2nd playthrough),
    `5` coda entered, `21` cc-setsuna cleared (unlocks coda), `99`
    choice-system slot. `0x4138fb` resets the replay/system words on new-game
    setup and calls the guarded setter; `0x428200` is the gallery cell
    reader; `0x44e1d0` is the packed-bit get/set helper (bit width 1/2/4 only),
    and `0x405410` builds the `Sys.sav` path/state. Region C is mirrored at
    `0x521930` (the in-memory array the setters write before `0x4760` flushes
    the 0x1000-byte block).

  - **Scene replay dispatch**: installed `script.pak` `9999.bnr` entry `0`
    has a `SWITCH` at archive-member byte offset `0x7b0` over `GetReplayMode()`
    values `0..24`. Cases `1..24` each issue `SLoad(script, 0)`; the local
    `9999.txt` token references resolve those targets to the replay scripts
    recorded as `sceneSlots[].script` in the same order. Replay mode is the
    selected **1-based entry number**, not a boolean. Target scripts test its
    nonzero value before `GoTitle()` at replay-segment boundaries. The web
    Extras screen starts the case's proven script at entry 0, passes the full
    selector to `GetReplayMode()`, restricts choices to options already in
    choice history, then returns to Extras when CFG reaches `GoTitle`.
    Replay runs cannot write autosaves, quicksaves, or manual slots. Packs
    need both the verified replay map and compiled CFG to enable scene replay.

  The slot saves do not contain this read/choice profile, so importing it
  means reading `Sys.sav`. Consumed through the `sysSlots` bundle key;
  the Slot/Quick import keeps working without it because the shipped
  Router's choice destinations come from `flow.json`.
- `save_XX.sav` also embeds a `Global.vrb` snapshot at `0x54cb0`
  (`high`): `u32 totalBytes = 800` (the whole block, header included),
  `u32 count = 29`, then 29 records of `u32 nameLen` (CP932 name incl. NUL),
  name, `u32 type` (`3` = int), `u8 value`. Records occupy 792 bytes and the
  block ends exactly at the file end `0x54fd0`. These are the same 29
  variables `build_flags.py` reads from `script.pak`, so a save carries its
  own live flag copy (affection, route-kill, per-choice pick flags).
- Save thumbnails: `save.tga` is a separate screenshot file; the slot
  files also contain a 128×128 BGRA preview near `0x58`. Neither is used by
  the importer.

## Display granularity assumption (needs play-test)

One fragment = one advance. Plain narration tokens are comma-free by
construction, so comma-piece granularity only affects mega content.
QA item: compare click counts per scene vs the PC build (docs/QA.md).

### Undocumented `(4,id)` handlers — resolved addresses

All 54 undocumented opcode ids, with the dispatch-table slot at
`0x4c2610 + (id-128)*4` resolved to a handler address. 49 of 54 have a
table slot; the 5 with `id < 128` use the inlined chain in
`FUN_00453d30` instead (ids 0-4 and 9 in this set).

| id | uses | handler | id | uses | handler |
|---|---|---|---|---|---|
| 159 | 7223 | `0x455690` | 197 | 250 | `0x455c20` |
| 225 | 3103 | `0x456130` | 229 | 238 | `0x4564b0` |
| 210 | 2859 | `0x455e50` | 222 | 236 | `0x456070` |
| 172 | 2508 | `0x455840` | 140 | 214 | `0x454e10` |
| 171 | 2466 | `0x455820` | 136 | 195 | `0x454d70` |
| 2 | 2145 | id<128 | 198 | 166 | `0x455c40` |
| 195 | 2089 | `0x455bf0` | 233 | 154 | `0x4565b0` |
| 139 | 2036 | `0x454de0` | 201 | 93 | `0x455ca0` |
| 203 | 1618 | `0x455d00` | 220 | 84 | `0x456030` |
| 207 | 1558 | `0x455db0` | 190 | 77 | `0x455b00` |
| 204 | 1545 | `0x455d50` | 193 | 75 | `0x455b80` |
| 1 | 1452 | id<128 | 161 | 75 | `0x4556c0` |
| 3 | 1242 | id<128 | 221 | 64 | `0x456050` |
| 0 | 1051 | id<128 | 214 | 63 | `0x455ef0` |
| 167 | 847 | `0x455790` | 235 | 49 | `0x456630` |
| 237 | 813 | `0x456680` | 231 | 42 | `0x456530` |
| 174 | 676 | `0x455890` | 213 | 35 | `0x455ed0` |
| 236 | 672 | `0x456650` | 188 | 27 | `0x455ab0` |
| 130 | 648 | `0x454bd0` | 191 | 27 | `0x455b30` |
| 152 | 616 | `0x455350` | 177 | 25 | `0x455940` |
| 211 | 605 | `0x455e70` | 9 | 9 | id<128 |
| 141 | 601 | `0x454e40` | 238 | 7 | `0x456690` |
| 173 | 576 | `0x455860` | 175 | 3 | `0x4558d0` |
| 180 | 512 | `0x4559b0` | 200 | 2 | `0x455c80` |
| 150 | 364 | `0x4552f0` | 135 | 1 | `0x454d50` |
| 199 | 334 | `0x455c60` | 133 | 1 | `0x454cc0` |
| 227 | 269 | `0x456250` | 134 | 1 | `0x454d30` |

First three decoded by hand from the handler prologue (each starts
`mov eax,[esp+4]`, loads ctx fields `[eax+N]`, pushes them, calls):

- `(4,159)` → `0x455690`: loads ctx `+0x18` (`fade`), calls `FUN_00406d00`,
  which sets `DAT_004be52c = -1` (current BGM track id) then
  `FUN_00406b40(DAT_00a391f8, fade)` (sets BGM slot state `0x4bf640 = 4`,
  fading out to `0`). This is **`MS` (`StopBGM`)** — an earlier note
  misidentified `DAT_004be52c` as a page/voice-state id. Now decoded by
  `proto_bgm.py` / `build_bgm.py`.
- `(4,172)` → `0x455840`: ctx `+0x2c`, `+0x10` → `FUN_004018c0`,
  a strcpy-style pair writer into `DAT_005218d0`/`DAT_005218f0`.
- `(4,171)` → `0x455820`: ctx `+0x2c`, `+0x18` → `FUN_00401880`,
  the int variant writing `DAT_00521910`/`DAT_00521914`.

BNR version 2 image `fadeMs` fields are milliseconds, converted from native 60 Hz frame counts. Effect `-1` is an instant cut when unambiguous. `11..14` zoom/bounce and `16..19` quadratic slides use exact `SceneBackground::frame()` curves (for `16..19`, `WA2.exe` `0x40ba51`, `0x40be53..0x40be62`, and `0x4173df` explicitly set both `previous.opacity` and `current.opacity` to `alpha`, matching `SceneBackground::frame()` / `SdlScene` compositing over black); masked wipes (`effect >= 128`, `f0%03d.bmp`, `flipX=0x800`, `flipY=0x1000`, `invert=0x100`, `maskMode 0..3`) render via per-frame luminance compositing (`(alpha + bias) * gain`, falling back to crossfade if canvas readback is unavailable). Five-table AMP palettes compose channel tables 1–3 through master table 0 (`build_luts.py`), applied per layer via `(4,172)` `SetEffctMode` (`effct` background vs character) and TOD `b%04d%d%d` / `evening`/`night`/`indoor` auto-palettes (`scene-vfx.ts`).

Additional proven runtime behaviors wired in the player:

- `(4,193)` SetMovie `[stem, progressFlag]`: uses `movieQuality` (`0/1/2` → `mvNN0/1/2`, `wa2web.movieQuality`) and matching `.vtt` subtitles; tracked flags >= 200 are recorded at completion and gate Skip (`scene_movie.cpp:15-20`) plus Extras → **Movies**.
- `(4,135)` K waits for input/advance; `(4,136)` SetDemoMode auto-advances demo segments; `(4,233)/(4,234)` NB/NBR hide/show novel text with timed opacity fade; `(4,236)` Wait2 records `[frames, rel, uninterruptible, readable]` (`scene_controls.cpp`, `scene_novel.cpp`).
- `(4,195)` StartTimer resets a clock origin; `(4,204)` GetTimer returns elapsed ticks; `(4,207)` runEX requests a redraw and yields a frame (`scene_controls.cpp`). `LoadBmp` uses positional folder and independence arguments; independent BMPs mount in `.reader > .stage-bmp-space-fg` (`z: 68`) outside `.stage` isolation, and `(4,177)` `LoadBmpAnime` plays `.ani` `INAS` spritesheets at 60 Hz.

These are high-confidence descriptions of the cited implementations, not
newly emitted playback decodes. Other table entries need per-handler reading.

Legacy generated calendar records omit `display`, so their dates remain available to labels and the flowchart but cannot trigger or cancel a popup. Rebuild with `tools/build.py` and deploy the fresh `OUT/data/` files. If the site serves `bundle.json`, regenerate it with `tools/pack_bundle.py --data OUT/data` after the build.

`LoadBmp` uses positional folder and independence arguments. The native
bitmap bank has 32 slots. `scene.cpp` calls `retire_background` when a
background command begins, including reuse; `scene_bitmaps.hpp` restricts
retirement to non-independent slots. The web reader retires these layers in
statement order and fades them over the versioned background duration. Packs
that predate the independence field keep their existing bitmap lifetime.
Independent BMP stacking and palette scope remain open.

### Scene colour and chroma playback

`(4,152)` takes `[outFrames, returnFrames, r, g, b]`; `(4,153)` takes
`[frames, r, g, b]` and holds the target. RGB channels clamp to 0..255;
128 is neutral. The executable handlers at `0x455350` and `0x4553a0`
read five and four argument slots respectively and call `0x401de0`.
`upstream/whitealbum2-Android/engine/scene_colour.cpp` confirms one update
per native logic frame: each channel is interpolated with integer division,
the flash reaches its target before the return phase starts, and the return
target is `[128,128,128]`. Its total sequence includes a phase-boundary update
after each timed leg. The English main corpus has 175 and 346 statements
respectively, with one 153 statement not having four literal pushes.

`(4,171)` takes `[value, selector]`; `0x455820` calls `0x401880`, which
writes both modes for selector 0, background for 1, character for 2. Image
styles accept chroma 0..256; the main corpus has 199 `[0,0]` and 203
`[255,0]` statements. Android `image_colours.cpp` confirms the RGB-weighted
grey `(77R + 151G + 28B) / 256`, its chroma blend, and that chroma precedes
the optional AMP tables. `scene.cpp` confirms the background mode is used
for bak/grp scene images and the character mode for standing sprites; a
character-mode change invalidates their image style.

These proven standalone literal forms emit `colour` and `chroma` records
with `high` confidence. Of 521 raw colour calls in `en_main.pak`, 503 emit
records after excluding tainted or ambiguous forms. All 402 chroma calls
emit records. The reader now consumes only those high-confidence records.
Scene colour runs on a 60 Hz timer and applies the native multiply/add
channels to bak/grp art, standing sprites, and weather; dialogue and movie
frames are excluded. Commands sharing an event retain BNR stream order and
run sequentially. Manual and Auto advancement wait for the active sequence;
Skip settles the active and queued commands before advancing. A command at a
movie boundary settles before the movie takes ownership of the stage.
Backward seeks in the same script rebuild from the chroma and colour
inherited at that script's entry, then replay that script's records as
settled state.

Chroma uses the native selectors and load-time background/character scopes;
existing backdrops retain the value used for their cue, while standing
sprites follow character-style invalidation. For backdrop and grp images,
the CSS filter chain is `chroma -> effct(background) -> SceneColour`; for
standing sprites it is `chroma -> autoCharacter (TOD/bXXXXTV) -> effct(character) -> SceneColour`,
and foreground `independent` BMPs sit outside `.stage` so they remain ungraded.
The SVG color-matrix rendering uses the native coefficients; separate native
integer truncation and browser filter quantization can differ by up to two
channel levels. Weather uses `flag2` (`0/1/2`) layer z-ordering and `mode=0`
`雨640x360.ani` (`manifest.animations`) when extracted, plus gradual particle
retire on `(4,175)` forward stops. When older data has no new records, the
reader keeps legacy full-colour/default playback cleanly. See `web/src/ui/scene-vfx.ts`,
`web/src/ui/scene-vfx.test.ts`, and `web/src/ui/reader.ts`.

Split-script EroMode statements after the final line label are reference-only (`hypothesis`): the generic tail clamp cannot establish a playback boundary. In `2504_2`, the last label is stmt 716 at `0x7a98` (token 1050), while the exit is stmt 721 at `0x7b68`; applying it at the clamped label would end the filter early.

### SetMovie progress (high confidence)

`(4,193)` takes the movie stem from the `(3,token)` text reference and a
literal progress flag. The bytecode handler at `0x413a1c` stops voice channel 0
and ordinary/channel effects, while leaving BGM live. The movie handler's
skip gate at `0x433838..0x433855` permits untracked films and tracked films
whose flag is already set; the flag is set on completed playback. The build
attaches a flag only when a literal command references the exact movie token,
and leaves ambiguous or missing matches undecoded. In the cached main/special
corpus, 15 movie events have exact matching high-confidence flags; `mv12`, `mv13`, and `mv14` all use flag 213,
so the flag must not be inferred from the movie stem.

For JP-only scenarios, `build_ir.py` matches the parsed movie tokens directly
against the same script's Japanese `.bnr`. The Japanese archive resolves
15 of 15 movie events with high confidence. Hybrid scripts use the overlay
bytecode and verified split anchors. Standalone overlays, including
`--jp-special` entries without a main-script counterpart, use their own
`.bnr` with the same exact-token rule. The 39 available special scripts have
no movie events, so the standalone case is tested with a synthetic archive.
With `--ref`, the translation gate rejects changes to a verified movie ID,
flag or confidence at that event.
