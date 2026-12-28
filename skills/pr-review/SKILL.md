---
name: pr-review
description: Adversarial pre-merge code, parity, and regression review for WHITE ALBUM 2 Web. Use whenever reviewing a PR, branch, or diff before merging to catch gameplay/path breakage, save/storage regressions, audio/visual state-machine races, MAO split-script omissions, translation/i18n/pack/deploy pitfalls, and weak or tautological tests.
---

# Pre-Merge Review Skill

Treat this checklist as the **minimum floor, not the ceiling**. Your job is to
prevent anything from breaking the game, corrupting player saves, regressing
engine parity, or shipping dead/untested code. Always go beyond the list to
hunt for diff-specific edge cases, cross-system interactions, and unstated
assumptions.

## Review Posture & Standards

- **Verify, never trust claims.** Do not accept commit messages, PR summaries,
  docstrings, or comments at face value. Check actual code, wiring call sites,
  test assertions, and real corpus output.
- **Static analysis only for RE.** Never launch `WA2.exe`, Wine, game windows,
  or GUI automation. Ground opcode/flag claims in BOTH `WA2.exe` disassembly
  (offsets/handlers) AND `upstream/whitealbum2-Android` plus a corpus sweep on
  `script.pak` / `en_main.pak`.
- **Be honest about coverage.** Report exact commands run, pass/skip counts,
  and anything you could **not** verify (e.g., missing `WA2_EN_PAK` / BYOA
  corpus / Playwright). Never imply a skipped gate passed.
- **Never bury confirmed bugs.** Out-of-scope player-visible bugs found during
  review must be filed as GitHub issues and linked in
  `wa2-web/docs/REVIEW_TRACKER.md` — not hidden only in gitignored `docs/QA.md`.
- **Tracker honesty.** A PR must never mark its own fix `Reviewed: yes` in
  `docs/REVIEW_TRACKER.md` in the same push that introduces the fix.

---

## 1. Hard Gates & Repo Safety (Run First)

Check every applicable gate; flag missing runs explicitly:

1. **Zero game content tracked (Golden Rule):**
   ```sh
   git ls-files | grep -E "public/data|public/assets|\.pak$|\.ogg$|\.mp3$|\.mp4$|\.wav$|\.ogv$|\.pdf$|\.zip$|\.ass$|\.vtt$"
   ```
   Also inspect `git diff --cached` / PR file list for scenario text, art,
   audio, movies, subtitles, or secrets (`.env`). Allowed exceptions only:
   `wa2-web/docs/preview.webp`, `wa2-web/web/public/_headers`, and the
   engine-owned snowflake favicon/PWA icons (`apple-touch-icon.png`,
   `icon-192.png`, `icon-512.png`, `og-image.png`).
2. **Tools & corpus gates** (when `wa2-web/tools/`, `wa2-web/data/`, or parsers
   changed):
   - `cd wa2-web && WA2_EN_PAK=… python3 -m pytest tests/ -q`
   - Fresh BYOA `tools/build.py` + `check_flow.py` (32/32) +
     `check_bnr_choices.py` (32/32 on both `script.pak` and `en_main.pak`) +
     `simulate.py` (`routers`, `first`, `special`: 0 stalls).
3. **Web types, unit/integration tests, and production shell build:**
   - `cd wa2-web/web && npx tsc --noEmit`
   - `WA2_DATA_DIR=… WA2_NATIVE_SAVES=… WA2_SYS_SAVES=… npx vitest run`
   - Fast Vite shell build (never copies multi-GB `public/assets/`):
     `node --input-type=module -e 'import { build } from "vite"; await build({ publicDir: false, build: { outDir: "/tmp/wa2-dist-check", emptyOutDir: true } });'`
   - `npm run smoke` when boot, routing, screens, or persistence UI changed.
   - *(Note: Cloudflare's `Workers Builds: white-album2-web` PR check fails on
     non-`master` branches by branch config; verify shell builds locally.)*

---

## 2. Core Invariants Checklist

Walk every section touched directly **or indirectly** by the diff.

