---
name: bnr-decode
description: Decode Leaf LSCR presentation bytecode (.bnr) into playback timelines. Use for BGM/SE/voice/backdrop/wait/VFX mapping, opcode identification, or any question about what the engine shows or plays at a given script position.
---

# BNR decode skill

Statements live in `en.pak` / `script.pak` `NNN.bnr` files (LZSS inside KCAP —
see `kcap.py`, `lzss.py`). Split with `proto_bgm.iter_statements` (u32-LE words,
`(6,30)` boundaries): `(5,3,X)` = int push, `(5,4,F)` = float push,
`(2|3|4|6,arg)` = ops. `(3,X)` counters follow the **JP** token stream — anchor
precisely via `tools/bnr_anchor.py` (`--jp script.pak`, using `(4,131)`,
`(4,144)`, and `(4,193)` boundaries), falling back to fractional placement only
when `script.pak` is absent.

## Proven opcodes (high confidence, `WA2.exe` + Android + corpus backed)

| shape | meaning | owner |
|---|---|---|
| `[track,fade,1,vol]+(4,158)` | BGM play `BGM_%03d` (`_a/_b` loop pair; literal track 0 = stop) | `build_bgm.py` + inline `decode_bnr.py` |
| `[fade]+(4,159)` / `[vol,fade]+(4,161)` | BGM stop / BGM volume ramp (60 Hz frames) | `build_bgm.py` + inline `decode_bnr.py` |
| `[SE,vol]+(4,164)` | one-shot SE `SE_%04d` | `decode_bnr.py` |
| `(4,165)` / `(4,166)` / `(4,167)` / `(4,168)` | channel SE play/prepare/start (`SEP`), stop (`SES`), volume (`SEV`), wait (`SEW` → `ambWait`) | `decode_bnr.py` + `transition.ts` |
| `[A,vol,0,0,NNN]+(4,138)` | dialogue voice `NNN` (`build_voice.py` anchors within 14 stmts to `(4,131)/(4,144)` or `(4,130)` fallback; emits `map`, `chars` across all 189 voiced scripts, and `vols` attenuation) | `build_voice.py` |
| `(4,139)` / `(4,140)` / `(4,141)` / `(4,235)` | `VX`/`VW`/`VS`/`VXV` 4-channel voices (`ch=v5, sp=v0, chp=v2, line=v1, vol=v3, loop=v4` in `0x454de0`), voice wait barriers, fade stops, and ramps; Skip mutes `loop==0` | `decode_bnr.py` + `reader.ts` |
| `[effect,X,Y,fade,…]+(4,146/147/225/226)` | backdrop (`X=0,Y=0` = clear to black `B00000{tod}`, `X=-2,Y=0` = `bgReuse`, `X>0` = `B%04d%1d%1d.tga`; `146/225` push `arg2=0` clear sprites vs `147/226` `arg2=1` keep; `effect` zooms `11..14`, slides `16..19`, masks `>=128` `f0%03d.bmp`; `225/226` `bgTransform`/`bgAsync`) | `decode_bnr.py` + `transition.ts` |
| `[effect,X,Y,fade,…]+(4,148/227)` | event CG overlay (`v%06d.tga`, clears sprites via `arg2=0`, carries `effect`/`maskMode`) | `decode_bnr.py` |
| `(4,150)` / `(4,231)` / `(4,151)` | 60 Hz shakes across all 7 types `{0,1,2,9,12,13,15}`, `SetShake2` scopes `{0, 0x100, 0x200}`, `StopShake`, `-1/-2`/`0` sentinels | `decode_bnr.py` + `weather.ts` |
| `(4,152)` / `(4,153)` / `(4,171)` / `(4,172)` / `(4,170)` | scene colour, chroma, `SetEffctMode` per-layer `.AMP` (`0=both,1=bg,2=char`), `tod` auto-palettes (`b%04d%d%d` / `evening`/`night`/`indoor`) | `decode_bnr.py` + `scene-vfx.ts` |
| `(4,154/155/156)` | sprite show/transition/hide (folded stack via `_eval_stmt_body`) | `decode_bnr.py` |
| `(4,176/177/180/185/188/191)` | BMP load, `LoadBmpAnime` (`INAS` `.ani`), release, alpha, move, zoom2 (`0..100` pivot); `independent` BMPs mount outside `.stage` | `decode_bnr.py` + `bmp.ts` |
| `(4,210..214)` | dynamic 60 Hz BG camera `S` pan, `Z` zoom+pivot, `R` rotate+pivot, `WSZ` wait, `StopSZR` pause/stop | `decode_bnr.py` + `scene-vfx.ts` |
| `(4,194)` / `(4,236)` / `(4,135)` / `(4,136)` / `(4,233)` / `(4,234)` | `Wait`, `Wait2`, `K` waitKey, `SetDemoMode`, `NB`/`NBR` novel hide/show fades | `decode_bnr.py` + `transition.ts` |
| `(4,193)` `[stem,progressFlag]` | `SetMovie` + first-watch unlock flag (`200..224`) + anchor boundary. JP-only scripts (15/15 movies) and standalone overlays (including `--jp-special`) match exact tokens in their own BNR. | `bnr_anchor.py` + `build_ir.py` |
| `(4,208)` / `(4,209)` | choice-present / choice-commit | `check_bnr_choices.py` |
| `(4,137)` | `VI` voice-chapter selector (2 args — NOT script load/jump!) | reference |

