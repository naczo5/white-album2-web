"""Build per-line voice map from .bnr voice records (static, no game run).

Voice clips are addressed by the .bnr voice index NNN from (4,138)
records `[2,256,0,0,NNN]`. Proven anchor chain (static analysis + 100%
corpus verification, see docs/PARSING.md):

  (4,138)[slot,256,0,0,NNN] -> next (4,131) statement carrying (3,X)
  where X == the JP comma-token of the voiced line (41464/41464 exact
  across the corpus; the (3,X) values are JP script.pak coordinates even
  in the MAO en.pak builds, which rebuild .bnr but keep the anchors).

With --jp (JP script.pak) + --mao (MAO script-data clone) + --voice-dir
(installed VOICE.PAK / IC/VOICE.PAK), the tool resolves each anchor
exactly:

  NNN -> (3,X) -> JP say/narrate line (tok X, 100% exact)
      -> MAO line (jp-normalized text containment + ordinal gap fill)
      -> EN IR event (fetch_mao normalization containment, monotonic)
      -> voice file key from the LAC names (family-base chain for
         variant scripts: 2031_3's clips live under base 2031).

Output (version 2): {"version": 2, "map": {script: {ev: key}}} where key
is a voice-archive line key ("1008_0199" or "ic/1002_0000") — the exact
manifest key the runtime should play. Also emits speakers.json beside it
when --mao is given: {"version": 1, "speakers": {script: {ev: name}}}
mapping JP-speaker say events to the manuscript's speakerEn (works even
where the official patch leaves line text in Japanese). Fallbacks (each
degrades one hop, never guesses louder):

  - scripts whose JP txt is absent from script.pak (special-disc
    variants) keep the fractional statement-position assignment but get
    resolved keys (fixes their previously silent lookup);
  - without --voice-dir, values fall back to bare NNN numbers (runtime
    tok fallback semantics);
  - without --mao/--jp, v1 fractional numeric output entirely.

Usage: python3 build_voice.py MAIN_EN_PAK [SPECIAL_EN_PAK] OUT_JSON
       --ir IR_DIR [--jp SCRIPT_PAK] [--mao MAO_SCRIPT_DATA_DIR]
       [--voice-dir GAME_DIR]
"""

from __future__ import annotations

import json
import os
import re
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import bnr_anchor  # noqa: E402
import kcap  # noqa: E402
import lzss  # noqa: E402
import parse_txt  # noqa: E402
from extract_assets import decode_lac_name  # noqa: E402
from proto_bgm import iter_statements, load_bnr, load_txt, s32  # noqa: E402

# ---------------------------------------------------------------------------
# Proven anchor extraction
# ---------------------------------------------------------------------------


_ANCHOR_PRIMARY = (131, 144)


def _anchor_stmt_tok(stmts: list, idx: int) -> int | None:
    """First (3,X) sync token for a (4,138) voice statement within 14 statements.

    Stops at the next (4,138) so an unanchored statement never borrows a later
    line's token. Prefers primary display/break waits (4,131)/(4,144) and falls
    back to inline text append (4,130) (e.g. concert interjections in 1008).
    """
    fallback: int | None = None
    for j in range(idx + 1, min(idx + 15, len(stmts))):
        ops2 = stmts[j][3]
        if any(o == 4 and a == 138 for o, a in ops2):
            break
        xs = [a for o, a in ops2 if o == 3]
        if not xs:
            continue
        if any(o == 4 and a in _ANCHOR_PRIMARY for o, a in ops2):
            return xs[0]
        if fallback is None and any(o == 4 and a == 130 for o, a in ops2):
            fallback = xs[0]
    return fallback


def _vv_pushes_before_call(body: list[int]) -> list[int] | None:
    """Extract the 5 integer arguments [chr, vol, loop, ch, nnn] pushed for (4,138)."""
    from decode_bnr import _eval_stmt_body
    # Evaluate words strictly up to (4,138) so trailing ops (e.g. WaitTimer in
    # 1008) cannot append extra stack entries, while compound leading ops take
    # the last 5 args pushed directly for VV.
    i = 0
    end = len(body)
    while i < len(body):
        w = body[i]
        if w == 0 and i + 1 < len(body):
            sub = body[i + 1]
            width = 4 if sub == 2 else 6 if sub == 5 else (4 + 2 * body[i + 2] if sub == 7 and i + 2 < len(body) else (3 if sub in (3, 6, 12) else 2))
            i += width
        elif w == 5 and i + 2 < len(body) and body[i + 1] in (3, 4):
            i += 3
        elif w in (2, 3, 4, 6) and i + 1 < len(body):
            if w == 4 and body[i + 1] == 138:
                end = i + 2
                break
            i += 2
        else:
            i += 1
    stack, _ops, _tainted = _eval_stmt_body(body[:end])
    ints = [int(v) for v in stack if isinstance(v, int)]
    if len(ints) >= 5:
        return ints[-5:]
    return None