### A. Saves, Profiles, Storage & Backward Compatibility (Critical)
- [ ] **Storage key immutability:** Existing `localStorage` keys
  (`wa2web[.<ns>].{autosave,quicksave,slot.0..99,profile,read,native.imports,lastBackupAt}`
  and all `wa2web.*` settings keys in `save.ts`) are never renamed, removed, or
  reformatted without a backward-compatible, test-pinned migration.
- [ ] **Backup & legacy loading:** Single-save JSON and `wa2web-backup` full
  backups round-trip cleanly; legacy backups missing newer fields (e.g.,
  pre-i18n backups via `uiLangKnown`, saves without `bgm`/`cfg`/`allVol`) do
  not overwrite unrelated current settings or crash on import. Corrupt/NaN/
  malformed JSON is sanitized and clamped.
- [ ] **Browser storage guards:** Every `localStorage` access goes through
  `getBrowserStorage()` / safe wrappers (Firefox blocked cookies / sandboxed
  iframe `SecurityError`, and `QuotaExceededError` handling).
- [ ] **Zero event-index shifts:** Any change to `parse_txt.py`, `build_ir.py`,
  or translation builds must preserve exact `{ script, event }` indices across
  all 221 scripts (both default and `--alt` translations), or existing player
  saves break silently.
- [ ] **Namespace & Replay isolation:** `?pack=` / demo namespaces stay
  isolated (`setSaveNamespace`). Extras Replay runs are detached and MUST NOT
  overwrite player autosaves/quicksaves/slots, while still preserving global
  unlocks. Opening a novel/PDF or visiting Extras before starting a run must
  NOT fabricate a fake autosave/Continue entry.
- [ ] **Native `.sav` & `Sys.sav` parity:**
  - Native save offsets stay exact (`0x134dc`, pending command `0x1c014`,
    `jumpStack.count` at `at+8`).
  - `seekCfg` has no low step budget that silently truncates long scripts
    (123/182 scripts exceed 4,000 insns; `2031` is 41,565 insns).
  - `Sys.sav` movie GFlags start at `200` (NOT `201`); slot `80` is an ero
    scene (NOT movie 0). Read bitmap skips trailing `last_line_+1` sentinel
    (`bit >= msgs.length`). Choice history band `900 + 4*scriptIdx + group`
    bit `1<<k` stays aligned between `sys-save.ts`, runtime writes, and
    `profile.seenPicks`.

### B. Gameplay Flow, CFG VM, Choices & Routing
- [ ] **CFG vs fallback parity:** Changes affecting `cfg-vm.ts` / `build_cfg.py`
  do not silently break cfg-less fallback packs (`router.ts`, `CHUNK_CHAINS`,
  `terminals.json`), and vice versa.
- [ ] **Endings, choices, and replays:** All 32 choices, 11 endings, and 24
  Extras replay selectors (`9999.bnr` switch at `0x7b0`, 1-based selector,
  prior-choice restriction, `GoTitle` returning to Extras) still resolve. Watch
  for missing property bugs that silently coerce `undefined` to `0` (like
  `RTG-7`).
- [ ] **Special Contents & partial builds:** Grouping/navigation loses zero
  reachable scripts, falls back gracefully on partial builds, and keeps
  uncatalogued IDs accessible.
- [ ] **Text projection & XSS safety:** Ruby tags (`<Rbase|reading>` and
  `[Rbase^reading]`), `\n`/`\k`, whispers, and speaker latches preserve event
  indices; all dynamic/translated/imported strings are HTML-escaped before
  entering DOM (`innerHTML` audit).

### C. BNR Decoders, Ground Truth & MAO `_N` Split Timelines
- [ ] **No half-wired or dead decoders:** Every `conf: "high"` record emitted
  into `bnr.json` / `bgm.json` / `voicemap.json` is actually executed by the
  player and verified to produce non-zero real corpus emissions (check both
  matched and tainted/dropped counts).
- [ ] **Evaluated stack, not raw pushes:** Bytecode operands use
  `_eval_stmt_body` (folding arithmetic, unary `-2`, taint-gating variable
  operands). Unknown confidence sentinels or ambiguous anchors fail closed.
