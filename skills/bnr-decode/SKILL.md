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
| `[A,vol,0,0,NNN]+(4,138)` | voice line `NNN` (`A` = speaker slot; per scene-family namespace) | `build_voice.py` |
| `[effect,X,Y,fade,…]+(4,146/147/225/226)` | backdrop (`X=0,Y=0` = clear to black `B00000{tod}`, `X=-2,Y=0` = `bgReuse`, `X>0` = `B%04d%1d%1d.tga`; `225/226` args 5–9 = `bgTransform`, `arg10==0` = `bgAsync`) | `decode_bnr.py` |
| `[effect,X,Y,fade,…]+(4,148/227)` | event CG overlay (`v%06d.tga`) | `decode_bnr.py` |
| `(4,152)` / `(4,153)` / `(4,171)` | scene colour fade-and-return / fade-and-hold / `SetChromaMode` | `decode_bnr.py` + `scene-vfx.ts` |
| `(4,154/155/156)` | sprite show/transition/hide (folded stack via `_eval_stmt_body`) | `decode_bnr.py` |
| `(4,176/180/185/188/191)` | BMP overlay load/release/alpha/move/zoom2 (pivot) | `decode_bnr.py` + `bmp.ts` |
| `(4,194)` `[frames,0,flag]` | engine Wait in 60 Hz frames (emitted for all scripts + `_N` splits; `flag!=0` → `waitUninterruptible`; ms-mode `arg1!=0` gated) | `decode_bnr.py` + `transition.ts` |
| `(4,193)` `[stem,progressFlag]` | `SetMovie` + first-watch unlock flag (`200..224`) + anchor boundary | `bnr_anchor.py` + `build_ir.py` |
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