def _all_vv_records(payload: bytes) -> list[tuple[int, int, int, int]]:
    """Return [(stmt_idx, chr, vol, nnn), ...] for every (4,138) statement."""
    from decode_bnr import _stmt_bodies
    stmts = list(iter_statements(payload))
    bodies = _stmt_bodies(payload)
    out: list[tuple[int, int, int, int]] = []
    for idx, _off, pushes, ops, _raw, _fl in stmts:
        if not any(o == 4 and a == 138 for o, a in ops):
            continue
        body = bodies[idx] if idx < len(bodies) else None
        vv = _vv_pushes_before_call(body) if body is not None else None
        if vv is None and len(pushes) >= 5:
            vv = [s32(x) for x in pushes[:5]]
        if vv is not None:
            out.append((idx, vv[0], vv[1], vv[4]))
    return out


def voice_anchors(data: bytes, script: str) -> list[int]:
    """Every (4,138) NNN whose voice precedes (4,131)/(4,144)/(4,130) + `(3,X)`."""
    payload, _ = load_bnr(data, script)
    stmts = list(iter_statements(payload))
    out = []
    for idx, _chr, _vol, nnn in _all_vv_records(payload):
        if _anchor_stmt_tok(stmts, idx) is not None:
            out.append(nnn)
    return out


def chars_from_payload(payload: bytes, next_ev: list[int]) -> dict[str, int]:
    """Event -> character slot from `(4,138)` [chr,vol,0,0,NNN] records.

    Uses the same exact `(3,X)` anchor as the voice map; the event index is
    the JP-spine IR event. Unknown/unresolvable records are skipped (the
    runtime then treats the voice as unfiltered, never as a guess).
    """
    stmts = list(iter_statements(payload))
    out: dict[str, int] = {}
    for idx, ch, _vol, _nnn in _all_vv_records(payload):
        x = _anchor_stmt_tok(stmts, idx)
        if x is not None and 0 <= x < len(next_ev):
            out[str(next_ev[x])] = ch
    return out


def voice_chars_exact(data: bytes, script: str,
                      jp_data: bytes | None) -> dict[str, int]:
    payload, _ = load_bnr(data, script)
    txt: bytes | None = None
    if jp_data is not None:
        try:
            txt = _jp_txt(jp_data, script)
        except KeyError:
            txt = None
    if txt is None:
        try:
            txt = _jp_txt(data, script)
        except KeyError:
            return {}
    events = bnr_anchor.jp_spine_events(txt)
    return chars_from_payload(payload, bnr_anchor.next_event_map(events))


def anchor_toks(data: bytes, script: str) -> list[int | None]:
    """The (3,X) JP token of each (4,138) voice record (same order)."""
    payload, _ = load_bnr(data, script)
    stmts = list(iter_statements(payload))
    return [_anchor_stmt_tok(stmts, idx) for idx, _c, _v, _n in _all_vv_records(payload)]


def voice_vols(data: bytes, script: str) -> list[int]:
    """The (4,138) arg1 per-line volume (0..256) in record order."""
    payload, _ = load_bnr(data, script)
    return [vol for _idx, _c, vol, _n in _all_vv_records(payload)]


# ---------------------------------------------------------------------------
# Legacy fractional assignment (fallback; pure; test-pinned)
# ---------------------------------------------------------------------------


def voice_records_legacy(data: bytes, script: str, jp_data: bytes | None = None):
    """(stmt_idx, n_stmts, nnn, is_dialog) for every (4,138) record."""
    payload, _ = load_bnr(data, script)
    stmts = list(iter_statements(payload))
    n = len(stmts)
    jt = None
    if jp_data is not None:
        try:
            jt = jp_tokens(jp_data, script)
        except KeyError:
            jt = None
    out = []
    for idx, _chr, _vol, nnn in _all_vv_records(payload):
        is_dialog = None
        if jt is not None:
            xs = []
            for j in range(max(0, idx - 8), min(n, idx + 9)):
                xs += [a for o, a in stmts[j][3] if o == 3]
            is_dialog = any(
                0 <= x < len(jt) and jt[x].strip().startswith(('"', "「"))
                for x in xs)
        out.append((idx, n, nnn, is_dialog))
    return out


def jp_tokens(jp_data: bytes, script: str) -> list[str]:
    for e in kcap.read_index(jp_data):
        if not e.is_folder and e.name == script + ".txt":
            s, e2 = kcap.data_range(e)
            blob = jp_data[s:e2]
            if e.is_compressed:
                orig, lz = lzss.split_datahdr(blob)
                blob = lzss.decompress(lz, orig)
            return parse_txt.split_tokens(blob)
    raise KeyError(script + ".txt")


def _jp_txt(jp_data: bytes, script: str) -> bytes:
    for e in kcap.read_index(jp_data):
        if not e.is_folder and e.name == script + ".txt":
            s, e2 = kcap.data_range(e)
            blob = jp_data[s:e2]
            if e.is_compressed:
                orig, lz = lzss.split_datahdr(blob)
                blob = lzss.decompress(lz, orig)
            return blob
    raise KeyError(script + ".txt")


