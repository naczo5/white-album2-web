# AGENTS.md — working on the WHITE ALBUM 2 web port

Fan-made, bring-your-own-assets (BYOA) web engine for WHITE ALBUM 2
Extended Edition. Gameplay/path parity is priority #1. No game content is
ever committed — the repo ships engine + tooling + short functional labels
only; all art/audio/movies/text come from the user's legally-owned install
at build time.

## Golden rules

1. **Never commit game content.** No scenario text, images, audio, movies,
   fonts, executables, archives, PDFs. Covered paths: `wa2-web/web/public/
   data/`, `wa2-web/web/public/assets/`, `.cache/`, `*.pak`, `*.zip`,
   `*.pdf/.ogg/.mp3/.mp4/.png/.wav/.ogv`, discs. Verify with
   `git ls-files | grep -E "public/data|public/assets|\.pak$|\.ogg$"`.
   Committed JSON (`wa2-web/data/`, `docs/`) holds only short functional
   labels (choice options), flag/opcode names, and our annotations.
   **Exception:** `wa2-web/docs/preview.webp` is the one permitted
   promotional UI screenshot; see `docs/LEGAL.md`. Do not add other game
   screenshots to the repo.
2. **Static analysis only for RE.** Never launch the game, Wine, windows,
   screenshots, or input automation on the user's machine. Disassemble and
   parse; do not execute. Evidence standard: file offsets, statement dumps,
   corpus counts — never vibes.
3. **Confidence-gated behavior.** Proven opcodes drive playback; hypotheses
   stay reference data. Mark every decode `high`/`hypothesis` and gate the
   player on `high` only. A wrong sound/image is worse than a missing one.
4. **Parity gates must stay green.** Any parser/router/data change must pass
   the full gate table in `docs/QA.md` (pytest, vitest, tsc, check_flow,
   check_bnr_choices, simulate, MAO pin).
5. **Storage and save compatibility is high priority.** Player saves,
   profiles, read-line history, imported native saves, and settings in
   `localStorage` (plus exported single-save and full-backup JSON files)
   must never be broken or silently lost for current players. Never rename,
   remove, or alter the format of existing storage keys
   (`wa2web[.<ns>].{autosave,quicksave,slot.0..99,profile,read,native.imports,lastBackupAt}`
   and `wa2web.{spoiler,fontSize,textSpeed,autoDelay,voiceVol,seVol,bgmVol,eroVoice,skipRead,dev,unlockAllChoices,hideUnrevealed,translation,translationPicked,cc,uiLang}`)
   without a backward-compatible, test-pinned migration. Every change that
   touches saves, profiles, settings, read tracking, routing flags, or
   namespaces MUST be explicitly verified (including round-trip, legacy
   format loading, and quota/error handling tests in `web/src/engine/save.test.ts`)
   to confirm it does not break storage for existing players.

## Default translation for development and QA

TodokanaiTL is the popular English choice. Treat it as the default for
reproducing player reports, testing dialogue and playback, and preparing
previews unless the player specifies another translation. Include the
Todokanai overlay in full parity runs. MAO remains the base pack and
Japanese supplies the event spine. Preserve the in-game picker and each
player’s saved preference.

## Layout

- `wa2-web/tools/` — pipeline: `kcap.py`, `lzss.py`, `extract_kcap.py`
  (archives), `parse_txt.py` (scenario IR), `build_flow.py` /
  `annotate_flow.py` / `build_links.py` (flow), `proto_bgm.py` (LSCR
  splitter + BGM/SE finders), `build_bgm.py` / `decode_bnr.py` /
  `build_voice.py` / `build_flags.py` / `build_luts.py` (presentation
  timelines), `check_flow.py` / `check_bnr_choices.py` (parity gates),
  `simulate.py` (full-game walk), `fetch_mao.py` (translation pin),
  `extract_assets.py` / `fix_audio_names.py` (BYOA assets), `build.py`
  (orchestrator).
- `wa2-web/data/` — hand-authored sources copied into builds: `flow.json`
  (choice routing + effects), `endings.json`, `terminals.json`,
  `sprites.json` (speaker→asset prefix), `sys-slots.json` (native `Sys.sav`
  slot map from `build_sys_table.py`).
- `wa2-web/web/src/` — player: `engine/router.ts` (flow), `engine/assets.ts`
  (manifest lookup — the single URL choke point), `engine/text.ts`
  (projection), `engine/sys-save.ts` (native global-save profile),
  `ui/reader.ts` (stage/voice/choices), `ui/movie.ts` (full-stage movie
  player), `ui/data.ts` (loaders), `main.ts` (screens/settings).
- `wa2-web/docs/` — `ARCHITECTURE.md`, `PARSING.md` (token + opcode tables),
  `FLOW_GRAPH.md` (flag model), `QA.md` (gates + open items + log),
  `BYOA.md` (asset setup), `ONECLICK.md`, `PACKAGING.md`, `LEGAL.md`.
- `skills/` — agent skills (repo-local, harness-agnostic markdown).

## Commands

