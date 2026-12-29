// Core scenario IR types (mirror tools/parse_txt.py output + flow/ending data).

export type Layer = "bak" | "grp" | null;

export type ScenarioEvent =
  | { t: "say"; speaker: string; text: string; style?: "whisper"; tok?: number }
  | { t: "narrate"; text: string; style?: "whisper"; tok?: number }
  | { t: "latch"; name: string }
  | { t: "movie"; id: string; movieFlag?: number; movieFlagConf?: "high" | "hypothesis" }
  | { t: "image"; file: string; layer: Layer }
  | { t: "filter"; file: string }
  | { t: "bgm"; file: string }
  | { t: "anim"; file: string; layer: Layer }
  | { t: "layer"; layer: string }
  | { t: "choice"; options: ChoiceOption[] }
  | { t: "jump"; kind: string; targets: string[] };

export interface ChoiceOption {
  n: number;
  text: string;
  /** Engine-evidenced bare-id destination (option 1 = fall through). */
  goto: string | null;
}

export interface Scenario {
  script: string;
  tokens: number;
  events: ScenarioEvent[];
  warnings: string[];
}

export interface FlowOption {
  n: number;
  text: string;
  goto: string | null;
  /** Gameplay destination: script id, "END:<id>", or null = continue. */
  play?: string | null;
  effects?: Record<string, unknown>;
}

export interface FlowNode {
  id: string;
  engine: { script: string; event: number };
  options: FlowOption[];
  date: string | null;
  effects: Record<string, unknown>;
  gated: Record<string, string>;
  walkthrough: string | null;
  note?: string;
  status: "EXPERT_SOURCED" | "NEEDS_PLAYTEST" | "NEEDS_REVIEW";
}

export interface LinkSite {
  id: string;
  engine: { script: string; events: number[] };
  targets: string[];
  missing: string[];
  default: string | null;
  note?: string;
  status: "HINT" | "SWITCH" | "DEAD" | "BRIDGE";
}

export interface LinksData {
  version: number;
  counts?: Record<string, number>;
  links: LinkSite[];
}

/** One conditional hop of a fallback chain terminal, evaluated in order.
 * `g` is the engine global-var index (the cfg VM's `G[idx]`), `gflag` a
 * `GetGameFlag` slot; the first branch whose value equals `eq` wins. */
export interface TerminalBranch {
  g?: number;
  gflag?: number;
  /** Equivalent curated choice flag when the run has no native G value. */
  fallbackFlag?: string;
  eq: number;
  to: string;
}

export type TerminalAction =
  | { action: "end"; ending: string | null }
  | { action: "chain"; to?: string | null; branches?: TerminalBranch[] };

export type TerminalRecord = TerminalAction & {
  guess?: string;
  note?: string;
  status?: string;
};

export interface TerminalsData {
  version: number;
  terminals: Record<string, TerminalRecord>;
}

export interface FlowData {
  version: number;
  counts?: Record<string, number>;
  nodes: FlowNode[];
}

export interface Ending {
  id: string;
  chapter: string;
  name: string;
  files?: string[];
  choices?: number;
  unlock: string;
  epilogue?: boolean;
  gates?: string;
  status: string;
}

export interface Position {
  script: string;
  event: number;
}

/** BGM cue table (built by tools/build_bgm.py from .bnr opcodes (4,158) play,
 * (4,159) stop, (4,161) volume).
 * Cues are timeline data: latest cue at/before the event wins; `stop`
 * silences; volume-only cues (`vol` without `track`/`stop`) scale the active
 * BGM (`0..255`, default `255`); files with no cue inherit prior BGM. `missing`
 * tracks have no file in BGM.PAKs (player sustains previous BGM, never silence). */
export interface BgmCue {
  ev: number;
  track?: number;
  stop?: boolean;
  fade?: number | null;
  /** Optional v2 projection of a positive native 60 Hz fade duration. */
  fadeMs?: number;
  vol?: number;
  missing?: boolean;
}

export interface BgmData {
  version: number;
  cues: Record<string, BgmCue[]>;
}

/** Parsed Leaf INAS sprite animation (manifest.animations). */
export interface InasAnimation {
  rate: number;
  textures: string[];
  /** frames[frameIdx][pieceIdx] = [texIdx, sx, sy, w, h, x, y] */
  frames: number[][][];
  /** clips[clipIdx][stepIdx] = [op, arg, dur] (0=end, 1=frame, 2=loopStart, 3=loopEnd) */
  clips: number[][][];
}

