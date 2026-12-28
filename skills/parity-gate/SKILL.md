---
name: parity-gate
description: Verify gameplay/path parity and runtime playback integrity after any parser, router, flow-data, decoder, or reader change. Use before committing or merging anything that touches scenarios, choices, flags, timelines, or reader.ts.
---

# Parity gate skill

Parity is priority #1. Run the full gate set before merging — every row must
stay green:

```sh
# 1. Python tools + corpus tests (set WA2_EN_PAK when available)
cd wa2-web && WA2_EN_PAK=/path/to/en_main.pak python3 -m pytest tests/ -q

# 2. Fresh BYOA build + flow/choice/simulation parity gates
python3 tools/build.py MAIN_EN_PAK [SPECIAL_EN_PAK] OUT --game GAMEDIR [--mao MAO_SCRIPT_DATA] --jp --alt todokanai=TD_MAIN_PAK,TD_SPECIAL_PAK
python3 tools/check_translation.py OUT/ir_jp --flow OUT/data/translations/jp/flow.json --ref OUT/ir --lang jp
python3 tools/check_flow.py OUT/ir OUT/data/flow.json                    # 32/32 choices
python3 tools/check_bnr_choices.py OUT/ir GAMEDIR/script.pak             # 32/32 markers
python3 tools/simulate.py OUT/ir OUT/data/flow.json OUT/data/links.json data/terminals.json routers
python3 tools/simulate.py OUT/ir OUT/data/flow.json OUT/data/links.json data/terminals.json first
python3 tools/simulate.py OUT/ir OUT/data/flow.json OUT/data/links.json data/terminals.json special

# 3. TypeScript + Vite shell build + full BYOA Vitest (saves + playthrough + reader)
cd wa2-web/web && npx tsc --noEmit
WA2_DATA_DIR=OUT/data WA2_NATIVE_SAVES=/path/to/saves WA2_SYS_SAVES=/path/to/saves npx vitest run
npm run smoke  # includes switching UI languages with a saved bilingual fixture

# 4. Golden rule: zero game content tracked
git ls-files | grep -E "public/data|public/assets|\.pak$|\.ogg$"
```

## Runtime integration checklist (do NOT stop at pure helper tests!)

Pure resolver tests (`bgm.test.ts`) miss state-machine and async bugs in
`reader.ts`. Whenever a change touches `reader.ts`, transitions, audio, VFX,
overlays, movies, or saves, add **reader-level fake-clock tests** (following
`web/src/ui/transition.test.ts`) covering every applicable cell:

- [ ] **Async `.vpk#start-end` audio:** resolution delay, completion, and
  cancellation (late blob arrival after settlement/Q.Load must be a no-op).
- [ ] **TodokanaiTL (default)** Check the new and legacy text projections
  at 2033 tok 150. The 1280×2160 CG at ev 139 must keep all 720 rows of
  the viewport covered from source Y 1440 to 0, including after WSZ.
- [ ] **Slow image `onload` / `onerror`:** fade timers wait for image load;
  retiring overlays/sprites never resurrect opacity on late `onload`.
- [ ] **Player controls mid-transition/fade:** Click, Skip (including
  `waitUninterruptible` / `ambWaitUninterruptible`), Auto, Hide/Reveal text,
  and Menu (`pauseReader`) do not abandon transitions, skip lines, or leak
  inherited/pending audio.
- [ ] **Same-line re-renders:** settings change, Auto toggle, or backlog return
  preserves active BGM/SE/colour ramps instead of snapping or releasing audio.
- [ ] **Seeks, save loads, and storage compatibility:** zero event-index shifts
  across all 221 scripts, backward seeks leave no stale timers/channels, and
  `web/src/engine/save.test.ts` round-trip/legacy/quota tests stay green.
- [ ] **Legacy pack fallback:** packs without newly emitted BNR fields (e.g.
  v1/v2 packs without inline `bgm`) continue to work cleanly.

## Adding a gate (the pattern)

1. Verify engine ground truth first (`WA2.exe` disassembly +
   `upstream/whitealbum2-Android` + real corpus counts) — never gate on
   translation text or 1–2 examples alone.
