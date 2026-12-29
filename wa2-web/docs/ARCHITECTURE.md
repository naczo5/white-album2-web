# Architecture

## Data flow (all local, all user-supplied)

```
your en.pak (main) + special en.pak (v2.1.0 release zips)
  -> tools/kcap.py + lzss.py            KCAP archive + LZSS (.txt raw, .bnr/.tga packed)
  -> tools/parse_txt.py                 cp932 token streams -> event IR
     (two-pass: latch census, mega-token resplit, choice merge)
  -> tools/build_flow.py                engine choice skeleton (32 nodes)
  -> tools/annotate_flow.py             walkthrough join -> flow.json
  -> tools/build_links.py               bare-id runs -> links.json (HINT/SWITCH/DEAD)
  -> tools/check_flow.py                parity gate (coverage + wording + gotos)
  -> web/public/data/{scripts/*.json, flow.json, links.json, ...}

your installed game dir (*.pak, movies, todokanai/subtitles)
  -> tools/extract_assets.py            PNG/WAV/OGG/MP4 + assets/manifest.json
  -> web/public/assets/

MAO-TLs repo (clone or Pages, pinned EXPECTED = 2.1.0)
  -> tools/fetch_mao.py                 version pin + drift audit (0.988)
```

## Runtime (web/src)

- `engine/types.ts` — IR/flow/save/asset types (mirrors tools output).
- `engine/text.ts` — projection: `\n` breaks, `\k` page breaks, F16
  whispers, F/S strip, W-timing strip, `[Rbase^reading]`/`[Rbase|reading]`
  ruby, HTML escaping. Same rules as MAO's `web_text` + `whisper_text`.
- `engine/router.ts` — flow: sequential spine + choice gotos (`play`
  overrides) + terminals (ends/chains) + flag effects. Bare ids and
  CATCH* never move flow (preload/voice sync). Detour-once visited set.
- `engine/save.ts` — progress as a FILE (JSON download/upload) + 8
  localStorage slots + separate autosave and quick-save keys. Round-trip
  tested.
- `engine/native-save.ts` — original-PC `.sav` parser (fixed offsets for
  script id, current line, speaker, choice buffers, timestamp). The UI
  maps the line/choices back to IR events.
- `engine/sys-save.ts` — `Sys.sav` global profile import: Region A read
  bitmaps (one per script slot), Region B CG/extra counters, Region C
  `u32` global flags (endings, unlocks). Slot meaning comes from
  `data/sys-slots.json` (static WA2.exe table extraction,
  `tools/build_sys_table.py`); the UI merges the profile into read state,
  endings and the flowchart without touching the run save.
- `ui/saves.ts` — quick save/load row, autosave load/export row, native
  import list (resolving native `.sav` positions across all translations
  in a multi-translation pack via lazy `<script>.json` fallback), JSON slots.
  Save previews use the reader's active event image or background at the saved position.
  No image data is stored in slots or backups.
- `ui/skin.ts` — looks up optional street (`T0000`), logo (`T0011`), menu
  highlight (`T0101`), frost (`sys_00000`), dialogue (`sys_00001`), dock
  (`sys_00010`), and slot (`sys_01010`) artwork through `engine/assets.ts`.
  Each image replaces its CSS fallback only after loading. Labels and controls
  stay in the DOM for every pack.
- `ui/reader.ts` — the bottom dock moves quick save and quick load into
  More on compact screens. Flowchart and Guide are available in More
  and on the title screen. Portrait phones show dialogue below the scene.
  The optional `wa2web.windowOpacity` preference controls the dialogue
  backing. Restoring an older backup preserves the local preference.
- `engine/assets.ts` — manifest lookup with null fallback (text-first
  placeholders when assets are missing).
- `engine/vtt.ts` — WebVTT parser for movie subtitles (two regions,
  cue sanitising); `ui/movie.ts` renders the full-stage player (HUD,
  CC toggle, missing-asset card).
- `ui/` — title, reader (dialogue/choices/stage/backlog), flowchart
  (scene-frame cards, progress + spoiler modes + verification badges),
  guide (endings, recommended order, key choices), saves, settings.
- `main.ts` — optional `?pack=<root>` loads `data/` and `assets/` from an
  external BYOA host (CORS required); see `docs/BYOA.md`.

## Static shell (web/public)

- `_headers` — static host cache/security rules (see `docs/RELEASE.md`).
- `favicon.svg` — the engine mark: six-fold snowflake in the interface
  aqua, gold record label at the spindle, deep-water tile. Hand-authored
  vector, 64x64 viewBox; `favicon.ico` (16/32/48) and the raster PWA
  icons (`apple-touch-icon.png` 180, `icon-192.png`, `icon-512.png`) are
  rendered from it. Original engine art — no game assets.
- `site.webmanifest` — install name/theme plus the icon set above.
- Vite copies these to `dist/`; `tools/pack_site.py` keeps the icon set
  and drops only `data/` + `assets/`.

## Key findings baked in (see docs/FLOW_GRAPH.md, docs/PARSING.md)

- 205 main + 49 special scenario files; 32 engine choices (5 recovered
  from mega-tokens); IC linear; CC 4 file-lines (Chiaki 23xx, Mari 24xx,
  common 25xx, Setsuna 20xx-tail); Coda splits at 3016 (Kazusa 39xx).
- Inline choices are attitude/affection picks with shared linear
  continuation (proven by 2004's decline-then-accept reversal scene);
  only the 12/24 router (bare gotos) and work/stay (CATCH-adjacent,
  `play: 2301`) move files.
- 43 suffixed files are NOT alternates. The IC `1008_020..1012_030` group
  are split scene chunks the bytecode chains unconditionally with `SLoad`
  (`router.CHUNK_CHAINS`), with replay/first-run extras gated *inside* them
  by `if GFlag[0]/[1]`; `3014_2`, `3014_3` and `1012_030_2` are `SCall`
  subroutines. `cfg.json` drives the order whenever it is present; the
  cfg-less fallback chains the chunks in the same order.
- Voice wiring: VOICE.PAK filenames are XOR-0xFF `{script}_{NNN}_{take}.OGG`
  where NNN is the .bnr voice index from `(4,138)` records (per
  scene-family namespace, split across main/ic paks); tools/build_voice.py
  maps records to events (data/voicemap.json) and the player auto-plays
  the clip (46k lines, ic-namespaced).
- Movie `mvNN` cues resolve to `mvNN0`/`mvNN1` file pairs (transcoded MP4);
  the player runs them full-stage with an optional WebVTT subtitle track
  next to each movie (`mvNN.vtt`, BYOA: converted from the MAO Movie
  Patcher `.ass` by `tools/extract_assets.py`).
- `.AMP` cues are image color-grade LUTs, not music: exact 256-entry RGB
  curves ship in data/luts.json and render via SVG feComponentTransfer
  (CSS fallback); BGM track selection is .bnr opcode (4,158), decoded by
  tools/build_bgm.py into a data/bgm.json timeline the player follows
  (`_A` intro then looped `_B`; file-less tracks sustain previous BGM).
- Sprites: grp-layer event art renders as a fullscreen overlay with .bnr
  fade timing (tools/decode_bnr.py); standing sprites are decoded from
  (4,154)/(4,155) + hides (4,156)/(4,157), keyed by character id with
  screen positions from the exe's 0x4be0bc table (data/sprites.json is
  build-copied reference data).