/** Per-line voice map (built by tools/build_voice.py from .bnr (4,138)).
 * Keys are event indices; values are exact archive line keys (v2:
 * "1008_0199" / "ic/1002_0000", resolved via the family-base chain) or
 * legacy bare NNN numbers (runtime tok fallback). Events without an
 * entry are unvoiced. */
export interface VoiceMapData {
  version: number;
  map: Record<string, Record<string, string | number>>;
  /** Event -> engine character slot from the same (4,138) record. Used by
   * the EroMode voice filter (slots 1..5 are the five heroines). Missing
   * events are unfiltered, never guessed. */
  chars?: Record<string, Record<string, number>>;
  /** Optional per-line native voice attenuation (`0..255` from (4,138) arg1
   * when != default `256`). */
  vols?: Record<string, Record<string, number>>;
}

/** Display-name overrides (tools/build_voice.py from the MAO manuscript):
 * JP speaker labels -> EN names, keyed by event index. */
export interface SpeakersData {
  version: number;
  speakers: Record<string, Record<string, string>>;
}

/** Per-event presentation records (built by tools/decode_bnr.py).
 * Only `conf: "high"` records drive playback; anything weaker is
 * documented hypothesis the player deliberately ignores. */
export interface BnrRec {
  ev: number;
  se?: number[];
  /** Ambient channel cue (4,165): SE id, channel 0-15 (valid 6-push
   * shapes use 0-6), volume 0-255, loop flag. */
  amb?: { se: number; ch: number; vol: number; loop: boolean; fadeMs?: number };
  /** Silent channel preparation and subsequent start (4,165 modes 1 and 2). */
  ambPrepare?: { se: number; ch: number; vol: number; loop: boolean };
  ambStart?: { ch: number; vol: number; loop: boolean; fadeMs?: number };
  /** Ambient channel end (4,166) [ch, V]: positive V fades to silence. */
  ambStop?: number;
  /** Optional duration paired with the legacy numeric ambStop channel field. */
  ambStopFadeMs?: number;
  /** Ambient channel volume change (4,167) [ch, vol, fadeFrames]. */
  ambVol?: { ch: number; vol: number; fadeMs?: number };
  /** Ambient channel wait (4,168) [ch, uninterruptible]: block until channel finishes. */
  ambWait?: number;
  ambWaitUninterruptible?: boolean;
  /** Inline BGM cue ((4,158)/(4,159)/(4,161)) in BNR statement order for
   * sequenced inter-event transitions. */
  bgm?: {
    track?: number;
    stop?: boolean;
    fade?: number | null;
    fadeMs?: number;
    vol?: number;
  };
  /** Native scene colour transition in 60 Hz logic frames; null return means hold. */
  colour?: { frames: number; returnFrames: number | null; rgb: number[] };
  /** Image chroma setting (0..256): selector 0 = both, 1 = background, 2 = character. */
  chroma?: { value: number; selector: number };
  /** Screen/layer .AMP palette effect (4,172) [stem, selector 0/1/2]. */
  effct?: { file: string; selector: number };
  /** Explicit SetTimeMode (4,170) time-of-day lighting (0..3). */
  tod?: number;
  /** Experimental camera hint (`conf: "hypothesis"` only; does not drive playback). */
  cam?: { zoom: number; dur: number };
  fadeMs?: number;
  /** Backdrop transition effect (11..14 zoom, 16..19 slide, >=128 mask wipe). */
  effect?: number;
  /** Mask transition mode (0..3) when effect >= 128. */
  maskMode?: number;
  /** Dynamic 60 Hz background camera S(210), Z(211), R(212). */
  bgCam?:
    | { kind: "pan"; x: number; y: number; frames: number; easing: number }
    | { kind: "zoom"; scaleX: number; scaleY: number; frames: number; easing: number; px: number; py: number }
    | { kind: "rot"; angle: number; frames: number; easing: number; px: number; py: number };
  /** Dynamic camera wait barrier WSZ (4,213). */
  bgCamWait?: boolean;
  /** Dynamic camera pause/stop StopSZR (4,214). */
  bgCamStop?: { paused: boolean; frames: number };
  /** Extended multi-channel voice ops VX(139)/VW(140)/VS(141)/VXV(235). */
  vx?: { ch: number; sp: number; key: string; vol: number; loop: boolean };
  vw?: { ch: number; interruptible: boolean };
  vs?: { ch: number; fadeMs?: number };
  vxv?: { ch: number; vol: number; fadeMs?: number };
  /** Standing sprite show (4,154)/(4,155): prefix id + full filename
   * stem ("kaz001101"), resolved char\{prefix}{base+face:06d}. */
  /** Standing sprite show (4,154)/(4,155): prefix id + full filename
   * stem + screen position index (exe table 0x4be0bc; null = unknown
   * form, render centred). Slot records are keyed by character id. */
  spr?: { id: number; stem: string; pos?: number | null };
  /** Optional style for newer decoded timelines; absent in legacy data. */
  sprStyle?: { layer: number; alpha: number };
  /** Optional show transition; duration is converted from LSCR's 60 Hz ticks. */
  sprTransition?: { effect: number; durationMs: number };
  /** Dedicated (4,156)/(4,157) sprite hide operation, keyed by character id. */
  sprHide?: number;
  /** Optional (4,156) retirement transition; absent in legacy generated data. */
  sprHideTransition?: { effect: number; durationMs: number };
  /** Backdrop show/clear wipes all standing sprites (exe 0x4167e0 -> 0x402680). */
  sprClear?: boolean;
  /** Backdrop/event-art cue: filename stems (prefix resolved at lookup). */
  layer?: "bak" | "grp";
  stems?: string[];
  /** Extended image command (4,225..227) camera values. `x`/`y` pan the
   * source image; scale is relative to the 1280x720 frame and angle is in
   * degrees. Absent for legacy BNR and values that retain prior camera state. */
  bgTransform?: { x: number; y: number; scaleX: number; scaleY: number; angle: number };
  /** Extended (4,225..227) arg 10 == 0 runs asynchronously (only yields until
   * image load completes rather than blocking for the dissolve duration). */
  bgAsync?: boolean;
  /** Version 1 image transition duration in native frames (version 2 uses fadeMs). */
  fade?: number | null;
  /** Stage clear (engine wipe to black, X=0 Y=0 -> B00000{tod}.tga): barrier for older cues. */
  clear?: boolean;
  /** Background reuse (X=-2 Y=0, WA2.exe 0x4168f1): keeps current backdrop
   * intact while applying sprite-clear / fade / scope=0 weather stop. */
  bgReuse?: boolean;
  /** Weather start/replace (4,173)/(4,229) or partial change (4,174)/(4,230):
   * mode 0/1/3/4/6, pixel speeds and count. Decoded from the VM argument
   * shape; renderer maps modes to particles. */
  weather?: {
    mode?: number;
    sx?: number;
    sy?: number;
    count?: number;
    turb?: number;
    flag2?: number;
    index?: number;
  };
  /** Weather stop (4,175). */
  weatherStop?: boolean;
  /** Screen shake (4,150)/(4,231) [type, strength, frames, ...]; stop (4,151). */
  shake?: {
    type: number;
    strength: number;
    frames: number;
    direction?: number;
    speed?: number;
    scope?: number;
    wait?: boolean;
  };
  shakeStop?: boolean;
  /** Calendar stamp (4,203) [year, month, day, weekday]. */
  cal?: { year: number; month: number; day: number; dow: number; mode?: number; display?: boolean };
  /** BMP overlay layer (4,176) and animated BMP (4,177). */
  bmp?: { id: number; file: string; folder?: string; z: number; independent?: boolean };
  bmpAnime?: { id: number; file: string; folder?: string; z: number; independent?: boolean };
  /** BMP release (4,180) [id]. */
  bmpRelease?: number;
  /** BMP opacity/fade (4,185) [id, mode, alpha 0-255, frames]. Mode 3/4 are
   * additive (screen blend); mode 6 is a mask the web layer approximates. */
  bmpAlpha?: { id: number; mode?: number; alpha: number; frames: number };
  /** BMP position (4,188) [id, x, y]. */
  bmpMove?: { id: number; x: number; y: number };
  /** BMP rectangle (4,190) [id, x, y, w, h]. */
  bmpRect?: { id: number; x: number; y: number; w: number; h: number };
  /** BMP zoom (4,191) [id, pivotX, pivotY, scale]. */
  bmpScale?: { id: number; x: number; y: number; scale: number };
  /** Engine wait (4,194)/(4,236) [frames,rel,uninterruptible,readable]. */
  wait?: number;
  /** Wait at a caller's bare jump before drawing the called scene. */
  beforeCall?: boolean;
  waitRelative?: boolean;
  waitReadable?: boolean;
  /** True when (4,194)/(4,236) arg 2 is non-zero (skip does not bypass this wait). */
  waitUninterruptible?: boolean;
  /** Blocking key-wait K (4,135). */
  waitKey?: boolean;
  /** Demo mode SetDemoMode (4,136). */
  demoMode?: { mode: number; ticks: number };
  /** NovelMode (4,220) [flag], NB/NBR (4,233)/(4,234), and EroMode (4,221) [flag] state. */
  novel?: boolean;
  novelHide?: { hide: boolean; frames: number; wait?: boolean };
  ero?: boolean;
  conf: "high" | "hypothesis";
}