def assign_nnn(fracs: list[tuple[float, int, bool | None]],
               voiced: list[tuple[int, str]], m: int) -> dict[int, int]:
    """Monotonic greedy: records in statement order take the nearest
    still-unassigned voiced event. Kind affinity first: a dialogue-shaped
    record prefers say events (narration-shaped prefers narrate) with a
    2%-of-file distance penalty for mismatches, so voiced thoughts still
    map when nothing else is near. Pure; tested."""
    penalty = max(1, m // 50)
    used: set[int] = set()
    rows: dict[int, int] = {}
    for frac, nnn, is_dialog in fracs:
        target = frac * m
        want = "say" if is_dialog else ("narrate" if is_dialog is False else None)
        best: int | None = None
        best_key = None
        for ev, kind in voiced:
            if ev in used:
                continue
            key = (abs(ev - target) + (0 if want is None or kind == want else penalty), ev)
            if best_key is None or key < best_key:
                best_key = key
                best = ev
        # monotonicity: never assign behind the previous assignment
        if best is None:
            continue
        if rows:
            prev_max = max(rows)
            if best < prev_max:
                later = [ev for ev, _k in voiced
                         if ev not in used and ev >= prev_max]
                if not later:
                    continue
                best = min(later, key=lambda ev: (abs(ev - target), ev))
        used.add(best)
        rows[best] = nnn
    return rows


# ---------------------------------------------------------------------------
# Exact chain: JP line -> MAO line -> EN event
# ---------------------------------------------------------------------------

_JP_KEEP = re.compile(r"[^\u4e00-\u9fff\u3041-\u3096\u30a1-\u30fa"
                      r"\u30fc-\u30fc\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]+")
_RUBY = re.compile(r"<R([^<>|]+)\|[^<>]*>")
_JP = re.compile(r"[\u3040-\u30ff\u4e00-\u9fff]")


def jp_norm(s: str) -> str:
    """Ruby-aware JP normalization: keep kana/kanji/full-width alnum only.

    Engine JP lines carry <R surface|reading> ruby; the manuscript (MAO
    japanese) keeps the surface only, so readings must be dropped before
    containment comparison.
    """
    return _JP_KEEP.sub("", _RUBY.sub(r"\1", s or ""))


def _norm_en(s: str) -> str:
    from fetch_mao import norm  # deferred: keeps import optional
    return norm(s or "")


def match_jp_to_mao(jp_texts: list[str], mao_jp: list[str],
                    window: int = 40) -> dict[int, int]:
    """Map JP line ordinal -> MAO line ordinal by normalized containment.

    Monotonic windowed matcher (JP fragment contained in the manuscript
    row or vice versa), then linear gap-fill between matched pairs whose
    ordinal deltas agree (handles engine ellipsis rows and merged/split
    manuscript rows). Short lines (<= 3 chars) match only locally/exact so
    character-name beats like '麻理' never jump 25+ lines into narration.
    Pure; tested.
    """
    o2j: dict[int, int] = {}
    cur = 0
    for o, text in enumerate(jp_texts):
        nj = jp_norm(text)
        if not nj:
            continue
        hit = None
        short = len(nj) <= 3
        w = min(8, window) if short else window
        if short:
            # Exact row first. A short beat ('ん', '保護者') is routinely a
            # substring of the previous speaker's row (cur), so testing
            # containment and equality in one pass let the neighbour's row
            # win and put it on the wrong speaker. Containment is only the
            # fallback for rows that really merged the beat in.
            for j in range(cur, min(cur + w, len(mao_jp))):
                if nj == mao_jp[j]:
                    hit = j
                    break
            if hit is None:
                for j in range(cur, min(cur + 2, len(mao_jp))):
                    if nj in mao_jp[j]:
                        hit = j
                        break
        else:
            for j in range(cur, min(cur + w, len(mao_jp))):
                mj = mao_jp[j]
                if nj in mj:
                    hit = j
                    break
                if mj and mj in nj and len(mj) >= 6:
                    hit = j
                    break
        if hit is not None:
            o2j[o] = hit
            cur = hit
    _fill_runs(o2j, len(jp_texts), len(mao_jp))
    return o2j


def match_jp_to_mao_parts(jp_texts: list[str], parts_jp: list[list[str]],
                          window: int = 40) -> dict[int, tuple[int, int]]:
    """Map JP line ordinal -> (part_idx, line_idx) across interleaved MAO parts.

    MAO splits long scripts into base + _2, _3, ... whose blocks are often
    interleaved or reordered relative to the single JP script. Instead of
    monotonically consuming a concatenated list, discover strong monotonic
    anchors per part, slice `jp_texts` at part transitions, and align each
    slice independently with `match_jp_to_mao`. Falls back directly to part 0
    when part 0 alone covers >=95% of non-empty lines (e.g. duplicate 3901_2).
    """
    n = len(jp_texts)
    if not n or not parts_jp:
        return {}
    if len(parts_jp) == 1:
        o2j = match_jp_to_mao(jp_texts, parts_jp[0], window=window)
        return {o: (0, j) for o, j in o2j.items()}

    jp_norms = [jp_norm(t) for t in jp_texts]
    nonempty = sum(1 for dn in jp_norms if dn)
    o2j0 = match_jp_to_mao(jp_texts, parts_jp[0], window=window)
    if nonempty and sum(1 for o in o2j0 if jp_norms[o]) >= 0.95 * nonempty:
        return {o: (0, j) for o, j in o2j0.items()}

    disp_by_norm: dict[str, list[int]] = {}
    for o, dn in enumerate(jp_norms):
        if dn:
            disp_by_norm.setdefault(dn, []).append(o)

    part_anchors: list[list[tuple[int, int]]] = []
    for pnorms in parts_jp:
        raw: list[tuple[int, int]] = []
        last_o = -1
        for j, pn in enumerate(pnorms):
            if len(pn) < 6:
                continue
            cands = [o for o in disp_by_norm.get(pn, []) if o > last_o]
            if not cands:
                continue
            chosen = None
            for o in cands:
                if len(disp_by_norm[pn]) == 1 and len(pn) >= 8:
                    chosen = o
                    break
                for dk in (1, 2, -1):
                    if 0 <= o + dk < n and 0 <= j + dk < len(pnorms):
                        dn2, pn2 = jp_norms[o + dk], pnorms[j + dk]
                        if dn2 and pn2 and (pn2 in dn2 or (dn2 in pn2 and len(dn2) >= 6)):
                            chosen = o
                            break
                if chosen is not None:
                    break
            if chosen is not None:
                raw.append((chosen, j))
                last_o = chosen
        part_anchors.append(raw)

    by_o: dict[int, tuple[int, int, int]] = {}
    for p_idx, lst in enumerate(part_anchors):
        for o, j in lst:
            if o not in by_o:
                by_o[o] = (o, p_idx, j)
    all_anc = [by_o[o] for o in sorted(by_o)]
    if not all_anc:
        return {o: (0, j) for o, j in o2j0.items()}

    runs: list[list[tuple[int, int, int]]] = []
    for o, p_idx, j in all_anc:
        if not runs or runs[-1][0][1] != p_idx:
            runs.append([(o, p_idx, j)])
        elif j >= runs[-1][-1][2]:
            runs[-1].append((o, p_idx, j))

    o2pm: dict[int, tuple[int, int]] = {}
    for r_i, run in enumerate(runs):
        p_idx = run[0][1]
        pnorms = parts_jp[p_idx]
        first_o, _, first_j = run[0]
        last_o, _, last_j = run[-1]
        o_a = runs[r_i - 1][-1][0] + 1 if r_i > 0 else 0
        o_b = runs[r_i + 1][0][0] if r_i + 1 < len(runs) else n
        j_a = max(0, first_j - (first_o - o_a) - 6)
        j_b = min(len(pnorms), last_j + (o_b - last_o) + 12)
        sub_o2j = match_jp_to_mao(jp_texts[o_a:o_b], pnorms[j_a:j_b], window=window)
        for rel_o, rel_j in sub_o2j.items():
            o_abs = o_a + rel_o
            j_abs = j_a + rel_j
            if o_abs not in o2pm:
                o2pm[o_abs] = (p_idx, j_abs)
    return o2pm


def _fill_runs(o2j: dict[int, int], n_jp: int, n_mao: int) -> None:
    """Linear gap-fill: unmatched ordinals inside runs whose JP/MAO delta
    is constant (== 1) interpolate; boundary runs extrapolate inward."""
    ks = sorted(o2j)
    if not ks:
        return
    # boundary extrapolation with unit delta, bounded (JP ordinals and
    # MAO lines usually start/end in lockstep, but drift is real)
    first, last = ks[0], ks[-1]
    for _ in range(24):
        if first > 0 and o2j[first] > 0 and first - 1 not in o2j:
            o2j[first - 1] = o2j[first] - 1
            first -= 1
        else:
            break
    for _ in range(24):
        if last < n_jp - 1 and o2j[last] < n_mao - 1 and last + 1 not in o2j:
            o2j[last + 1] = o2j[last] + 1
            last += 1
        else:
            break
    # interior interpolation: runs whose ordinal deltas agree
    for a, b in zip(ks, ks[1:]):
        if b - a == o2j[b] - o2j[a] and b - a <= 12:
            for k in range(a + 1, b):
                o2j[k] = o2j[a] + (k - a)


def match_mao_to_en(mao_en: list[str], mao_jp: list[str],
                    events: list[tuple[str, str]]) -> tuple[dict[int, int], dict[int, int]]:
    """Map MAO line ordinal -> first EN IR event index claiming it, and
    event ordinal -> claimed MAO line (for speaker overrides).

    Event-driven monotonic matcher: an event claims the first MAO line
    (within a forward window) whose manuscript matches it — by English
    containment (fetch_mao normalization) or, for untranslated JP-text
    events, by JP containment against the manuscript Japanese. Pure;
    tested."""
    j2e: dict[int, int] = {}
    e2j: dict[int, int] = {}
    cur = 0
    for i, (ne, nj) in enumerate(events):
        for j in range(cur, min(cur + 40, len(mao_en))):
            if (ne and ne in mao_en[j]) or (nj and nj in mao_jp[j]):
                if j not in j2e:
                    j2e[j] = i
                e2j[i] = j
                cur = j
                break
    return j2e, e2j


# ---------------------------------------------------------------------------
# Voice archive line keys (LAC names)
# ---------------------------------------------------------------------------


def voice_keys_from_pak(pak_path: str) -> set[str]:
    """Set of `{base}_{line:04d}` keys present in a voice LAC."""
    with open(pak_path, "rb") as f:
        data = f.read()
    if data[:4] != b"LAC\x00":
        return set()
    (count,) = struct.unpack_from("<I", data, 4)
    out = set()
    for i in range(count):
        m = re.match(r"^(.+)_[0-9]+\.[A-Za-z0-9]+$",
                     decode_lac_name(data[8 + i * 40:8 + i * 40 + 24]))
        if m:
            out.add(m.group(1))
    return out


def resolve_voice_key(sc: str, nnn: int,
                      main_keys: set[str], ic_keys: set[str]) -> str | None:
    """Resolve the archive key for script `sc` voice NNN.

    Variant scripts share the family voice pool (2031_3 -> base 2031),
    so the base is found by stripping the last _NN suffix repeatedly.
    Main-game keys win over IC keys; IC keys are emitted ic/-prefixed to
    match the asset manifest. Pure; tested.
    """
    b = sc
    while True:
        k = f"{b}_{nnn:04d}"
        if k in main_keys:
            return k
        if k in ic_keys:
            return f"ic/{k}"
        if "_" not in b:
            return None
        b = b.rsplit("_", 1)[0]


# ---------------------------------------------------------------------------
# Driver
# ---------------------------------------------------------------------------


def load_mao_index(mao_dir: str) -> dict[str, str]:
    idx = json.load(open(os.path.join(mao_dir, "index.json"), encoding="utf-8"))
    out = {}
    for r in idx["routes"]:
        for s in r["scripts"]:
            out[s["id"]] = os.path.join(mao_dir, s["file"])
    return out


def manuscript_files(mao_files: dict[str, str], script: str) -> list[str]:
    """Manuscript paths for a pak script: its own file, then _2, _3, ...

    MAO splits long branch scripts into separate files (3906 -> coda-3906.json
    + coda-3906_2.json; 1012_030 -> 1012_030 + 1012_030_2). Speaker votes
    and text alignment must see the continuations or the tail's characters
    (3906's 武也/朋) never reach speakers.json. Mirrors
    build_ir.manuscript_lines.
    """
    paths: list[tuple[int, str]] = []
    if script in mao_files:
        paths.append((0, mao_files[script]))
    for sid, path in mao_files.items():
        m = re.match(re.escape(script) + r"_(\d+)$", sid)
        if m:
            paths.append((int(m.group(1)), path))
    paths.sort()
    return [p for _k, p in paths]


def load_mao_parts(mao_files: dict[str, str], script: str) -> list[list[dict]] | None:
    """Manuscript row lists per file for `script` (base, _2, _3, ...)."""
    parts: list[list[dict]] = []
    for path in manuscript_files(mao_files, script):
        try:
            j = json.load(open(path, encoding="utf-8"))
        except (OSError, ValueError):
            continue
        parts.append(j.get("lines") or [])
    return parts if parts else None


def load_mao_lines(mao_files: dict[str, str], script: str) -> list[dict] | None:
    """Manuscript rows for `script` including its _N continuations."""
    parts = load_mao_parts(mao_files, script)
    if parts is None:
        return None
    rows: list[dict] = []
    for p in parts:
        rows.extend(p)
    return rows


def global_speaker_map(mao_files: dict[str, str]) -> dict[str, str]:
    """Unanimous JP -> EN speaker map across the whole MAO corpus."""
    votes: dict[str, dict[str, int]] = {}
    for path in set(mao_files.values()):
        try:
            lines = json.load(open(path, encoding="utf-8")).get("lines") or []
        except (OSError, ValueError):
            continue
        for l in lines:
            ja, en = l.get("speakerJa"), l.get("speakerEn")
            if ja and en and en != ja:
                votes.setdefault(ja, {})
                votes[ja][en] = votes[ja].get(en, 0) + 1
    out: dict[str, str] = {"？？？": "???"}
    for ja, tally in votes.items():
        en, n = max(tally.items(), key=lambda kv: kv[1])
        total = sum(tally.values())
        if n >= 1 and n >= 0.9 * total:
            out[ja] = en
    return out


def speaker_name_map(mao_lines: list[dict],
                     fallback_map: dict[str, str] | None = None) -> dict[str, str]:
    """JP speaker -> manuscript EN speaker (script-scoped majority vote).

    Returns only unambiguous mappings (>= 3 votes and >= 90% agreement):
    a wrong displayed name is worse than the JP one. When `fallback_map`
    is supplied, corpus-wide unanimous mappings fill speakers with < 3 lines
    in this script (e.g. 2401/3211). Pure; tested.
    """
    votes: dict[str, dict[str, int]] = {}
    for l in mao_lines:
        ja, en = l.get("speakerJa"), l.get("speakerEn")
        if ja and en and en != ja:
            votes.setdefault(ja, {})
            votes[ja][en] = votes[ja].get(en, 0) + 1
    name_map: dict[str, str] = dict(fallback_map) if fallback_map else {}
    for ja, tally in votes.items():
        en, n = max(tally.items(), key=lambda kv: kv[1])
        total = sum(tally.values())
        if n >= 3 and n >= 0.9 * total:
            name_map[ja] = en
    # The fullwidth unknown-speaker tag must never reach the UI as a JP
    # string beside an EN cast list (1001/1007 latches).
    name_map.setdefault("？？？", "???")
    return name_map


def main() -> None:
    argv = sys.argv[1:]
    ir_dir = jp_path = mao_dir = voice_dir = None
    i = 0
    while i < len(argv):
        if argv[i] == "--ir":
            ir_dir = argv[i + 1]
            del argv[i:i + 2]
        elif argv[i] == "--jp":
            jp_path = argv[i + 1]
            del argv[i:i + 2]
        elif argv[i] == "--mao":
            mao_dir = argv[i + 1]
            del argv[i:i + 2]
        elif argv[i] == "--voice-dir":
            voice_dir = argv[i + 1]
            del argv[i:i + 2]
        else:
            i += 1
    *paks, out_path = argv
    if ir_dir is None:
        print("need --ir IR_DIR")
        sys.exit(2)
    jp_data = open(jp_path, "rb").read() if jp_path else None

    src: dict[str, bytes] = {}
    for pak_path in paks:
        with open(pak_path, "rb") as f:
            data = f.read()
        for e in kcap.read_index(data):
            if e.is_folder or not e.name.endswith(".bnr"):
                continue
            src[e.name[:-4]] = data

    main_keys: set[str] = set()
    ic_keys: set[str] = set()
    if voice_dir:
        for sub, keys in (("", main_keys), ("IC", ic_keys)):
            p = os.path.join(voice_dir, sub, "VOICE.PAK") if sub else \
                os.path.join(voice_dir, "VOICE.PAK")
            if os.path.isfile(p):
                keys |= voice_keys_from_pak(p)
        print(f"voice keys: {len(main_keys)} main + {len(ic_keys)} ic")
    else:
        print("voice: no --voice-dir; emitting bare NNN values")

    mao_files: dict[str, str] = {}
    global_spk: dict[str, str] = {}
    if mao_dir and os.path.isdir(mao_dir):
        try:
            mao_files = load_mao_index(mao_dir)
            global_spk = global_speaker_map(mao_files)
            print(f"mao: {len(mao_files)} scripts from {mao_dir}")
        except (OSError, KeyError, ValueError):
            print("mao: unreadable index; falling back to fractional maps")

    vmap: dict[str, dict[str, object]] = {}
    cmap: dict[str, dict[str, int]] = {}
    volmap: dict[str, dict[str, int]] = {}
    smap: dict[str, dict[str, str]] = {}
    n_exact = n_frac = n_rec = n_spk = n_split = 0
    # MAO `_N` splits (`2504_2`, `2031_3`, ...) are merged into their base
    # by build_ir/decode_bnr and are NOT in scripts/index.json, so the IR
    # has no `ir/<split>.json` and this loop would skip them. Their voice
    # records are real: the split owns its segment's (4,138)
    # stream, and the base .bnr's NNN values are the complement of the
    # split's. Without this pass every split segment plays silent
    # (2,600+ lines across 24 files).
    split_voice = split_voice_anchors(src, jp_data)
    for script in sorted(src):
        fn = os.path.join(ir_dir, script + ".json")
        if not os.path.isfile(fn):
            continue
        ir = json.load(open(fn, encoding="utf-8"))
        if not isinstance(ir, dict):
            continue
        events = ir.get("events", [])
        voiced = [(i, e.get("t")) for i, e in enumerate(events)
                  if isinstance(e, dict) and e.get("t") in ("say", "narrate")]
        try:
            recs = voice_records_legacy(src[script], script, jp_data)
            rvols = voice_vols(src[script], script)
        except KeyError:
            continue
        # A base .bnr with no (4,138) of its own can still be covered by a
        # split, so an empty base is not a reason to skip the script; the
        # split pass below seeds the entry. Only a script with neither is
        # dropped.
        if not recs and script not in split_voice:
            continue
        n_rec += len(recs)
        # Character slot per voiced event (EroMode voice filtering). Only
        # exact JP-spine anchors are emitted; unknown lines stay unfiltered.
        chars = voice_chars_exact(src[script], script, jp_data)
        split_chars = split_voice.get(script)
        if split_chars:
            # Split records share the base JP spine's tokens, so their
            # character slots land on base events directly.
            for ev, ch in split_chars["chars"].items():
                chars.setdefault(ev, ch)
        if chars:
            cmap[script] = chars
        rows: dict[str, object] = {}
        vol_rows: dict[str, int] = {}
        exact_done = False
        nnn_to_vol = {nnn: vol for (_i, _n, nnn, _d), vol in zip(recs, rvols)}

        # ---- exact chain (JP txt + MAO + voice keys) ----
        atoks = anchor_toks(src[script], script)
        jtok2ord: dict[int, int] = {}
        if jp_data is not None:
            try:
                jev = [e for e in _jp_events(jp_data, script)
                       if e.get("t") in ("say", "narrate")]
                for o, e in enumerate(jev):
                    jtok2ord.setdefault(e.get("tok"), o)
            except KeyError:
                jev = []
        else:
            jev = []
        mao_parts = (load_mao_parts(mao_files, script)
                     if script in mao_files else None)
        mao_lines = ([l for p in mao_parts for l in p]
                     if mao_parts is not None else None)
        if mao_lines is not None and mao_parts is not None:
            ev_pairs = [(_norm_en(events[i].get("text") or ""),
                         jp_norm(events[i].get("text") or ""))
                        for i, _t in voiced]
            if (main_keys or ic_keys) and jev:
                # exact voice chain needs JP txt + voice keys
                chained = 0
                if len(mao_parts) == 1:
                    j2m = match_jp_to_mao(
                        [e.get("text") or "" for e in jev],
                        [jp_norm(l.get("japanese") or "") for l in mao_lines])
                    m2e, _e2m = match_mao_to_en(
                        [_norm_en(l.get("english") or "") for l in mao_lines],
                        [jp_norm(l.get("japanese") or "") for l in mao_lines],
                        ev_pairs)
                    for (_idx, _n, nnn, _d), X, v in zip(recs, atoks, rvols):
                        if X is None:
                            continue
                        o = jtok2ord.get(X)
                        jj = j2m.get(o) if o is not None else None
                        ev = m2e.get(jj) if jj is not None else None
                        if ev is None:
                            continue
                        ev = voiced[ev][0]
                        key = resolve_voice_key(script, nnn, main_keys, ic_keys)
                        if key is None:
                            continue
                        if str(ev) not in rows:
                            rows[str(ev)] = key
                            if 0 <= v < 256:
                                vol_rows[str(ev)] = v
                            chained += 1
                else:
                    parts_jp = [[jp_norm(l.get("japanese") or "") for l in pl]
                                for pl in mao_parts]
                    j2pm = match_jp_to_mao_parts(
                        [e.get("text") or "" for e in jev], parts_jp)
                    spine_aligned = len(jev) == len(voiced)
                    for (_idx, _n, nnn, _d), X, v in zip(recs, atoks, rvols):
                        if X is None:
                            continue
                        o = jtok2ord.get(X)
                        if o is None or o not in j2pm:
                            continue
                        ev_ord = o if spine_aligned else None
                        if ev_ord is None:
                            p_i, l_i = j2pm[o]
                            row = mao_parts[p_i][l_i]
                            me = _norm_en(row.get("english") or "")
                            mj = jp_norm(row.get("japanese") or "")
                            for cand in range(max(0, o - 12),
                                              min(len(ev_pairs), o + 13)):
                                ne, nj = ev_pairs[cand]
                                if (ne and me and ne in me) or (nj and mj and nj in mj):
                                    ev_ord = cand
                                    break
                        if ev_ord is None or ev_ord >= len(voiced):
                            continue
                        ev = voiced[ev_ord][0]
                        key = resolve_voice_key(script, nnn, main_keys, ic_keys)
                        if key is None:
                            continue
                        if str(ev) not in rows:
                            rows[str(ev)] = key
                            if 0 <= v < 256:
                                vol_rows[str(ev)] = v
                            chained += 1
                n_exact += chained
                if chained:
                    vmap[script] = rows
                if vol_rows:
                    volmap[script] = vol_rows
            # speaker overrides by NAME: MAO lines carry (speakerJa,
            # speakerEn) pairs; a JP name maps to the manuscript's EN
            # name via majority vote (plus global fallback for rare names).
            name_map = speaker_name_map(mao_lines, fallback_map=global_spk)
            for i, _t in voiced:
                sp = events[i].get("speaker")
                if isinstance(sp, str) and sp in name_map:
                    smap.setdefault(script, {})[str(i)] = name_map[sp]
                    n_spk += 1
            exact_done = bool(vmap.get(script))
        elif global_spk:
            for i, _t in voiced:
                sp = events[i].get("speaker")
                if isinstance(sp, str) and sp in global_spk:
                    smap.setdefault(script, {})[str(i)] = global_spk[sp]
                    n_spk += 1
        # ---- fractional fallback ----
        if not exact_done:
            m = len(events)
            fracs = [(idx / max(1, n), nnn, is_dialog)
                     for idx, n, nnn, is_dialog in recs]
            placed_frac = assign_nnn(fracs, voiced, m)
            for ev, nnn in placed_frac.items():
                v = nnn_to_vol.get(nnn, 256)
                if main_keys or ic_keys:
                    key = resolve_voice_key(script, nnn, main_keys, ic_keys)
                    if key is not None:
                        rows[str(ev)] = key
                        if 0 <= v < 256:
                            vol_rows[str(ev)] = v
                        n_frac += 1
                        continue
                rows[str(ev)] = nnn
                if 0 <= v < 256:
                    vol_rows[str(ev)] = v
                n_frac += 1
        # Split records last, from one call site: they cover events the base
        # .bnr's NNN values never address (the split owns that segment's
        # stream), so they fill holes rather than overwriting base rows.
        n_split += _apply_split_rows(
            script, rows, split_voice, main_keys, ic_keys, vol_rows)
        if rows:
            vmap[script] = rows
        if vol_rows:
            volmap[script] = vol_rows

    out_dir = os.path.dirname(os.path.abspath(out_path))
    payload_out: dict = {"version": 2, "map": vmap, "chars": cmap}
    if volmap:
        payload_out["vols"] = volmap
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload_out, f)
    sp_path = os.path.join(out_dir, "speakers.json")
    with open(sp_path, "w", encoding="utf-8") as f:
        json.dump({"version": 1, "speakers": smap}, f)
    print(f"voice: {len(vmap)} scripts, {n_exact} exact + {n_frac} fractional "
          f"+ {n_split} from MAO splits "
          f"of {n_rec} records; character ids for {len(cmap)} scripts, "
          f"attenuated vols for {sum(len(v) for v in volmap.values())} lines -> {out_path}")
    print(f"speakers: {len(smap)} scripts, {n_spk} overrides -> {sp_path}")