- [ ] **MAO `_N` split traps (high-regression area!):**
  - Never skip a `_N` split because `ir/<split>.json` does not exist.
  - Splits decode through the shared `decode_statements` path (all families:
    BGM, SE, ambience, waits, sprites, BMP, modes, VFX), project BGM into
    `bgm.json`, and merge split `(4,138)` voice rows **and `voicemap.vols`**
    even when the base script has zero `(4,138)` records.
  - Split voice anchoring rejects non-line targets (never clamps onto a
    latch) and drops unresolvable keys instead of emitting bare numbers.
  - Duplicate split copies (`3901_2`, byte-identical to `3901.txt`) are
    rejected (`_same_txt`) in every builder so waits/cues never double-fire.
  - Entry preludes (all 22/22 including terminal `3904_2` and script-opening
    `3015_2`) are omitted at `resume_ev`, uniquely re-anchored at `entry_ev`
    ahead of split opening records, and fail closed if unmatched.
  - Split tails execute in tail-before-base order at proven resume boundaries
    (`3907:1592`, `2312:1037`); unplaced terminal tails stay reference-only;
    `beforeCall` waits (`3015:737 -> 3014_3`) execute on caller-to-callee
    advance; `(4,170)` time-of-day seeds from the unsplit JP stream.
- [ ] **Native units & semantics:**
  - Durations are **60 Hz logic frames** (NOT ms) for fades, shakes, camera
    `S/Z/R`, and `.ani` playback.
  - `146/225` (bak) and `148/227` (grp CG) clear sprites (`arg2=0`), while
    `147/226` (bak) **keeps** sprites (`arg2=1`).
  - `.AMP` 1280-byte LUT double-lookup and per-layer `SetEffctMode`
    (`0=both, 1=bak, 2=char`) do not mutate foreground/independent BMPs.
  - `SetBmpZoom2` `(x,y)` is scale pivot (not position), blend `4=screen`,
    `6=multiply`, `independent` BMPs live outside `.stage`, `clearBmp()`
    removes DOM nodes (not just timers).
  - Calendar `(4,203)` honors `display` (`args[4]`), `year==201`, `dow 0..6`.
  - Novel mode `NB`/`NBR` keeps destination text visible
    (`.novel-backing-hidden` vs `.novel-hidden`).

### D. Reader State Machine, Timing, Audio, VFX & Movies
For **any** change touching `reader.ts`, `transition.ts`, `bgm`, `bmp.ts`,
`scene-vfx.ts`, `weather.ts`, or `movie.ts`, trace every cell of this matrix:

- [ ] **Async `.vpk#start-end` audio:** Slow fetch resolution, cancellation on
  Click/Skip/Q.Load/seek (late blob arrival is a no-op), and volume ramp
  targets/durations preserved while still loading.
- [ ] **Slow image `onload` / `onerror` & missing assets:** Fade timers wait
  for `onload`; `bgAsync` (`arg10==0`) yields only until `onload` (never sums
  fade+wait); retiring CGs/sprites never resurrect opacity on late `onload`;
  missing assets fall back cleanly without stalling transitions.
- [ ] **Mid-transition / mid-fade user inputs:**
  - **Click / Enter / Space:** Settles cleanly without skipping the next line
    or leaking inherited one-shots; destination loops restore.
  - **Skip:** Honors `waitUninterruptible` / `ambWaitUninterruptible`; mutes
    `loop==0` voices while keeping `loop!=0` audible; `skipRead` checks
    **pre-render** read status before `markRead`.
  - **Auto:** Guarded against `activeTransition`; manual typewriter finish
    re-arms Auto/Skip; `clearInterval`/`clearTimeout` always runs before
    invoking completion callbacks.
  - **Hide/Reveal text & Menu (`pauseReader`):** Never abandons transitions,
    drops audio state, or returns to the wrong screen (title vs reader).
- [ ] **Same-line re-renders** (settings slider, Auto toggle, backlog return,
  UI lang change): Preserves live BGM/SE/colour/BMP ramps; does not replay
  one-shot SE/voice; sliders do not re-render mid-drag; reader HUD re-localizes.