export interface BnrData {
  version: number;
  recs: Record<string, BnrRec[]>;
}

/** Speaker -> standing-sprite filename prefix (superseded: sprite
 * identity is now decoded from .bnr (4,154)/(4,155) recs; data/sprites.json
 * remains only as build-copied reference data). */
export interface SpriteData {
  version: number;
  speakers: Record<string, { prefix: string }>;
}

export type CfgExpr =
  | number
  | { t: "G"; idx: number }
  | { t: "L"; idx: number; off?: CfgExpr }
  | { t: "Lbase"; idx: number }
  | { t: "gflag"; id: CfgExpr }
  | { t: "replay" }
  | { t: "un"; op: string; x: CfgExpr }
  | { t: "bin"; op: string; l: CfgExpr; r: CfgExpr }
  | { t: "tok"; tok: number }
  | { t: "call"; id: number; args: CfgExpr[] };

export interface CfgChoiceOption {
  n: number;
  tok?: number;
  flagId: CfgExpr;
  cmp: CfgExpr;
  showWhenLocked: boolean;
}

export type CfgOp =
  | { t: "play"; from: number; to: number }
  | { t: "setG"; idx: number; op: string; val: CfgExpr }
  | { t: "setL"; idx: number; op: string; val: CfgExpr }
  | { t: "setGFlag"; id: CfgExpr; val: CfgExpr }
  | { t: "if"; branches: { cond: CfgExpr | null; ops: CfgOp[] }[] }
  | { t: "choice"; ev: number; nodeIdx: number; into?: { t: "L"; idx: number } | null; options: CfgChoiceOption[] }
  | { t: "sload"; script: string; entry: number }
  | { t: "scall"; script: string; entry: number }
  /** Same-script `call` to a helper entry point (4,2). The helpers are
   * engine timer/BMP utilities at entry ids >= 9000; the CFG VM treats
   * this as a no-op, like the original helper's return. */
  | { t: "call"; entry: number }
  | { t: "ret" }
  | { t: "gotitle" };