def _apply_split_rows(
    script: str,
    rows: dict[str, object],
    split_voice: dict[str, dict[str, dict]],
    main_keys: set[str],
    ic_keys: set[str],
    vol_rows: dict[str, int] | None = None,
) -> int:
    """Fill `rows` with the split's voice keys, never overwriting base rows.

    `vol_rows` (voicemap.vols) receives the split's authored per-line
    attenuation, so a split line authored at vol 128 is not played at full
    volume just because the base .bnr never covered it.
    """
    split_rows = split_voice.get(script)
    if not split_rows:
        return 0
    added = 0
    for ev, nnn in split_rows["map"].items():
        if ev in rows:
            continue
        key = resolve_voice_key(script, nnn, main_keys, ic_keys)
        if key is None:
            continue
        rows[ev] = key
        if vol_rows is not None:
            vol = (split_rows.get("vols") or {}).get(ev)
            if vol is not None:
                vol_rows[ev] = vol
        added += 1
    return added


def _jp_events(jp_data: bytes, script: str) -> list[dict]:
    for e in kcap.read_index(jp_data):
        if not e.is_folder and e.name == script + ".txt":
            s, e2 = kcap.data_range(e)
            blob = jp_data[s:e2]
            if e.is_compressed:
                orig, lz = lzss.split_datahdr(blob)
                blob = lzss.decompress(lz, orig)
            return parse_txt.parse_tokens(parse_txt.split_tokens(blob))[0]
    raise KeyError(script + ".txt")