```sh
cd wa2-web && python3 -m pytest tests/ -q                    # tools unit (no game data)
cd wa2-web/web && npx tsc --noEmit && npx vitest run         # web unit + types
python3 tools/build.py MAIN_EN_PAK [SPECIAL_EN_PAK] OUT [--game GAMEDIR] [--mao MAO_SCRIPT_DATA]
```

With the game data present (`WA2_EN_PAK` / `--game`) the same gates grow to full corpus coverage:
- `WA2_EN_PAK=… python3 -m pytest tests/ -q` → **284 passed + 5 skipped**
- `WA2_DATA_DIR=… WA2_NATIVE_SAVES=… WA2_SYS_SAVES=… npx vitest run` → **569 passed + 0 skipped** (all 11 endings, 24 Extras replays, native saves, `Sys.sav`, storage compat, and reader fake-clock integration tests).
- Fast production shell check (avoids copying multi-GB `web/public/assets` into `dist/`):
  `node --input-type=module -e 'import { build } from "vite"; await build({ publicDir: false, build: { outDir: "/tmp/wa2-dist-check", emptyOutDir: true } });'`

> **Cloudflare PR check (`Workers Builds: white-album2-web`):** PR checks run on non-`master` branches and report failure because Cloudflare deployment builds target `master`; verify shell builds locally with `npx tsc --noEmit` + Vite `build()`.

`--game` unlocks the asset-dependent steps (luts, flags, bnr choice gate).
Copy `OUT/data/*` → `web/public/data/`; assets via `extract_assets.py`
(see `docs/BYOA.md`). `web/public/data` and `web/public/assets` are
gitignored build output — never stage them (a stale copy there is the usual
"missing asset" false alarm; the loader warns on partial loads). The one
exception is `web/public/_headers`, the static cache/security header file,
which is source and must be tracked.

## Engineering & anti-regression standards

Severe bugs have previously slipped past "green" test suites because changes
only tested pure helpers in isolation, stopped at partial implementations, or
left known issues buried in markdown. Follow these rules on every change:

1. **No half-wired features or dead decoders.** Do not decode an opcode into
   `bnr.json` without wiring and verifying its player execution, and never mark
   a decode `conf: "high"` unless it produces verified, non-zero real corpus
   output on `script.pak` / `en_main.pak` (checking both emission counts and
   taint/drop counts).
2. **Cross-reference ground truth before coding.** Verify every opcode, flag,
   and timing behavior against BOTH `WA2.exe` (static analysis) AND
   `upstream/whitealbum2-Android` plus a corpus sweep (`en_main.pak` /
   `script.pak`). Never infer behavior from 1–2 scenes or stale comments/skills.
3. **Test real runtime integration paths, not just pure helpers.** Keep pure
   resolvers DOM-free and unit-tested (`bgm.test.ts` pattern), AND for any
   change touching `reader.ts`, playback timing, audio, VFX, overlays, Auto,
   Skip, movies, or saves, add **reader-level fake-clock integration tests**
   (see `web/src/ui/transition.test.ts`). Explicitly exercise:
   - Async packed `.vpk#start-end` audio resolution and cancellation;
   - Slow image `onload` / `onerror` timing (never assume synchronous loads);
   - Mid-transition / mid-fade **Click**, **Skip**, **Auto**, **Hide/Reveal text**,
     and **Menu (`pauseReader`)** interactions;
   - Same-line re-renders (settings, Auto toggle, backlog return) preserving
     active audio/visual ramps;
   - Backward seeks, Q.Load, and fresh save loads (zero stale timers, waiters,
     or leaked audio channels);
   - Legacy pack compatibility (v1/v2 packs without newly added BNR fields).
4. **Never bury severe bugs only in docs.** If you discover a confirmed
   player-visible bug outside your current PR's scope, file a GitHub issue and
   link it in `wa2-web/docs/REVIEW_TRACKER.md` rather than leaving a footnote in
   gitignored `docs/QA.md`.
5. **Adversarial review before merge.** Before merging any non-trivial
   decoder/router/reader PR, walk the interaction matrix above against real
   corpus scenes (e.g. `1002` `ev 184/201/215/229/678/822`, `1013` consecutive
   movies, `2001:5`, `2010`, `3008:66`), run the full BYOA corpus suites, and
   run an independent review pass when feasible.
6. **Keep skills, tracker, and deployment awareness current.** When opcodes or
   gates change, update `docs/PARSING.md`, `docs/REVIEW_TRACKER.md`, local
   `docs/QA.md`, and `skills/*.md` in the same PR so stale docs never mislead
   later work. Remember that decoder/parser changes do not reach live users
   until production data (`data/bundle.json`, and changed translation scripts
   when IR changes) is rebuilt and uploaded to R2 (see the local `r2-deploy`
   skill if present).

## Working agreements

- Read `docs/QA.md` + `docs/PARSING.md` + `docs/REVIEW_TRACKER.md` before
  touching decoders or playback; update them when opcodes or findings change
  (table rows carry confidence + evidence).
- Prefer editing over new files; keep tools offline-capable and reading
  from explicit paths (no network in gates except the MAO pin).
- web: manifest URL logic lives only in `assets.ts`; pure resolvers stay
  DOM-free and test-pinned alongside reader-level integration tests.
- Log subagent/research passes in `docs/QA.md` verification log.
