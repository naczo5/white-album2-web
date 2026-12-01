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
   and `wa2web.{spoiler,fontSize,textSpeed,autoDelay,voiceVol,seVol,bgmVol,eroVoice,skipRead,dev,unlockAllChoices,hideUnrevealed,translation,translationPicked,cc}`)
   without a backward-compatible, test-pinned migration. Every change that
   touches saves, profiles, settings, read tracking, routing flags, or
   namespaces MUST be explicitly verified (including round-trip, legacy
   format loading, and quota/error handling tests in `web/src/engine/save.test.ts`)
   to confirm it does not break storage for existing players.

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
cd wa2-web && python3 -m pytest tests/ -q   # 209 passed + 9 skipped
cd wa2-web/web && npx tsc --noEmit && npx vitest run   # 321 passed + 9 skipped
python3 tools/build.py MAIN_EN_PAK [SPECIAL_EN_PAK] OUT [--game GAMEDIR] [--mao MAO_SCRIPT_DATA]
```

With the game data present (`WA2_EN_PAK` / `--game`) the same gates grow:
`WA2_EN_PAK=… pytest tests/ -q` → 151 passed + 2 skipped, and the BYOA save
corpora (`WA2_NATIVE_SAVES`, `WA2_SYS_SAVES`, `WA2_DATA_DIR`) take vitest to
229 passed + 0 skipped.

`--game` unlocks the asset-dependent steps (luts, flags, bnr choice gate).
Copy `OUT/data/*` → `web/public/data/`; assets via `extract_assets.py`
(see `docs/BYOA.md`). `web/public/data` and `web/public/assets` are
gitignored build output — never stage them (a stale copy there is the usual
"missing asset" false alarm; the loader warns on partial loads). The one
exception is `web/public/_headers`, the static cache/security header file,
which is source and must be tracked.

## Working agreements

- Read `docs/QA.md` + `docs/PARSING.md` before touching decoders; update
  both when opcodes change (table rows carry confidence + evidence).
- Prefer editing over new files; keep tools offline-capable and reading
  from explicit paths (no network in gates except the MAO pin).
- web: pure resolvers in `reader.ts` stay DOM-free and test-pinned
  (`bgm.test.ts` pattern); manifest URL logic lives only in `assets.ts`.
- Log subagent/research passes in `docs/QA.md` verification log.