- [ ] **Backward seeks, Q.Load, Save Load, Script Switch & Replay Exit:**
  Zero leaked timers, RAF loops, waiters, DOM nodes (`stage-bmp`, weather,
  overlays), or audio channels (incl. 4-channel `VX` pool and replay mix).
- [ ] **Audio & voice rules:** `effectiveChannelGain(allVol, channelVol)` scales
  voice/SE/BGM/movie; `eroVoice` mutes **only** protagonist `speaker == 0`
  (never side characters); `page_voice = false` lets voice finish over
  unvoiced lines; `ambVol` ramps active one-shots as well as loops; BGM plays
  `_A` intro then loops `_B`, sustains previous track if missing, retries
  blocked autoplay on next gesture.
- [ ] **Movies:** Pending transitions complete before `openMovie` (`1013`
  consecutive movies); movie playback stops voice 0 and all SE while keeping
  BGM live; volume syncs live via `effectiveChannelGain(allVol, bgmVol)`;
  quality tier (`0/1/2`) matches `.vtt`; autoplay fallback, CC toggle, missing
  card, and zero DOM leak on close.
- [ ] **Spotlight regression scenes** (check whichever match the diff):
  - `1002` `ev 51/124/166/170/181/184/201/215/229/678/822` (BGM duck/stop,
    `WaitSE`, transitions, `CATCH` speaker latch)
  - `1006` `ev 1389/2151/2686` (packed `WaitSE`, split TOD, voice latch clamp)
  - `1013` (consecutive `mv08 -> Wait(240) -> mv09`), `2001:5` (`bgAsync` +
    `bgTransform`), `2010` (`waitUninterruptible`)
  - `2031` `ev 917/1026/1793/2853` (split prelude `effct ""`/`chroma 255`,
    ambient fades, 41k-step CFG), `2504:727–731` (split BGM/voice/delayed CG)
  - `2312:1036–1037` & `3907:1591–1592` (split tails), `3008:66` (tainted BGM)
  - `3015:737 -> 3014_3` (`beforeCall` wait), `3015_2` (`ev 2`),
    `3904_2` (`ev 321–326`), `3906:613/773`, Special Novels (`5000..5104`/`LF3`).

### E. Multi-Translation, i18n, UI & Input
- [ ] **UI localization (`ui/i18n.ts`):** Every new/edited user-facing string
  (including `aria-label`, `title`, buttons, toasts, modals, HUD dock) is
  present in **EN, JA, and ZH-CN** (`UI_LANGS`) — no hardcoded English leaks.
  Placeholder names match call sites (`i18n.test.ts` scan); composed lists use
  locale separators (`listSep`/`clauseSep`/`sentenceEnd`); cached DOM (like
  reader HUD) re-localizes on language switch; `detectBrowserUiLang` falls back
  from empty `navigator.languages` to `navigator.language`.
- [ ] **Alt translations & CLI (`data.ts`, `build.py`):** Missing CLI flag
  values or invalid `.pak` paths fail cleanly; `--jp` without `--game` warns
  and does not delete `translations/index.json`; missing/partial overlays fall
  back cleanly; Guide/Flowchart quote active translation text with `flow.json`
  fallback.
- [ ] **Layout, input & spoilers:** Stage maintains 16:9 `contain` (never crops
  art); keyboard/touch/wheel handlers check modifiers & mouse buttons cleanly
  (`auxclick` middle-click `button === 1`, not right-click); blurred spoiler
  elements are `inert` + `aria-hidden` until revealed.

### F. Assets, Legacy Packs, PWA & Deployment Blast Radius
- [ ] **Single URL choke point:** All asset lookups live in `engine/assets.ts`
  (no ad-hoc path building in UI code); IC namespaces (`ic/` and `ic-` where
  applicable) and `?pack=<url>` rebasing stay intact.
- [ ] **Legacy pack compatibility:** Older packs (v1/v2 `bundle.json` or loose
  files missing newly added optional fields like `cfg`, inline `bgm`,
  `animations`, `sysSlots`, `captions`, `translations`) still boot and play.
- [ ] **Node/test safety & PWA:** Engine modules (`pwa.ts`, `save.ts`, etc.)
  never access browser globals at import time; `DATA_CACHE_NAME` matches
  `public/sw.js`; SW stays prod-only and never auto-reloads mid-scene;
  `public/_headers` and `pack_site.py` icon rules remain intact.