export interface CfgVarDef {
  idx: number;
  name: string;
  init: number;
}

export interface CfgData {
  version: number;
  vars: CfgVarDef[];
  scripts: Record<string, Record<string, CfgOp[]>>;
}

export interface CfgStackFrame {
  path: number[];
  idx: number;
}

export interface CfgCallFrame {
  script: string;
  entry: string;
  l: number[];
  pcStack: CfgStackFrame[];
  event: number;
  executedRanges: [number, number][];
  spanEnd?: number;
}

export interface CfgRuntimeState {
  script: string;
  entry: string;
  l: number[];
  pcStack: CfgStackFrame[];
  callStack: CfgCallFrame[];
  executedRanges: [number, number][];
  spanEnd?: number;
}

export interface Flags {
  aff: Record<string, number>;
  set: Record<string, boolean>;
  g?: number[];
  gflags?: Record<string, number>;
  cfg?: CfgRuntimeState;
}

/** Metadata for a save imported from the original PC build. The native
 * file is not stored; only the display/position fields needed by the port. */
export interface NativeSaveMeta {
  file?: string;
  script: string;
  route?: string;
  preview?: string;
  speaker?: string;
  options?: string[];
  timestamp?: string;
  playtime?: number;
  version?: number;
  /** More than one scenario line normalized to the same text. */
  ambiguous?: boolean;
  confidence?: "exact" | "fuzzy" | "choice";
  /** 1-based candidate index when a native line is ambiguous. */
  candidate?: number;
  candidateCount?: number;
  /** Exact bytecode program counter from the PC save (0x1c18c). */
  scriptPos?: number;
  /** `exact` = ScriptPos resolved through the .bnr label anchors;
   * `fuzzy`/`choice` = text matching fallback. */
  anchor?: "exact" | "fuzzy" | "choice";
}

