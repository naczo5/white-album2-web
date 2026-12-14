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
| AUD-5 | BGM / SE Audio | high | Audio fade durations are **60 Hz logic frames** (`0x40ae90`), not ms, and **no audio fade is applied anywhere**: `(4,158)` 35 positive fades, `(4,159)` 1,205/1,522 positive fades (up to 13.3s), `(4,165)` 794 non-zero fades dropped at decode, `(4,166)` fades up to 8s hard-cut, `(4,167)` fades dropped. Positive durations now drive playback; negative transition sentinels remain open. | yes | partial | pending |
| AUD-6 | SE Audio | high | `(4,165)` `SEP` modes 1/2 are inverted (`decode_bnr.py:808`): mode 1 (`prepared`, silent in `0x40f8fd`) is emitted as an immediate audible play while mode 2 (35 en_main / 37 total, which unpauses & starts via `0x405680`) is dropped — starting prepared sounds early and dropping the real start. | yes | partial | yes |
| AUD-7 | SE Audio | medium | `(4,167)` `ambVol` (`reader.ts:2857`) only updates active **looping** channels (`if (cur)`), ignoring volume ramps on active non-looping one-shot channels (`0x4067a0` ramps any active record). | yes | yes | pending |
| AUD-8 | BGM / SE Audio | medium | No master (`all_vol`) gain stage (`0x40681e`/`0x406c5e` multiply `vol * cat * all_vol >> 16`), so default playback is louder than native (BGM `0.70` vs `0.398`, SE `0.765` vs `0.580`); `save.bgm` stores only `{track}`, losing cross-file `(4,161)` ducking on reload. | yes | partial | yes |
| AUD-9 | Audio / Docs | low | `(4,168)` `SEW` (1,749 uses) is a wait, not a stop (`PARSING.md:358`); `track 0 → stop` cites wrong `BGM-PAUSE` evidence (`build_bgm.py:143`); stale docstrings in `proto_bgm.py:6-7`/`build_bgm.py:5-6`; `(4,164)` requires `vol==255` instead of clamping `0..255`. | yes | partial | pending |
| BMP-1 | BMP Overlays | high | `(4,190)` `SetBmpZoom` is dead code: all 17 corpus statements taint in `_eval_bmp_args` (`decode_bnr.py:341`) on `(2,49)`/`(2,50)` idioms, emitting 0 `bmpRect` records despite `PARSING.md:355` claiming `high`. | yes | no | pending |
| BMP-2 | BMP Overlays | high | `(4,177)` `LoadBmpAnime` unimplemented (7 main + 2 special statements, 7-arg shape matching `scene_bitmaps.cpp:38`; 4/9 have `.ani` assets in `grp.pak`). Listed in `BMP_TARGETS` but falls through to `return []`. | pending | no | pending |
| BMP-3 | BMP Overlays | high | `(4,191)` `SetBmpZoom2` args `x,y` are the scale **pivot** (`scene_bitmaps.cpp:72`: `pivot_x/pivot_y`), not layer position; `decode_bnr.py:417-424` + `bmp.ts:124` overwrite `layer.x/layer.y`, misplacing full-frame layers by `(640,360)`. | yes | yes | yes |
| BMP-4 | BMP Overlays | high | Blend mode `4` is `screen` (17 uses) and `6` is `multiply` (1 use) per `scene_bitmaps.cpp:10-11`; `bmp.ts:202` maps `4` to `plus-lighter` (additive) and `6` to `normal`. | yes | yes | yes |
| BMP-5 | BMP Overlays | high | Z-layering ignores `LoadBmp` `independent` flag (arg 7, discarded in `decode_bnr.py:374-389`): `bmp.ts:199` puts all BMPs at `z=60..80`, above all sprites (`10+i`, should interleave behind sprites at equal layer) and below text (`.reader-bottom` `80`, whereas `independent layering depends on the offset and layer, so low-layer independent bitmaps can still sit below dialogue). The decoder now records the flag; CSS stacking remains open. | yes | partial | pending |
| BMP-6 | BMP Overlays | medium | Non-independent BMP slots are not retired on backdrop transitions (`game/scene.cpp:34,193`); web only clears on movie cues (`reader.ts:1971`) or explicit `(4,180)`. | yes | yes | pending |
| BMP-7 | BMP Overlays | medium | `clearBmp()` called without `stage` (`reader.ts:64,133`) resets timers/cursor via `stage?.` but leaves `<img class="stage-bmp">` DOM nodes on screen (`bmp.ts:365-373`). | yes | yes | yes |
| BMP-8 | BMP / Wait | medium | `(4,194)` `Wait` ignores arg1 (ms-clock mode flag) and arg2 (skip gate) (`scene_controls.cpp:37-56`). Benign in current corpus (all 8,770 uses have arg1=arg2=0) but unguarded. | pending | no | pending |
| BMP-9 | BMP Overlays | low | `LoadBmp` infers `folder` from a `("grp","bak")` whitelist instead of positional `args[6]` (`scene_bitmaps.cpp:47`), and caps `z <= 99` (engine `0..255`) and `scale` `0.05..16` (engine `0..100`). | pending | no | pending |
| BMP-10 | Movies / BMP | low | `(4,193)` `SetMovie` (15+1 statements) and `(4,192)` `SetBmpRoll` (0 uses) are outside `BMP_TARGETS` and undocumented in `PARSING.md`. | pending | no | pending |
| MOV-1 | Movies | high | `(4,193)` `SetMovie` is undecoded; web relies only on `mvNN` txt tokens (`parse_txt.py:59,214`), dropping arg 1 (progress/unlock flag `200..224`, `scene_movie.cpp:15,20`) — so Skip/Escape always skip unwatched movies (`movie.ts:441,542`), movies are never marked seen, and gallery has no movie section. Verified flags now drive first-watch playback and completion in regenerated data. The gallery remains open. | yes | partial | yes |
| MOV-2 | Movies / Audio | high | During movie playback, engine stops voice 0 and **stops** all SE (`voices_.stop(0); effects_.stop_all()`, `game/scene.cpp:43-46`) while keeping **BGM live**; web (`reader.ts:3329-3345`) pauses BGM and pauses/resumes SE/ambience. | yes | yes | yes |
| MOV-3 | Movies / Audio | medium | Movie volume uses `bgmVol` once at open (`reader.ts:1532`, `movie.ts:594`) instead of a live movie-volume preference (`game/scene.cpp:57`). | pending | no | pending |
| MOV-4 | Movies | low | Movie quality suffix (`0/1/2`) hardcoded to `mvNN0` (`assets.ts:150-160`) instead of honoring quality preference (`mv120/mv121`, `IC/mv010/mv011`). | pending | no | pending |
| CAL-1 | Calendar | high | `(4,203)` 5th arg is the **`display` flag** (`scene_calendar.cpp:52-57`, `display = args[4] != 0`), discarded by `decode_bnr.py:559-575` (`0×43, 1×189` in corpus → **43 phantom calendar badges** painted; `display=0` should also deactivate a running stamp). Pinned wrong in `tests/test_bnr.py:493-495`. | yes | yes | yes |
| CAL-2 | Calendar | medium | `(4,203)` year gate `1980..2100` (`decode_bnr.py:566`) drops the `year==201` statement (`[201,1,29,…]`), which `scene_calendar.cpp:17-22` explicitly supports; also `dow=7` passes through instead of being rejected (`0..6` in `scene_calendar.cpp:33`). | yes | yes | yes |
| TXT-1 | Text / Ruby | high | Ruby tags in corpus are **`<Rbase|reading>`** (45 occurrences, 0 `[R…]`; `text_layout.cpp:44`), but `text.ts:12` only parses `[Rbase^reading]`, so all 45 ruby tags escape and render literally as `<R…>`. | yes | yes | yes |
| MOD-1 | Display Modes | medium | `(4,233)/(4,234)` `NB/NBR` (22 uses, novel-mode hide/show transitions, `scene_novel.cpp:18-19`), `(4,136)` `SetDemoMode` (39 uses), `(4,135)` `K` (1 use), and `(4,236)` `Wait2` (135 uses) are undecoded and undocumented. | yes | partial | pending |
| MOD-2 | Docs / Opcodes | low | `PARSING.md` mislabels `(4,132)` `EndMessage` as "dialogue-line marker", `(4,221)` `EroMode` as 1-arg (actually 2-arg `[flag, 0]`, 12/50 calls not 30/50), and `parse_txt.py` doc table lists `<W>`/`[R]` which are handled in `text.ts`. | yes | partial | pending |
| VFX-1 | Color Fade / Flash | high | `(4,152)` (175 uses, fade-to-color-and-back) and `(4,153)` (346 uses, fade-to-color-and-hold; 197 non-neutral) = **521 statements** in `en_main.pak` are completely undecoded (`WA2.exe` `0x455350`/`0x4553a0` → `0x401de0`, `scene_colour.cpp`). All blackouts, fade-ins from black, and white flashes are missing. | yes | partial | pending |
| VFX-2 | Screen Shake | high | `(4,150)` discards `direction` (arg 3, 8-way compass at `0x40d128`/`0x40d148`, `scene_shake.cpp:10`); `applyShake` (`weather.ts:656-664`) always shakes X, so **23 of 52 type-1 shakes** (`dir=0`, vertical) shake sideways. | yes | yes | yes |
| VFX-3 | Weather | high | `(4,173)` `SetWeather` does not reset `turb` to `0` (`0x40fe50` clears `ds:0x5267d8`), so `turb=5` from `(4,229)` (`index=1`) leaks across scenes (`weather.ts:138`). | yes | yes | yes |
| VFX-4 | Screen Shake | medium | `(4,150)` filters to types `(1, 9)` (`decode_bnr.py:81,553`), dropping 5 type-0 shakes in `en_main` (plus JP types 12/13; `0x40d118` implements 0,1,2,9,12,13,14,15). `(4,231)` `SetShake2` (6 uses, incl. dialogue-box scope `0x100`/`0x200`) is undecoded. | pending | no | pending |
| VFX-5 | Weather | low | `(4,173)/(4,174)` `flag2` (arg 4) is layer priority (`ds:0x52293c`, `scene_weather.cpp:131,136`), not ignored; `(4,175)` `ResetWeather` is instant instead of gradual retire (`weather.ts:167`); `scope==2` demotion not modelled (latent, 0 corpus uses); `code & 0xe00` flags dropped (1× `1539=0x603`). | pending | no | pending |
| VFX-6 | Screen Shake | low | Duration sentinels (`0`=permanent until StopShake/EndMessage, `-1`/`-2`=15/30f) mishandled (`weather.ts:219-223`), and `(4,151)` `StopShake` unimplemented (0 corpus uses). | pending | no | pending |
| RTG-1 | Choices / GFLAG | medium | Choice-history band `900+` (`900 + 4*scriptIdx + group`, bit `1<<k`, `scene_choices.cpp:14,17,42-51`) was read on Sys.sav import (`sys-save.ts:162-173`) but never written at runtime. The installed corpus maps all 32 choices in the 23 indexed scripts to `SetSelect` groups in event order. Runtime now ORs the selected bit into the same save GFlag and the existing profile `seenPicks` field; address, import, profile round-trip/legacy/quota, and runtime mask tests pass. | yes | yes | yes |
| RTG-2 | Replay Mode | medium | Native `script.pak` `9999.bnr` entry 0 dispatches selectors `1..24` to the corrected `sceneSlots[].script` at entry 0 (`SWITCH` byte offset `0x7b0`; targets resolved through local `9999.txt`). Extras now passes the exact 1-based selector into CFG; replay choices require both their native enabled condition and prior history, and CFG `GoTitle` returns to Extras. All 24 targets are now checked against the native switch. Older maps and missing CFG disable replay. The detached run cannot overwrite the player’s saves. | yes | partial | pending |
| RTG-3 | Parity Gate | high | `check_bnr_choices.py` fails on `en_main.pak` (31/32, exits 1) because `3904`'s choice lives in `3904_2.bnr` (`build.py:397-401` calls without `--report`, `QA.md:22` claims 32/32). | yes | yes | yes |
| RTG-4 | Fallback Routing | medium | `2402` now follows `G[14]` or the previously curated choice flag to select `2403` versus `2413`. The compiled `2016` entry loads `2017`; the reported `3901/3024` hops were not reproduced there. The confirmed `2020..2023` gates still need parity for fallback affection and route flags. | yes | partial | pending |
| RTG-5 | Flow Metadata | low | `flow.json` `gated` display notes inverted/missing on 5 nodes (`2016-467`, `2018-548`, `2013-198`, `2024-84`, `2503-126`) and cfg-less `effects` diverge from bytecode (13 nodes use `"setsuna"` instead of `"s"`, `2017-239` `aff_if_mari` checks wrong flag, etc.); `check_flow.py` doesn't validate either field. | pending | no | pending |
| RTG-6 | Router / Docs | low | `END:` fallback choices now expose `unlockedEndings` while preserving the documented end-marker-and-continue behavior. Miscellaneous metadata inaccuracies remain open. | yes | partial | pending |
| CFG-1 | CFG VM / Saves | high | `seekCfg` (`cfg-vm.ts:638`) has a 4,000-instruction step budget that **silently truncates** and leaves `flags.cfg.pcStack` at the wrong PC; **123 of 182 scripts** exceed 4,000 instructions in an entry-0 walk (e.g. `2031` = 41,565 insns, exhausting around ev ~360), breaking deep native-save imports (`native-save.ts:646`). | yes | yes | yes |
| CFG-2 | Bytecode / Docs | medium | `(4,137)` is **`VI` (voice-chapter selector, 2 args)** (`scene_controls.cpp:23`), NOT "script load/jump" as documented in `PARSING.md:343,365` (240/240 sites push 2 args); `check_bnr_choices.py:74-78` derives its entry key from it. | yes | yes | yes |
| CFG-3 | CFG VM | low | Unmodelled `GetSkip`/`GetSkip2` `(4,238)` evaluates to `0` (1 live site, takes non-skip branch); `SWITCH` (18 replay tables) and `FOR/WHILE` bodies dropped (corpus-verified safe today); float locals (`base >= 26`, ~256 sites) collapse to ints and arithmetic doesn't wrap 32-bit. | pending | no | pending |
| SPR-1 | Character Sprites | high | `decode_bnr.py:846-858` reads raw pushes `s[1]+s[2]` instead of folding the stack (`_eval_stmt_body`): **78 late-route 6-digit shows** (74 main + 4 special, e.g. `[2,115,1000,100000,1,…]` → `set101115` pos `1`) emit wrong stems (`set001115`) and `pos: None`. | yes | yes | yes |
| SPR-2 | Character Sprites | high | `(4,154)/(4,155)` transition args (`effect`, `duration`, `alpha`, `layer`) are dropped (`decode_bnr.py`, `reader.ts:3235`), and re-shows instantly swap `img.src` (`reader.ts:3233`) instead of cross-fading outgoing/incoming poses (`scene_characters.cpp:96-99`). | yes | partial | yes |
| SPR-3 | Character Sprites | medium | `(4,156)` hide fade duration/mode (`0x402610`) is dropped (`decode_bnr.py:868`), and backdrop wipe (`reader.ts:3185`) clears sprites instantly instead of fading with the dissolve (`0x402680`). | yes | partial | yes |
| SPR-4 | Character Sprites | medium | Reviewer flags that `WA2.exe` `0x4167e0` may not read arg2 (`[esp+0x334]`) distinguishing `147/226` from `146/225`, and gates hide-all on `0x437db0()` (`ds:0xb34430`) — needs independent static verification before changing `147` keep-sprites behavior. | pending | no | pending |
| SPR-5 | Character Sprites | low | `SPRITE_PREFIXES` (`decode_bnr.py:894-902`) omits index `37: "mas"` (0 corpus uses); z-order uses JS Map insertion order rather than first-free-slot (`0x402250`). | pending | no | pending |
| SAV-1 | Sys.sav / Gallery | high | `Sys.sav` slot `80` is `_GFLAG_エロシーンかずさ序章` (ero scene, NOT a movie sentinel) and the movie band starts at `200`, not `201` (`scene_movie.cpp:15-20`, `GFLAG.dat` rec 38): `sys-save.ts:33,36,185` creates a phantom movie 0 from slot 80, makes real movie 0 unreachable, and drops the 24th ero entry. | yes | yes | yes |
| SAV-2 | Native Save Import | high | `native-save.ts:301` never validates `0x134dc` (`byteLength = 268252`, `script_legacy.cpp:136-148`), and `native-save.ts:303` restricts `0x1c01c` (pending command id) to `{131, 209}`, rejecting saves paused on sibling message ops `130`/`133` or `Wait`/`Wait2`/`runEX` (should gate on `0x1c014` pending flag). | yes | partial | yes |
| SAV-3 | Sys.sav / Read Tracking | medium | `sys-save.ts:49` dead gate key `codaSetsunaTrue: "codaSetsunaTrueSlot"` never populates `gates.codaSetsunaTrue`; `sys-save.ts:147-152` imports the engine's `last_line_+1` resume marker (`scene_read_history.cpp:19-22`) as a read line; `native-save.ts:338` reads `jumpStack.count` at `at+4` instead of `at+8`. | yes | partial | pending |
| SAV-4 | Native Save / Docs | low | `Region B` shared with `V_Flag`/`H_Flag` (`201`/`202`, `sys-save.ts:100-104`); `PARSING.md:649` thumbnail is 128×128 BGRA (not 64×96 RGBA); `0x04` is `story_code` (not `playtime`, `native-save.ts:345`); `MAX_ARGS=256` vs 255. | yes | partial | yes |
| OPC-1 | Undocumented Opcodes | medium | `PARSING.md:658-706` leaves major high-use opcodes unnamed/undecoded: `171/172` = `SetChromaMode`/`SetEffctMode` (character style, 2,466+2,508 uses), `139/140/141` = `VX`/`VW`/`VS` (voice play/wait/stop, 2,036+214+601), `210/211/213/214` = `S`/`Z`/`WSZ`/`StopSZR` (BG camera, 2,859+605+35+63), `207` = `runEX` (1,558), `195/204` = `StartTimer`/`GetTimer`. | yes | partial | pending |
| VOI-1 | Voice / EroMode | high | **46 of 50 `EroMode` `(4,221)` records are unreachable**: they live under `_N` split keys (`2504_2`, `2031_2/3/4`, etc.) while `decode_bnr.py:685-709` only merges *image* records from splits, so `currentEro` stays `false` in 23 of 25 EroMode scenes. | yes | partial | yes |
| VOI-2 | Voice / EroMode | high | Ero voice filter contradicts native (`scene_voices.cpp:51`: mute only protagonist `speaker == 0` when `ero_voice` is on); `reader.ts:3145,897-904` mutes everything outside slots `1..5`, silencing 9,438 side-character lines. (Keep `wa2web.eroVoice` key for storage compatibility.) | yes | yes | yes |
| VOI-3 | Voice Playback | medium | `stepForward` (`reader.ts:1835`) unconditionally hard-cuts voice on advance; native default (`page_voice = false`, `scene.cpp:187`) lets voice finish over following unvoiced lines. | yes | yes | yes |
| VOI-4 | Voice Opcodes | medium | `VS` `(4,141)` (139 uses, 2–3s fade-out stop), `VW` `(4,140)` (40 uses, wait-for-voice), and `VXV` `(4,235)` (7 uses, multi-channel ducking on ch 1–2) are undecoded; single `<audio>` element cannot mix 4 channels (`scene_voices.hpp:33`). | pending | no | pending |
| VOI-5 | Voice Volume | medium | `(4,138)` arg1 per-line volume is dropped (148 lines use vol `64..220` instead of `256`), and `voiceVol` defaults to `0.9` without master gain stage (`all_vol * voice_vol` ≈ 0.58 natively). | pending | no | pending |
| VOI-6 | Voice Edge Cases | low | 171 `(4,138)` records lack a `(4,131)+(3,X)` anchor within 3 statements and are dropped; skip mode still starts `loop==0` speech (`scene_voices.cpp:50`); 2 tainted `(4,138)` records have unvalidated arg2/arg3; `voicemap.chars` missing for 19 special scripts. | pending | no | pending |
| BG-1 | Color LUTs | high | 1280-byte `.AMP` layout misparsed (`build_luts.py:31-41` reads `ch[0..2]` as RGB instead of `bytes[bytes[256 + ch*256 + v]]`, `image_colours.cpp:9`): all 7 1280-byte LUTs (`sepia`, `night`, `indoor`, `blue`, `sepia_pink`, `b000100`, `b000200`) are color-wrong (`sepia` has G>R green cast; 235 token hits across 94 scripts). | yes | yes | yes |
| BG-2 | Backdrops | high | Backdrop fade durations are **60 Hz frames** (`scene_background.cpp:62`), consumed as **ms** (`reader.ts:2160-2163`, `types.ts:188`) — ~16.7× too fast across 10,776 records (e.g. `120` = 2s plays as 120ms). | yes | yes | yes |
| BG-3 | Backdrops | high | Backdrop `effect` (arg0) discarded (`decode_bnr.py`): 118 mask wipes (`f0%03d.bmp`), 44 zoom transitions, 181 instant (`effect==-1`) cuts all render as plain opacity dissolves. | yes | partial | yes |
| BG-4 | Backdrops / CGs | high | Extended `(4,225/226/227)` args 5–9 are source pan X/Y, scale X/Y, and angle; now emitted as `bgTransform` for exact 11-value cues and applied to the selected resolvable image. Static native handlers `0x456130/0x4561c0/0x456250` call image primitive `0x4167e0`; Android `SceneBackground::begin/update` reads args 5–9 into camera pose. EN main corpus: 486 statements (225=445, 226=0, 227=41), 482 explicit transforms; four `10000` retain-state rows are gated. 2001 stmt 26, offset `0xB48`: `x=0,y=0,sx=sy=1.2999999523162842,angle=0`. Special corpus: 318 rows, 313 explicit transforms; three retain-sentinel and two 14-value rows gated. | yes | yes | pending |
| BG-5 | Color Grading | high | `.AMP` is a per-group load-time palette (separate bak/char, automatic `evening/night/indoor.AMP` for tod 1/2/3, 11 per-backdrop `.amp` palettes, `game/scene.cpp:34-39`), not a single global stage filter (`reader.ts:1960,3062-3075`). | pending | no | pending |
| BG-6 | Color Grading | high | `(4,171)` `SetChromaMode` undecoded — **402 grayscale on/off statements** (199× `0`, 203× `255`, `scene_controls.cpp:25-29`); every monochrome flashback renders in full color. | yes | partial | pending |
| BG-7 | Color Grading | medium | `(4,172)` `SetEffctMode` undecoded (408 statements; arg0 is `(3,N)` string-pool ref, `scene_controls.cpp:31-35`); `.txt` `.amp` token substitute loses the bak/char selector. | pending | no | pending |
| BG-8 | Backdrops / Docs | low | Linear per-script `_update_tod` scan (`decode_bnr.py:111-125`, 21 scripts have bak before first `(4,170)`, 0 stems diverge today); 9-arg `_extract_img_args` heuristic fragility (3 10-push stmts); `arg10` wait flag ignored; `QA.md:229-233` contradicts `148` wipe (corroborates `146/148` wipe, `147/226` keep). | pending | no | pending |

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
  `special` (clean walks). Full pytest: 239 passed, 28 skipped, 1 unrelated
  failure because `tests/test_pack_bundle.py` imports missing `assemble_pack`
  (the repository contains `pack_bundle.py`). The supplied QA.md lives outside
  this worktree, so this log is recorded here and the related opcode/source
  evidence is in `PARSING.md`.