Full table + evidence: `wa2-web/docs/PARSING.md`. Open parity items:
`wa2-web/docs/REVIEW_TRACKER.md` and GitHub issues.

## Rules

- **Verify twice:** Every opcode claim needs BOTH `WA2.exe` static evidence
  (offsets/handlers) AND `upstream/whitealbum2-Android` cross-check plus a
  corpus sweep on `en_main.pak` / `script.pak` (checking both matched and
  tainted/dropped counts — never emit `high` on dead/zero-emission decoders).
- **Evaluate the stack, don't read raw pushes:** Use `_eval_stmt_body` (handles
  arithmetic folding, unary minus like `-2`, and variable tainting). Tainted or
  unresolved variable operands stay gated (`hypothesis` / dropped).
- **Confidence-gate playback:** Emit `conf: "high"` only for proven shapes; the
  player ignores `"hypothesis"` rows.
- **Never shift event indices:** Anchoring maps `.bnr` statements onto the
  existing JP-spine event indices so player saves stay compatible across builds.
- **Decode `_N` splits into their base — the whole stream, not just images.**
  A MAO `base_2.bnr`/`base_3.bnr` has no IR of its own (its `.txt` is absent
  from `script.pak`, so `build_ir` folds it into the base and
  `scripts/index.json` never lists it). Whatever a builder fails to merge is
  lost for that entire segment: decoding images only left every split segment with no
  voice, no BGM cue and no ambient bed. Use the shared `decode_statements` (the
  same decoder `decode_script` runs) via `split_records`, and
  `build_voice.split_voice_anchors` for `(4,138)`. The split's anchored window
  is disjoint from the base's (verified: zero base records inside it across all
  23 merged splits), so nothing is duplicated. Skip a split whose `.txt` is
  byte-identical to its base (`3901_2`) — that is a copy, not a continuation.
  `build_bgm.py` uses `iter_decoded_splits` too, projecting high-confidence
  music cues in statement order for settled renders, seeks, and save loads.
  The unsplit JP stream supplies the `(4,170)` state before a split's first
  anchored event. Verify named backdrop stems against the native JP stream.
  For statements after the final split sync, compare the consecutive native
  statement bodies and use the next proven sync. Play the matching prefix
  before the base continuation at that event. Keep unplaced tails as evidence.
  At a proven resume event, match the EN call prelude's opening dialogue
  cleanup to the native gap and resolve `SCall` through the EN text token;
  for splits missed by that cleanup match (terminal `3904_2` and
  script-opening `3015_2`), match the
  unique `SCall` against the unique split opening in native `script.pak`
  via `_base_entry_prelude_stmts`. Omit those prelude statements from the
  base stream in both builders, and re-anchor them via
  `_decode_split_prelude` onto the split's `entry_ev` ahead of the split's
  opening records whenever the exact native sequence matches uniquely
  (otherwise fail closed). Never drop entry cues like `2031_2`'s
  `effct ""`/`chroma 255` (`ev 917`), `3906_2`'s `bgm 8` (`ev 613`),
  `3904_2`'s `bgmStop`/`bakClear`/`amb 8246` (`ev 321`), or `3015_2`'s
  `bgmStop`/`tod`/`bakClear`/`amb 1908` (`ev 2`). Keep all post-call waits
  in order, including repeated durations.
  When native bytecode proves a wait precedes a real SCall before the next
  sync, mark it `beforeCall` at the matching bare jump. The reader runs it
  on the caller-to-callee advance, as in `3015:737` to `3014_3`.
