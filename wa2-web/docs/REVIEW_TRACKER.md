# Parity Cross-Review Tracker

Synthesized findings from cross-referencing `wa2-web` against `WA2.exe` (static analysis), `en_main.pak` / `script.pak`, and `upstream/whitealbum2-Android`.

Columns:
- **Confirmed**: `pending` (reported by 1 reviewer, not yet independently verified), `yes` (independently confirmed against `WA2.exe` / Android port / corpus), or `no` (false positive)
- **Fixed**: `no`, `yes` (implemented + tested on branch), `partial` (some subclaims remain open), or `wontfix`
- **Reviewed**: `pending` (awaiting independent code review of the fix), `yes` (fix independently reviewed), or `n/a`

---

## Review Coverage Status

| # | Domain | Status |
|---|---|---|
| 1 | BGM & SE Audio | Completed |
| 2 | Voice & Ero-Voice | Completed |
| 3 | Backgrounds, CGs & Color | Completed |
| 4 | Character Sprites | Completed |
| 5 | Weather, Shake & Effects | Completed |
| 6 | BMP Overlays & Waits | Completed |
| 7 | Control Flow & CFG VM | Completed |
| 8 | Routing, Choices & Flags | Completed |
| 9 | Movies, Calendar & Modes | Completed |
| 10 | Saves & Undocumented Opcodes | Completed |

---

## Findings