- [ ] **R2 production deployment impact (easily forgotten!):** Merging to
  `master` only auto-deploys the Cloudflare Pages web shell. If the PR touches
  decoders, parsers, `data/*.json`, or asset extractors, call out explicitly in
  the review which R2 artifacts must be rebuilt and uploaded after merge
  (`data/bundle.json`, changed Todokanai/JP scripts, `data/native-pos.json`, or
  `assets/*` before `assets/manifest.json` per the local `r2-deploy` skill).

---

## 3. Test Quality & Anti-Theater Audit (What Reviewers Forget!)

Do not stop at "tests pass." Audit the tests themselves:

- [ ] **Revert-one-line mental mutation test:** For each fix and guard in the
  diff, check whether reverting *only that change* actually breaks a test.
  (Historically, deleting `_same_txt`, reverting `if not recs:`, and dropping
  `vol_rows` all left suites green because tests only hit pure helpers or
  passed vacuously!)
- [ ] **Real call sites, not just helpers:** Verify CLI `main()` wiring,
  `reader.ts` fake-clock integration (`transition.test.ts` pattern), and real
  DOM/state transitions — not solely isolated pure functions.
- [ ] **No tautological tests or broken fixtures:** Confirm new regression
  tests would actually **fail** on the pre-fix code, and inspect binary/JSON
  test fixtures for silent truncation or wrong field widths (e.g., 24-byte vs
  32-byte LAC names).
- [ ] **Skipped tests & silent fallbacks:** Inspect skipped counts — ensure no
  new skip hides a broken path, and check `catch {}` blocks to verify real
  errors aren't silently swallowed.
- [ ] **Docs & skills parity:** When opcodes, storage keys, or gates change,
  `docs/PARSING.md`, `docs/REVIEW_TRACKER.md`, `skills/*/SKILL.md`, and local
  `docs/QA.md` are updated accurately with no stale claims.

---

## 4. Beyond the Checklist — Active Bug-Hunting

Always spend a dedicated pass looking for issues **not** listed above:

1. **Trace end-to-end across boundaries:** Python build → `bundle.json` /
   loose JSON → `data.ts` → engine state → `reader.ts` DOM/audio → save →
   reload → seek/back.
2. **Probe boundary values:** `0`, `-1`, `-2`, empty string/array, `null`/
   `undefined`, `NaN`/`Infinity`, first/last event of a script, scripts with 0
   voice/BNR records, single-option vs multi-option choices, first-run vs replay.
3. **Hunt concurrency & timing races:** Double-clicks, rapid Skip/Q.Load/menu
   toggles, stale promises resolving after screen/script switch, fetch
   rejections vs HTTP 404/500, partial pack loads.
4. **Test feature collisions:** UI language switch mid-transition, translation
   switch during replay, `Sys.sav` import + backup restore, movie + novel mode
   + weather + BMP overlay active together.
5. **Check unintended blast radius:** Dead code left behind, CSS selector
   specificity leaks across screens, global listeners not cleaned up on
   screen teardown.

---

## 5. Review Output Format

Keep the review structured, concrete, and file:line-anchored:

- **Verdict:** `APPROVE` | `APPROVE WITH NITS` | `REQUEST CHANGES (BLOCK MERGE)`
- **Findings (ordered by severity):**
  - `P0` (data loss / save corruption / game-breaking / legal golden-rule violation)
  - `P1` (parity regression / broken playback / race / untested claimed fix)
  - `P2` (edge-case bug / legacy-pack gap / misleading docs / weak guard)
  - `nit` (minor clarity or cleanup)
  Each finding states: exact `file:line`, concrete failure scenario / evidence,
  and minimal fix.
- **Verification Performed:** Exact commands run + pass/skip counts + explicit
  list of anything **not** verified (missing corpus/env).
- **Post-Merge Deploy Note:** `Web shell only (Cloudflare Pages auto-deploy)`
  OR exact R2 artifacts to rebuild/upload (`bundle.json`, alt translations,
  `native-pos.json`, `assets/*`).