2. Put the extractor in `wa2-web/tools/` reading explicit paths, offline.
3. Add synthetic unit tests AND a real-corpus test in `wa2-web/tests/`
   confirming non-zero real emissions (skipping gracefully without `WA2_EN_PAK`).
4. Wire into `tools/build.py` where inputs exist; update `docs/PARSING.md`,
   `docs/REVIEW_TRACKER.md`, and local `docs/QA.md`.
5. On the player side, add BOTH pure resolver tests AND reader-level fake-clock
   integration tests for stateful/async behavior.

## Choices checklist (the usual breakage)

- `check_flow.py`: coverage of all 32 nodes, exact option wording, goto
  targets, `play`-override deliberateness, endings/terminal refs.
- `check_bnr_choices.py`: count-based (≥2×(4,208), ≥1×(4,209) per choice),
  including `_N` split `.bnr` files (`3904_2.bnr`).
- Mega-token resplits and `CATCH,<speaker>` latching must preserve exact event
  indices and voice targets (`parse_txt.py` + `tests/test_parse_txt.py`).

## MAO `_N` split timelines (the silent-segment class of bug)

`base_2.bnr` / `base_3.bnr` / `base_4.bnr` are **not** continuation files the
player opens: their `.txt` is absent from `script.pak`, so `build_ir` folds
their tokens into the base and `scripts/index.json` never lists them. Anything
a builder fails to merge is lost outright for that whole segment — this is how
every split-owned segment ended up with no voice, no BGM cue and no ambient bed.

When touching `decode_bnr.py`, `build_voice.py`, `build_ir.py`, or anything
that iterates `.bnr` scripts, check:

- [ ] **Never skip a `_N` split for lack of `ir/<split>.json`.** The split has
  no IR of its own by design. Anchor it onto the base JP spine instead
  (`bnr_anchor.next_event_map` + `anchor_stmts`).
- [ ] **Merge the whole record stream, not just images.** `decode_statements`
  is the single shared decoder for `decode_script` and `split_records`; a split
  must contribute `(4,158/159/161)` BGM, `(4,164/165/166/167/168)` SE and
  ambience, `(4,194)` waits, sprites, BMP overlays, `(4,220/221)` mode toggles
  and VFX — plus its `(4,138)` voice records (`build_voice.split_voice_anchors`).
- [ ] **Confirm the split body is disjoint from the base.** Across all 23
  merged splits the base `.bnr` emits zero records inside the split's anchored
  event range and the split's voice NNN values are the exact complement of the
  base's. A verified tail may share the next event with the base continuation.
  Pin tail-before-base order in both timelines and let the reader show the
  final line before processing the resumed event (`3907:1591–1592`,
  `2312:1036–1037`). A tail without a later native sync stays reference-only.
  Compare the merged wait and audio stream at verified EN call boundaries
  to the unsplit JP stream. `2031:2853` must start its next sound after one
  180-frame wait. The `3015:737` wait must finish before `3014_3` starts
  its music along the shipped CFG path.
- [ ] **Skip duplicate splits.** `3901_2`'s `.txt` is byte-identical to
  `3901.txt` — a copy, not a continuation. `_same_txt` rejects it in both
  builders; merging it doubles every wait on the same events.
- [ ] **Spot-check a real split segment end to end.** For `2504`, the base stops BGM
  at ev 727 and the split owns `BGM_046` at ev 730. Check the play in both
  `bnr.json` and `bgm.json`, plus `voicemap.json` for the 731..1044 segment.
  The fake-clock corpus tests cover forward settlement, Skip, and save loads.
- [ ] Corpus pins: `test_2504_split_merge_scores_the_split_segment_corpus`,
  `test_2504_split_voice_covers_split_segment_corpus`, and the reader's
  split cases in `transition.test.ts` for BGM and delayed CG loading
  (`2504:731`), sprite fade settlement (`3906:773`), ambient volume and stop
  fades (`2031:1793` and `3904:322–326`), and packed WaitSE completion or
  cancellation (`1006:1389`). Check split backdrop stems against native JP
  in `test_split_backdrops_match_unsplit_jp_corpus` and seek to `1006:2151`
  in the reader corpus test.
- [ ] Decoder/parser changes do not reach live users until `data/bundle.json`
  is rebuilt and uploaded to R2 (`r2-deploy` skill).