/** Engine-side slot map for the native PC global save (`Sys.sav`), emitted by
 * tools/build_sys_table.py from WA2.exe's static .data tables (see
 * docs/PARSING.md). Committed functional metadata only: script ids, numeric
 * flag slots and CG ids — never game text. */
export interface SysSlotsTable {
  version: number;
  /** Present when the Extras replay mapping was checked against the native switch. */
  sceneReplayVersion?: number;
  source?: Record<string, string>;
  sysSav?: {
    size?: number;
    regions?: {
      A?: {
        start: number;
        end: number;
        slotBytes?: number;
        slotBits?: number;
        slotCount?: number;
        format?: string;
        excludedSlots?: number[];
      };
      B?: { start: number; end: number; format?: string };
      C?: { start: number; end: number; format?: string };
    };
  };
  /** 185 script ids: index i is the Region A read-bitmap slot. */
  scripts: string[];
  /** 23 choice scripts in the engine's choice order (== flow.json order). */
  choiceTable: { scriptIds: string[]; base: number; stride: number; format?: string };
  /** 168 gallery rows x 10 u32 CG ids (`part * 1_000_000 + cgId`). */
  cgRows: number[][];
  /** Region C flag slot (string key) -> endings.json id. */
  endingSlots: Record<string, string>;
  /** Per-slot decode confidence: only `high` may auto-unlock an ending. */
  endingSlotsConfidence: Record<string, "high" | "hypothesis" | "reserved">;
  gateSlots: Record<string, number>;
  gflagAliasSlots?: number[];
  /** H-scene replay entries (numeric ids + script ids only): cgId, the
   * chapter 0/1/2, the scenario script to load, and the Region C unlock
   * flag. Extracted/peer-verified functional metadata, never game text. */
  sceneSlots?: { replay: number; cg: number; chapter: number; script: string; flag: number }[];
  openItems?: string[];
}

/** Native PC save -> IR event anchors (tools/build_native_pos.py). Each
 * entry is a `.bnr` line-label statement offset and the IR event it owns.
 * Used to resolve the save's exact `ScriptPos` without text matching. */
export interface NativePosData {
  version: number;
  /** script -> ascending [byteOffset, eventIndex] pairs. */
  anchors: Record<string, [number, number][]>;
}

/** BYOA timed captions for audio clips (voice/SE/drama). Keyed by the
 * manifest voice key (`1008_0199`, `ic/1002_0000`) or the numeric SE id. */
export interface CaptionCue {
  begin: number; // ms, inclusive
  end: number; // ms, exclusive
  text: string;
}
export interface CaptionData {
  version: number;
  voice?: Record<string, CaptionCue[]>;
  se?: Record<string, CaptionCue[]>;
}

/** Global progress imported from `Sys.sav`, kept apart from a run save: it
 * accumulates read lines, visited scripts, endings and unlock bands across
 * every playthrough and every imported system save. */
export interface SysProfile {
  version: 1;
  /** Original file name of the last imported system save. */
  fileName?: string;
  importedAt: string;
  /** Read message lines as `script:event` keys (sequential say/narrate
   * index within the scenario, never a raw token id). */
  readKeys: string[];
  /** Scripts with at least one read line. */
  visited: string[];
  /** Ending ids from `high`-confidence Region C slots only. */
  endings: string[];
  /** Flow node id -> 1-based option numbers ever seen (choice bitmasks). */
  seenPicks: Record<string, number[]>;
  /** Region B CG ids (`part * 1_000_000 + cgId`) unlocked in the gallery. */
  cg: number[];
  /** Music track ids (`slot - 100`). */
  music: number[];
  /** Movie ids (`slot - 200`). Game flag 200 confirms movie 0 in legacy profiles. */
  movies: number[];
  /** Ero-scene flag ids (`slot - 300`), plus the prologue scene at slot 80. */
  ero: number[];
  /** Named gate flags (see `GATE_NAMES` in engine/sys-save.ts). */
  gates: Record<string, number>;
  /** Nonzero Region C slots `0..899` (GetGameFlag / SetGameFlag). */
  gameFlags?: Record<string, number>;
}