def split_voice_anchors(
    src: dict[str, bytes], jp_data: bytes | None,
) -> dict[str, dict[str, dict]]:
    """Voice records of MAO `_N` splits, anchored onto their base script.

    A split `.bnr` (e.g. `2504_2`) is not a script the player opens: its
    `.txt` is absent from `script.pak`, so `build_ir` folds its tokens into
    the base and `scripts/index.json` never lists it. Its `(4,138)` voice
    stream is the split segment's, and the base `.bnr`'s NNN values are
    exactly the complement of the split's, so a split record is NOT a
    duplicate of a base record.

    The split's `(3,X)` labels are JP-token coordinates on the base spine,
    so X resolves through `bnr_anchor.next_event_map` to a base IR event
    index. Statements after the split's final line label resolve only to
    that label, so they are dropped here: a voice clip needs a proven line
    to sit on. This is stricter than `decode_bnr.split_records`, which keeps
    non-mode tail records at `high` because a closing BGM stop or backdrop
    clear still fires from the clamped label.

    Returns `{base: {"map": {ev: nnn}, "chars": {ev: chr},
    "vols": {ev: vol}}}`; `vols` only carries authored attenuation
    (`(4,138)` arg1 < 256). Pure apart from reading the caller's
    already-loaded pak bytes.
    """
    out: dict[str, dict[str, dict]] = {}
    if jp_data is None:
        return out
    jp_names = {e.name for e in kcap.read_index(jp_data) if not e.is_folder}
    base_of: dict[str, str] = {}
    for split in sorted(src):
        if "_" not in split:
            continue
        # Standalone JP scripts (1008_020..1012_030, 3014_2/_3) exist in
        # script.pak and own their own timelines; only MAO-only `_N`
        # splits merge into a base.
        if (split + ".txt") in jp_names:
            continue
        base = split.rsplit("_", 1)[0]
        if base not in src or (base + ".txt") not in jp_names:
            continue
        # A split whose .txt is byte-identical to its base is a duplicate
        # copy (3901_2 == 3901), not a continuation: its voice records
        # repeat the base's own, so merging would re-voice the same lines.
        # Real splits are re-cuts of comparable size (92-100% of the base's
        # tokens), so byte equality — not length — is the discriminator.
        split_txt = load_txt(src.get(split, b""), split)
        base_txt = load_txt(src.get(base, b""), base)
        if split_txt is not None and split_txt == base_txt:
            continue
        base_of[split] = base
    for split, base in base_of.items():
        try:
            base_events = _jp_events(jp_data, base)
            payload, _ = load_bnr(src[split], split)
        except KeyError:
            continue
        next_ev = bnr_anchor.next_event_map(base_events)
        anchors = bnr_anchor.anchor_stmts(payload, next_ev)
        statements = list(iter_statements(payload))
        labels = [i for i, _o, _p, ops, _r, _f in statements
                  if any(o == 3 for o, _ in ops)
                  and any(o == 4 and a in (131, 144) for o, a in ops)]
        last_label = labels[-1] if labels else -1
        # Voice records are only meaningful on a display line. The exact
        # chain always lands on one via `voiced[...]`; this path resolves
        # through the token spine, which can clamp onto a latch, so check
        # the target event is say/narrate instead of emitting an inert clip
        # (1006 ev 2686 was a latch).
        display = {i for i, e in enumerate(base_events)
                   if e.get("t") in ("say", "narrate")}
        entry = out.setdefault(base, {"map": {}, "chars": {}, "vols": {}})
        for idx, _o, pushes, ops, _r, _f in statements:
            if idx > last_label:
                continue
            if not any(o == 4 and a == 138 for o, a in ops) or len(pushes) < 5:
                continue
            ev = anchors[idx]
            if ev not in display:
                continue
            nnn = s32(pushes[4])
            chr_slot = s32(pushes[0])
            vol = s32(pushes[1])
            # First record wins: a split cannot override the base .bnr's
            # own resolution for an event it also covers.
            if str(ev) in entry["map"]:
                continue
            entry["map"][str(ev)] = nnn
            entry["chars"][str(ev)] = chr_slot
            # (4,138) arg1 is the per-line attenuation the player applies
            # via voicemap.vols; 256 is full volume and stays implicit.
            if 0 <= vol < 256:
                entry["vols"][str(ev)] = vol
    return out


if __name__ == "__main__":
    main()