| ID | Subsystem | Sev | Finding & Evidence | Confirmed | Fixed | Reviewed |
|---|---|---|---|---|---|---|
| AUD-1 | BGM Audio | high | `(4,159)` `MS` (`StopBGM(fade)`) undecoded (1,257 uses across 204 scripts in `en_main.pak`; `WA2.exe` `0x455690` → `0x406d00` → `0x406b40`, `SceneMusic::stop`). Previously misidentified in `PARSING.md` as page/voice-state reset; `bgm.json` only had 10 stops. Caused BGM to keep playing over `1002` `ev=166`/`170` guitar/piano scenes. | yes | yes | yes |
| AUD-2 | BGM Audio | high | `(4,161)` `MV` (`SetBGMVolume(vol, fade)`) undecoded (39/39 uses across 12 scripts; `WA2.exe` `0x4556c0` → `0x406d90` → `0x406bd0`, `SceneMusic::volume`). Caused `1002` `ev=51`/`124` (`[40, 60]`) to blast BGM at 100% over Haruki's guitar instead of ducking to ~16%. | yes | yes | yes |
| AUD-3 | BGM Audio | medium | `(4,158)` `M` (`PlayBGM`) `pushes[3]` volume argument (`0..255`, 14 non-255 uses in `en_main.pak`) ignored (`SceneMusic::play` sets `slot.target = clamp(value, 0, 255)`). | yes | yes | yes |
| AUD-4 | SE Audio | medium | `(4,167)` `SEV` (`SetSEVolume(ch, vol, fade)`) undecoded (162 uses across 50 scripts; `WA2.exe` `0x455790`, `SceneEffects::volume`). In `1002` `ev=181`, fades in Kazusa's piano (`SE_9700` on ch 2) from `0` to `150`. | yes | yes | yes |
| AUD-5 | BGM / SE Audio | high | BGM and channel fades use 60 Hz logic frames (`0x40ae90`). The player applies positive durations, native SE play and volume defaults, and BGM `-2` outgoing fades. Packed one-shots keep later ramp targets and durations while loading. | yes | yes | yes |
| AUD-6 | SE Audio | high | `(4,165)` `SEP` modes 1/2 were inverted (`decode_bnr.py`): fixed to emit mode 1 as `ambPrepare` (silent handle) and mode 2 as `ambStart`, wired in `reader.ts` and `transition.ts`. | yes | yes | yes |
| AUD-7 | SE Audio | medium | `(4,167)` `ambVol` (`reader.ts:2857`) only updates active **looping** channels (`if (cur)`), ignoring volume ramps on active non-looping one-shot channels (`0x4067a0` ramps any active record). | yes | yes | yes |
| AUD-8 | BGM / SE Audio | medium | `all_vol` (`wa2web.allVol`, default `195/255`) master gain stage now multiplies voice/SE/BGM/movie channels via `effectiveChannelGain` while preserving legacy storage keys and defaults. Fixed for #11. | yes | yes | yes |
| AUD-9 | Audio / Docs | low | `(4,168)` `SEW` (1,749 uses) is now decoded as `ambWait` and sequenced in `transition.ts` + `reader.ts` (PR #5); inline BGM uses evaluated operands (`inline_bgm_records`). | yes | yes | yes |
| BMP-1 | BMP Overlays | high | Verified all 17 `(4,190)` `SetBmpZoom` corpus calls load runtime globals `(2,49)/(2,50)/(2,48)/(2,33)` — documented static-literal boundary (`hypothesis`/gated intentionally). Closed for #9. | yes | wontfix | yes |
| BMP-2 | BMP Overlays | high | `(4,177)` `LoadBmpAnime` (`9` corpus uses) decoded in `decode_bnr.py`, `INAS` `.ani` assets extracted by `extract_assets.py` → `manifest.animations`, and animated at 60 Hz in `bmp.ts`. Fixed for #9. | yes | yes | yes |
| BMP-3 | BMP Overlays | high | `(4,191)` `SetBmpZoom2` args `x,y` are the scale **pivot** (`scene_bitmaps.cpp:72`: `pivot_x/pivot_y`), not layer position; `decode_bnr.py:417-424` + `bmp.ts:124` overwrite `layer.x/layer.y`, misplacing full-frame layers by `(640,360)`. | yes | yes | yes |
| BMP-4 | BMP Overlays | high | Blend mode `4` is `screen` (17 uses) and `6` is `multiply` (1 use) per `scene_bitmaps.cpp:10-11`; `bmp.ts:202` maps `4` to `plus-lighter` (additive) and `6` to `normal`. | yes | yes | yes |
| BMP-5 | BMP Overlays | high | Split `independent: true` BMP overlays out of `.stage` (`isolation: isolate`) into `.reader > .stage-bmp-space-fg` (`z: 68`) above weather (`65`) and below movie (`70`) / dialogue (`80`). Fixed for #9. | yes | yes | yes |
| BMP-6 | BMP Overlays | medium | Non-independent BMP slots are not retired on backdrop transitions (`game/scene.cpp:34,193`); web only clears on movie cues (`reader.ts:1971`) or explicit `(4,180)`. | yes | yes | yes |
| BMP-7 | BMP Overlays | medium | `clearBmp()` called without `stage` (`reader.ts:64,133`) resets timers/cursor via `stage?.` but leaves `<img class="stage-bmp">` DOM nodes on screen (`bmp.ts:365-373`). | yes | yes | yes |
| BMP-8 | BMP / Wait | medium | `(4,194)` `Wait` now gates ms-mode (`arg1 != 0`), emits `waitUninterruptible` when `arg2 != 0` (`2010` 16 uses), emits across all scripts + `_N` splits, and is sequenced in `transition.ts` + `reader.ts` (PR #5). | yes | yes | yes |
| BMP-9 | BMP Overlays | low | `LoadBmp` uses positional `args[6]` `folder`, full `z` `0..255`, and relaxed `SetBmpZoom2` scale `0..100` (`scene_bitmaps.cpp:47,72`). Fixed for #9. | yes | yes | yes |
| BMP-10 | Movies / BMP | low | `(4,193)` `SetMovie` is now anchored in `bnr_anchor.py`, decoded with progress flags, and documented in `PARSING.md`; `(4,192)` `SetBmpRoll` (0 corpus uses) is documented. | yes | yes | yes |
| MOV-1 | Movies | high | `(4,193)` `SetMovie` verified progress flags (`200..224`) drive playback completion and the new Extras → **Movies** gallery tab (`gallery.ts` + modal player). Fixed for #11. | yes | yes | yes |
| MOV-2 | Movies / Audio | high | During movie playback, engine stops voice 0 and **stops** all SE (`voices_.stop(0); effects_.stop_all()`, `game/scene.cpp:43-46`) while keeping **BGM live**; web (`reader.ts:3329-3345`) pauses BGM and pauses/resumes SE/ambience. | yes | yes | yes |
| MOV-3 | Movies / Audio | medium | Movie volume scales via `effectiveChannelGain(allVol, bgmVol)` and syncs live via `setMovieVolume`. Fixed for #11. | yes | yes | yes |
| MOV-4 | Movies | low | Movie quality preference (`wa2web.movieQuality`, `0/1/2` → `mvNN0/1/2` + matching `.vtt`) wired in `assets.ts`, `save.ts`, `main.ts`, `gallery.ts`, and `reader.ts`. Fixed for #11. | yes | yes | yes |
| CAL-1 | Calendar | high | `(4,203)` 5th arg is the **`display` flag** (`scene_calendar.cpp:52-57`, `display = args[4] != 0`), discarded by `decode_bnr.py:559-575` (`0×43, 1×189` in corpus → **43 phantom calendar badges** painted; `display=0` should also deactivate a running stamp). Pinned wrong in `tests/test_bnr.py:493-495`. | yes | yes | yes |
| CAL-2 | Calendar | medium | `(4,203)` year gate `1980..2100` (`decode_bnr.py:566`) drops the `year==201` statement (`[201,1,29,…]`), which `scene_calendar.cpp:17-22` explicitly supports; also `dow=7` passes through instead of being rejected (`0..6` in `scene_calendar.cpp:33`). | yes | yes | yes |
| TXT-1 | Text / Ruby | high | Ruby tags in corpus are **`<Rbase|reading>`** (45 occurrences, 0 `[R…]`; `text_layout.cpp:44`), but `text.ts:12` only parses `[Rbase^reading]`, so all 45 ruby tags escape and render literally as `<R…>`. | yes | yes | yes |
| MOD-1 | Display Modes | medium | `(4,233)/(4,234)` `NB`/`NBR` (`555` hits, `.novel-hidden` fade), `(4,136)` `SetDemoMode` (`49` hits), `(4,135)` `K` (`2` hits, mid-phase key wait), and `(4,236)` `Wait2` (`135` readable waits) decoded and wired in `transition.ts` + `reader.ts`. Fixed for #12. | yes | yes | yes |
| MOD-2 | Docs / Opcodes | low | Updated `PARSING.md` opcode tables and descriptions (`K`, `SetDemoMode`, `NB/NBR`, `Wait2`, `S/Z/R/WSZ/StopSZR`, `VX/VW/VS/VXV`, `SetEffctMode`, `SetShake2`, `StopShake`, `SPR-4`). Fixed. | yes | yes | yes |
| VFX-1 | Color Fade / Flash | high | `(4,152)` (175 uses, fade-to-color-and-back) and `(4,153)` (346 uses, fade-to-color-and-hold; 197 non-neutral) decoded in `decode_bnr.py`, rendered via `scene-vfx.ts`, and sequenced in-phase in `transition.ts` + `reader.ts` (PR #4 + PR #5). | yes | yes | yes |
| VFX-2 | Screen Shake | high | `(4,150)` discards `direction` (arg 3, 8-way compass at `0x40d128`/`0x40d148`, `scene_shake.cpp:10`); `applyShake` (`weather.ts:656-664`) always shakes X, so **23 of 52 type-1 shakes** (`dir=0`, vertical) shake sideways. | yes | yes | yes |
| VFX-3 | Weather | high | `(4,173)` `SetWeather` does not reset `turb` to `0` (`0x40fe50` clears `ds:0x5267d8`), so `turb=5` from `(4,229)` (`index=1`) leaks across scenes (`weather.ts:138`). | yes | yes | yes |
| VFX-4 | Screen Shake | medium | `(4,150)` all 7 proven shake types `{0,1,2,9,12,13,15}` (`93` corpus hits: `0×7, 1×58, 9×28`) + `(4,231)` `SetShake2` scopes `{0, 0x100, 0x200}` + `wait` decoded and driven at 60 Hz (`weather.ts`). Fixed for #12. | yes | yes | yes |
| VFX-5 | Weather | low | `(4,173)/(4,174)` `flag2` (`0/1/2` z-order), `code & 0xe00` snow flags, `雨640x360.ani` (`mode==0`), and gradual particle retire on forward `(4,175)` `ResetWeather` wired in `weather.ts`. Fixed for #12. | yes | yes | yes |
| VFX-6 | Screen Shake | low | Duration sentinels (`0`=continuous until `StopShake`, `-1=15f`, `-2=30f`) and `(4,151)` `StopShake` decoded and executed in `weather.ts` + `reader.ts`. Fixed for #12. | yes | yes | yes |
| RTG-1 | Choices / GFLAG | medium | Choice-history band `900+` (`900 + 4*scriptIdx + group`, bit `1<<k`, `scene_choices.cpp:14,17,42-51`) was read on Sys.sav import (`sys-save.ts:162-173`) but never written at runtime. The installed corpus maps all 32 choices in the 23 indexed scripts to `SetSelect` groups in event order. Runtime now ORs the selected bit into the same save GFlag and the existing profile `seenPicks` field; address, import, profile round-trip/legacy/quota, and runtime mask tests pass. | yes | yes | yes |
| RTG-2 | Replay Mode | medium | Native `script.pak` `9999.bnr` entry 0 dispatches selectors `1..24` to the corrected `sceneSlots[].script` at entry 0 (`SWITCH` byte offset `0x7b0`; targets resolved through local `9999.txt`). Extras now passes the exact 1-based selector into CFG; replay choices require both their native enabled condition and prior history, and CFG `GoTitle` returns to Extras. All 24 targets are now checked against the native switch. Older maps and missing CFG disable replay. The detached run cannot overwrite the player’s saves. Replay now discards its audio mix on return to Extras and keeps native global unlocks. | yes | partial | yes |
| RTG-3 | Parity Gate | high | `check_bnr_choices.py` fails on `en_main.pak` (31/32, exits 1) because `3904`'s choice lives in `3904_2.bnr` (`build.py:397-401` calls without `--report`, `QA.md:22` claims 32/32). | yes | yes | yes |
| RTG-4 | Fallback Routing | medium | `2402` now follows `G[14]` or the previously curated choice flag to select `2403` versus `2413`. The compiled `2016` entry loads `2017`; the reported `3901/3024` hops were not reproduced there. The confirmed `2020..2023` gates still need parity for fallback affection and route flags. | yes | partial | yes |
| RTG-5 | Flow Metadata | low | `flow.json` `gated` display notes inverted/missing on 5 nodes (`2016-467`, `2018-548`, `2013-198`, `2024-84`, `2503-126`) and cfg-less `effects` diverge from bytecode (13 nodes use `"setsuna"` instead of `"s"`, `2017-239` `aff_if_mari` checks wrong flag, etc.); `check_flow.py` doesn't validate either field. | pending | no | pending |
| RTG-6 | Router / Docs | low | `END:` fallback choices now expose `unlockedEndings` while preserving the documented end-marker-and-continue behavior. Miscellaneous metadata inaccuracies remain open. | yes | partial | yes |
| CFG-1 | CFG VM / Saves | high | `seekCfg` (`cfg-vm.ts:638`) has a 4,000-instruction step budget that **silently truncates** and leaves `flags.cfg.pcStack` at the wrong PC; **123 of 182 scripts** exceed 4,000 instructions in an entry-0 walk (e.g. `2031` = 41,565 insns, exhausting around ev ~360), breaking deep native-save imports (`native-save.ts:646`). | yes | yes | yes |
| CFG-2 | Bytecode / Docs | medium | `(4,137)` is **`VI` (voice-chapter selector, 2 args)** (`scene_controls.cpp:23`), NOT "script load/jump" as documented in `PARSING.md:343,365` (240/240 sites push 2 args); `check_bnr_choices.py:74-78` derives its entry key from it. | yes | yes | yes |
| CFG-3 | CFG VM | low | Unmodelled `GetSkip`/`GetSkip2` `(4,238)` evaluates to `0` (1 live site, takes non-skip branch); `SWITCH` (18 replay tables) and `FOR/WHILE` bodies dropped (corpus-verified safe today); float locals (`base >= 26`, ~256 sites) collapse to ints and arithmetic doesn't wrap 32-bit. | pending | no | pending |
| SPR-1 | Character Sprites | high | `decode_bnr.py:846-858` reads raw pushes `s[1]+s[2]` instead of folding the stack (`_eval_stmt_body`): **78 late-route 6-digit shows** (74 main + 4 special, e.g. `[2,115,1000,100000,1,…]` → `set101115` pos `1`) emit wrong stems (`set001115`) and `pos: None`. | yes | yes | yes |
| SPR-2 | Character Sprites | high | `(4,154)/(4,155)` transition args (`effect`, `duration`, `alpha`, `layer`) are dropped (`decode_bnr.py`, `reader.ts:3235`), and re-shows instantly swap `img.src` (`reader.ts:3233`) instead of cross-fading outgoing/incoming poses (`scene_characters.cpp:96-99`). | yes | partial | yes |
| SPR-3 | Character Sprites | medium | `(4,156)` hide fade duration/mode (`0x402610`) is dropped (`decode_bnr.py:868`), and backdrop wipe (`reader.ts:3185`) clears sprites instantly instead of fading with the dissolve (`0x402680`). | yes | partial | yes |
| SPR-4 | Character Sprites | medium | Statically verified `WA2.exe`: `(4,146)` (`0x454f96`) & `(4,225)` (`0x45617e`) push `arg2=0`, whereas `(4,147)` (`0x455026`) & `(4,226)` (`0x45620e`) push `arg2=1`; `0x416805`/`0x416833` branches on `arg2` (`edi`) before calling `0x437db0()` and `0x402680` clear-all. Existing mapping (`146/148/225/227` clear, `147/226` keep) is 1:1 with `WA2.exe`. Closed for #12. | yes | yes | yes |
| SPR-5 | Character Sprites | low | `SPRITE_PREFIXES` (`decode_bnr.py:894-902`) omits index `37: "mas"` (0 corpus uses); z-order uses JS Map insertion order rather than first-free-slot (`0x402250`). | pending | no | pending |
| SAV-1 | Sys.sav / Gallery | high | `Sys.sav` slot `80` is `_GFLAG_エロシーンかずさ序章` (ero scene, NOT a movie sentinel) and the movie band starts at `200`, not `201` (`scene_movie.cpp:15-20`, `GFLAG.dat` rec 38): `sys-save.ts:33,36,185` creates a phantom movie 0 from slot 80, makes real movie 0 unreachable, and drops the 24th ero entry. | yes | yes | yes |
| SAV-2 | Native Save Import | high | `native-save.ts:301-303` now validates `0x134dc` (`12 + 5 * VM_SLOT_SIZE`) and gates pending command handling on `0x1c014`. | yes | yes | yes |
| SAV-3 | Sys.sav / Read Tracking | medium | Dead `codaSetsunaTrue` key removed from `sys-save.ts`, trailing `last_line_+1` sentinel skipped (`bit >= msgs.length`), and `native-save.ts:340` reads `jumpStack.count` at `at+8`. | yes | yes | yes |
| SAV-4 | Native Save / Docs | low | `Region B` shared with `V_Flag`/`H_Flag` (`201`/`202`, `sys-save.ts:100-104`); `PARSING.md:649` thumbnail is 128×128 BGRA (not 64×96 RGBA); `0x04` is `story_code` (not `playtime`, `native-save.ts:345`); `MAX_ARGS=256` vs 255. | yes | partial | yes |
| OPC-1 | Undocumented Opcodes | medium | `172` (`SetEffctMode`, `465`), `139/140/141/235` (`VX/VW/VS/VXV`, `384/41/156/7`), `210/211/212/213/214` (`S/Z/R/WSZ/StopSZR`, `799+5+11`) are now decoded and wired (#6, #7, #10). Only latent timer/redraw helpers (`207 runEX`, `195/204` StartTimer/GetTimer) remain CFG-level no-ops. | yes | partial | yes |
| VOI-1 | Voice / EroMode | high | `decode_bnr.py` `split_records` merges `ero` (and `wait`) records from `_N` split scripts (`2504_2`, `2031_2/3/4`, etc.), yielding 96 `ero` records across the corpus. | yes | yes | yes |
| VOI-7 | Voice / Audio / H scenes | high | **MAO `_N` splits were decoded for images/mode only**, so every H-scene split segment played with no voice, no BGM cue and no ambient bed. The splits are never played on their own (no IR, absent from `scripts/index.json`), so what the merge dropped was lost outright: `build_voice.py` skipped them for lack of `ir/<split>.json` (2,600+ silent lines across 24 files; 2504 voicemap 328→437 of 728, 2031 681→1317 of 2338), and `split_image_records` emitted no `(4,158/159/161)`/`(4,165)`/`(4,194)` records at all — 2504 stops BGM at ev 727 and the split's `BGM_046` at ev 730 never played. Fixed: `decode_statements` is now shared by `decode_script` and `split_records` so a split contributes the same record families as a base file, and `build_voice.split_voice_anchors` anchors the split's `(4,138)` records onto the base spine. Pinned by `test_split_records_carry_bgm_and_ambience_into_base`, `test_2504_split_merge_scores_the_h_scene_corpus`, `test_split_voice_anchors_merges_mao_only_split_into_base` and `test_2504_split_voice_covers_h_scene_segment_corpus`. | yes | yes | yes |
| VOI-8 | Voice / Build | low | `3901_2`'s `.txt` is byte-identical to `3901.txt` (same 490 tokens) — a duplicate copy, not a continuation. Merging it doubled every wait on the same events; `_same_txt` now rejects duplicate splits in both `decode_bnr` and `build_voice`. | yes | yes | yes |
| RTG-7 | Extras Replay / Gate | medium | `playthrough.test.ts`'s replay loop reads `scene.replay`, which `sys-slots.json` `sceneSlots` rows never carry (they hold `cg`/`chapter`/`script`/`flag`), so `setReplay(undefined)` takes the `= 0` default and all 24 iterations replay as selector 0. The gate reports `cc-setsuna`/`coda-cheating` as story endings and cannot catch a real replay-dispatch regression. Pre-existing; reproduced on a clean tree. Filed as **#16**. | yes | no | pending |
| VOI-2 | Voice / EroMode | high | Ero voice filter contradicts native (`scene_voices.cpp:51`: mute only protagonist `speaker == 0` when `ero_voice` is on); `reader.ts:3145,897-904` mutes everything outside slots `1..5`, silencing 9,438 side-character lines. (Keep `wa2web.eroVoice` key for storage compatibility.) | yes | yes | yes |
| VOI-3 | Voice Playback | medium | `stepForward` (`reader.ts:1835`) unconditionally hard-cuts voice on advance; native default (`page_voice = false`, `scene.cpp:187`) lets voice finish over following unvoiced lines. | yes | yes | yes |
| VOI-4 | Voice Opcodes | medium | `(4,139)` `VX` (`384` hits, push order `ch=v5, sp=v0, chp=v2, line=v1, vol=v3, loop=v4`), `(4,140)` `VW` (`41` hits), `(4,141)` `VS` (`156` hits, fade-stop + lock), and `(4,235)` `VXV` (`7` hits) decoded and executed on a 4-channel voice pool (`ch 0..3`). Fixed for #10. | yes | yes | yes |
| VOI-5 | Voice Volume | medium | `(4,138)` arg1 attenuation (`voicemap.vols`, `140` lines across `45` scripts) and master volume `allVol` (`195/255` * `voiceVol`) wired across `#voice` and `ch 1..3`. Fixed for #10 / #11. | yes | yes | yes |
| VOI-6 | Voice Edge Cases | low | `build_voice.py` widens `(4,138)` anchoring up to 14 statements stopping at the next `138` (`(4,131)/(4,144)` primary, `(4,130)` fallback), emits `voicemap.chars` for all `189/189` voiced scripts via `.txt` fallback, and enforces native Skip policy (`loop==0` muted, `loop!=0` stays audible). Fixed for #10. | yes | yes | yes |
| BG-1 | Color LUTs | high | 1280-byte `.AMP` layout misparsed (`build_luts.py:31-41` reads `ch[0..2]` as RGB instead of `bytes[bytes[256 + ch*256 + v]]`, `image_colours.cpp:9`): all 7 1280-byte LUTs (`sepia`, `night`, `indoor`, `blue`, `sepia_pink`, `b000100`, `b000200`) are color-wrong (`sepia` has G>R green cast; 235 token hits across 94 scripts). | yes | yes | yes |
| BG-2 | Backdrops | high | Backdrop fade durations are **60 Hz frames** (`scene_background.cpp:62`), consumed as **ms** (`reader.ts:2160-2163`, `types.ts:188`) — ~16.7× too fast across 10,776 records (e.g. `120` = 2s plays as 120ms). | yes | yes | yes |
| BG-3 | Backdrops | high | `effect == -1` cuts, `11..14` zooms (incl. `14` bounce `.5+2t-1.5t^2`), `16..19` quadratic slides, and `>= 128` masked wipes (`f0%03d.bmp`, `flipX/flipY/invert`, `maskMode 0..3` ramp/gain) rendered and clean on seek/Click/Skip (`165` corpus `effect` emissions). Fixed for #8. | yes | yes | yes |
| BG-4 | Backdrops / CGs | high | Extended `(4,225/226/227)` args 5–9 are source pan X/Y, scale X/Y, and angle; now emitted as `bgTransform` for exact 11-value cues and applied to the selected resolvable image. Static native handlers `0x456130/0x4561c0/0x456250` call image primitive `0x4167e0`; Android `SceneBackground::begin/update` reads args 5–9 into camera pose. EN main corpus: 486 statements (225=445, 226=0, 227=41), 482 explicit transforms; four `10000` retain-state rows are gated. 2001 stmt 26, offset `0xB48`: `x=0,y=0,sx=sy=1.2999999523162842,angle=0`. Special corpus: 318 rows, 313 explicit transforms; three retain-sentinel and two 14-value rows gated. | yes | yes | yes |
| BG-5 | Color Grading | high | Per-group `.AMP` palettes (`effct` background vs character selectors) + TOD `b%04d%d%d` / `evening`/`night`/`indoor` auto-palettes compose `chroma -> LUT -> SceneColour` per layer without mutating foreground BMPs. Fixed for #6. | yes | yes | yes |
| BG-6 | Color Grading | high | `(4,171)` `SetChromaMode` decoded in `decode_bnr.py`, rendered via `scene-vfx.ts`, and sequenced in-phase in `transition.ts` + `reader.ts` (PR #4 + PR #5). | yes | yes | yes |
| BG-7 | Color Grading | medium | `(4,172)` `SetEffctMode` (`465` corpus hits) decoded in `decode_bnr.py` and applied per layer (`0=both, 1=bak, 2=char, ""=clear`). Fixed for #6. | yes | yes | yes |
| BG-8 | Backdrops / Docs | low | `arg10 == 0` async wait flag (`bgAsync`) is now decoded and honored (PR #5); remaining low-risk items: linear `_update_tod` scan (0 stems diverge today) and 9-arg `_extract_img_args` heuristic fragility. | yes | partial | yes |
| MOD-2 | NovelMode / UI | medium | Special Novels (`5000..5004`, `5100..5104`, `LF3`) emit 249 pre-message `(4,233)` `NB` calls and `0` `(4,234)` `NBR` calls in `script.pak`; `WA2.exe` (`0x403e7f`, `0x4104b1..0x41055b`) re-shows message text `0x443` when `SetMessage` opens (fading only black backing `0x41d`), whereas `resolveModes()` + `effects.css` previously kept `.novel-hidden` (`opacity: 0`) across subsequent lines. Separated active transition `.novel-hidden` from settled `.novel-backing-hidden` (`applyReaderModes` + `effects.css`) so destination messages open visibly; resolved for [#14](https://github.com/naczo5/white-album2-web/issues/14). | yes | yes | yes |

## RTG-1 / RTG-2 verification log (2026-12-14)

- Static evidence: Android `engine/scene_choices.cpp` provides the ordered
  23-script table, `900 + 4*scriptIdx + group`, and OR-ed zero-based ordinal
  bits. The installed `script.pak` CFG corpus confirms 32 groups across those
  scripts; `Sys.sav` corpus values in the band match the importer mapping.
- Replay evidence: installed `script.pak` `9999.bnr` entry 0 has a `SWITCH`
  at byte offset `0x7b0`; the local `9999.txt` references resolve its cases
  1..24 to the exact script IDs now stored in `sceneSlots`, each at entry 0.
  Native source confirms the 1-based replay selector and previously-chosen
  choice restriction. No game or browser was launched.
- Checks: `pytest tests/test_build_sys_table.py tests/test_build_cfg.py
  tests/test_sys_sav.py -q` (24 passed, 11 skipped); full web `tsc --noEmit`,
  Vitest (501 passed, 9 skipped), and `npm run build`; `build_flags.py`
  confirmed 15/15 native pick flags, `build_sys_table.py` regenerated 24
  scene slots; `check_flow.py` (32 nodes),
  `check_bnr_choices.py` (32/32), and `simulate.py` `routers`, `first`, and
  `special` (clean walks). The early review checkout lacked `assemble_pack.py`. The current branch
  without a backward-compatible storage migration.
  Fixed open issues #6, #7, #8, #9, #10, #11, #12 on `fix/open-issues-parity`
  (PR closing #6..#12), with full corpus BYOA build/pytest/vitest/simulation gates.