export interface SaveData {
  version: 1;
  name: string;
  updatedAt: string;
  position: Position;
  flags: Flags;
  picks: Record<string, number>; // flow node id -> chosen option n
  visited: string[]; // script ids
  endings: string[];
  /** `at` lets the backlog replay the line's voice clip; absent on legacy
   * saves and on lines without a voiced event. */
  log: { speaker: string; text: string; at?: { script: string; event: number } }[];
  lastLogged?: string; // position key of the last logged line
  /** Last BGM cue state for mid-scene restore: engine track number, or
   * null after an explicit stop. Absent in legacy saves. */
  bgm?: { track: number; vol?: number } | null;
  /** Present on saves imported from the PC build. */
  native?: NativeSaveMeta;
  /** Alternative translation this run was started with (pack id). Display
   * metadata only: event anchors are translation-independent. */
  translation?: string;
}

/** Browser-wide user preferences persisted under `wa2web.*` keys. */
export const UI_LANG_IDS = ["en", "ja", "zh-CN"] as const;
export type UiLang = (typeof UI_LANG_IDS)[number];

/** Narrow an unknown persisted/imported value to a shipped UI language. */
export function isUiLang(v: unknown): v is UiLang {
  return typeof v === "string" && (UI_LANG_IDS as readonly string[]).includes(v);
}

export interface StoredSettings {
  spoiler: boolean;
  fontSize: number;
  /** Dialogue backing only. Missing in older backups, which leave it alone. */
  windowOpacity?: number;
  textSpeed: number; // chars/sec, 0 = instant
  autoDelay: number; // ms, 0 = off
  voiceVol: number; // 0..1
  seVol: number; // 0..1; engine default se_vol = 195/255
  bgmVol: number; // 0..1
  /** Native master volume (`all_vol`, default 195/255). Multiplies all mix buses. */
  allVol: number; // 0..1
  /** Preferred movie encode suffix (`0` = high `mvNN0`, `1` = low `mvNN1`, `2` = medium `mvNN2`). */
  movieQuality: 0 | 1 | 2;
  /** Original `ero_voice`: play non-heroine voices during EroMode scenes. */
  eroVoice: boolean;
  skipRead: boolean; // true: Ctrl skips only already-read lines
  dev: boolean; // dev mode: scene-jump buttons in the flowchart
  unlockAllChoices: boolean; // bypass choice flag locks (e.g. Chiaki True)
  /** Flowchart: unreached scene cards show a black plate instead of a
   * blurred still (default on = no visual spoilers at all). */
  hideUnrevealed: boolean;
  /** Active alternative translation id ("" = pack default). */
  translation: string;
  /** Whether the player has already answered the first-run translation picker. */
  translationPicked: boolean;
  /** Movie subtitle toggle (`wa2web.cc`, default on). */
  cc: boolean;
  /** Interface / UI language (`wa2web.uiLang`, default "en"). */
  uiLang: UiLang;
}

/** Complete portable backup of all browser data for transfer across browsers
 * and devices: autosave, quick save, all manual slots, global profile,
 * skip-read line history, imported PC saves, and all settings. */
export interface FullBackupData {
  kind: "wa2web-backup";
  version: 1;
  exportedAt: string;
  /** Informational metadata about where the backup came from; restores
   * always target the active namespace so backups travel across packs/hosts. */
  source?: {
    namespace: string;
    demo?: boolean;
  };
  autosave: SaveData | null;
  quicksave: SaveData | null;
  slots: (SaveData | null)[];
  profile: SysProfile | null;
  readKeys: string[];
  nativeImports: SaveData[];
  settings: StoredSettings;
  /** Transient, runtime only: true when `wa2web.uiLang` was explicitly stored
   * or carried by the source JSON; false when absent at export time. Stripped
   * by `serializeBackup`. */
  uiLangKnown?: boolean;
}
