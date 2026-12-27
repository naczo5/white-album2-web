"""JP-spine scenario IR builder: MAO en.pak overlay + manuscript text.

Rebuilds the per-script event IR on the JP script.pak spine instead of the
MAO en.pak stream. Evidence (docs/PARSING.md §"MAO en.pak layout"):

- The patched WA2.exe runs TWO script streams: the JP script.pak spine
  (the exe still loads and interprets it; four `script` refs vs JP's one)
  with en.pak substituted per line. Display order/structure = JP order.
- EN naive comma token i == JP naive comma token i, 1:1 (corpus-verified);
  EN files carry EXTRA tokens appended at the file end in source-line
  order (overflow fragments of earlier truncated lines: 1002 has 35
  extras; 143/174 scripts differ by >5 tokens, total 2667).
- Long EN tokens are truncated mid-word in the EN txt (the full line lives
  in the tail fragments); the MAO manuscript (script-data/*.json) carries
  the complete, punctuated English per line and aligns 1:1 with JP display
  events by ordinal (fuzzy; drift <= ~16 lines/script). Without a
  manuscript (empty MAO dir — another patch's en.pak, e.g. TodokanaiTL)
  the tail fragments fold back into their lines via the .bnr
  `(3,src),(4,131),(3,frag),(4,131)` statements (`rejoin_tail_fragments`).
- JP txt has zero `"` characters, so quote-aware splitting never fires on
  the spine; `parse_txt.split_tokens` == naive split for JP.

Pipeline per script:
  1. JP naive tokens -> parse_tokens  (structural ground truth)
  2. EN naive tokens substituted per token (payload only; wrapper/shape
     preserved so classification matches the spine; tail extras dropped)
  3. hybrid token list -> parse_tokens -> IR events
  4. manuscript pass: say/narrate text replaced by the aligned manuscript
     English (complete lines, real punctuation); EN-token text stays as
     the fallback for unaligned lines.

Output IR schema is unchanged ({script, tokens, events, warnings}).
Script classes: JP+EN -> hybrid (spine + EN payload); EN-only -> naive EN
parse + English-containment manuscript pass; JP-only (omake/system stubs)
-> JP parse + JP-containment manuscript pass.
Usage:
  python3 build_ir.py JP_PAK [EN_PAK ...] MAO_DIR IR_DIR
"""

from __future__ import annotations

import json
import os
import re
import sys
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import kcap  # noqa: E402
import lzss  # noqa: E402
import parse_txt  # noqa: E402
from proto_bgm import iter_statements  # noqa: E402
from build_voice import (  # noqa: E402
    _fill_runs,
    _norm_en,
    global_speaker_map as _voice_global_speaker_map,
    jp_norm,
    match_jp_to_mao,
    match_jp_to_mao_parts,
    speaker_name_map,
)
from parse_txt import _FW_DIGITS  # noqa: E402

# MAO manuscript typography -> engine conventions (straight quotes, and
# real newlines become the engine's literal \n sequences the reader maps
# to <br>).
_QMAP = str.maketrans({"“": '"', "”": '"', "‘": "'", "’": "'",
                       "\r": ""})

_man_index_cache: dict[str, dict[str, str]] = {}
_global_spk_cache: dict[str, dict[str, str]] = {}
_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]")
_NONASCII_FW_RE = re.compile(r"[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]")


def naive_tokens(txt: bytes) -> list[str]:
    """The engine's split: raw ASCII commas (safe in cp932: trail bytes
    of multi-byte chars are >= 0x40)."""
    return [t.decode("cp932", "replace") for t in txt.split(b",")]


_QUOTES = "\"'「『」』"


def strip_quotes(s: str) -> str:
    if len(s) >= 2 and s[0] in _QUOTES and s[-1] in _QUOTES:
        return s[1:-1]
    if s[:1] in _QUOTES:
        s = s[1:]
    if s[-1:] in _QUOTES:
        s = s[:-1]
    return s.strip()


def hybrid_token(jp: str, en: str | None) -> tuple[str, str]:
    """EN payload substituted into the JP token's shape.

    Returns (token, note). Classification must be identical to the spine:
    dialogue wrappers stay JP, structural tokens switch only when
    classify_bare agrees, bare narration keeps the JP class by stripping
    any EN quote wrapper MAO added.
    """
    if en is None:
        return jp, "no_en"
    if jp == "":
        return "", "shape"  # empties are structural; EN empties align 1:1
    if en == "":
        return jp, "en_empty"
    kj = parse_txt.classify_bare(jp)
    if kj != "text":
        if parse_txt.classify_bare(en) == kj:
            return en, "en_struct"
        return jp, "struct_mismatch"
    if parse_txt.is_dialogue(jp):
        payload = strip_quotes(en)
        return jp[0] + payload + (jp[-1] if len(jp) > 1 else ""), "en_text"
    # bare narration / name token: strip EN quote wrappers so the token
    # class cannot flip say/narrate/latch against the spine
    payload = strip_quotes(en)
    # Name-eligibility guard: an EN payload that reads as a speaker name
    # (or CATCH voice-context arg) where the JP token does not would be
    # swallowed by the CATCH/jump arg rule or latch, changing event
    # counts. Fullwidth ？？？ -> ASCII ??? is the corpus case (1007).
    if not parse_txt.valid_name(jp) and parse_txt.valid_name(payload):
        return jp, "name_guard"
    return payload, "en_text"


def manuscript_index(mao_dir: str) -> dict[str, str]:
    """script id -> manuscript file path (first route wins)."""
    idx = _man_index_cache.get(mao_dir)
    if idx is not None:
        return idx
    idx = {}
    data = json.load(open(os.path.join(mao_dir, "index.json"),
                          encoding="utf-8"))
    for r in data["routes"]:
        for s in r["scripts"]:
            idx.setdefault(s["id"], os.path.join(mao_dir, s["file"]))
    _man_index_cache[mao_dir] = idx
    return idx


def manuscript_parts(mao_dir: str, script: str) -> list[list[dict]] | None:
    """Per-file manuscript row lists for a pak script (base, _2, _3, ...).

    MAO splits long branch scripts into separate files whose blocks may be
    interleaved or reordered relative to the single JP file (e.g. 2031, 3015).
    Keeping parts separate lets `_manuscript_pass` align each part independently
    against the JP display stream.
    """
    idx = manuscript_index(mao_dir)
    parts: list[tuple[int, str]] = []
    if script in idx:
        parts.append((0, idx[script]))
    for sid, path in idx.items():
        m = re.match(re.escape(script) + r"_(\d+)$", sid)
        if m:
            parts.append((int(m.group(1)) + 1, path))
    if not parts:
        return None
    parts.sort()
    out: list[list[dict]] = []
    for _k, path in parts:
        try:
            j = json.load(open(path, encoding="utf-8"))
        except (OSError, ValueError):
            continue
        out.append(j.get("lines") or [])
    return out or None


def manuscript_lines(mao_dir: str, script: str) -> list[dict] | None:
    """Manuscript rows for a pak script: its own file plus _N continuations
    (MAO splits long branch scripts; pak 1012_030.txt covers manuscript
    1012_030 + 1012_030_2). Base file first, then _2, _3, ..."""
    parts = manuscript_parts(mao_dir, script)
    if not parts:
        return None
    lines: list[dict] = []
    for p in parts:
        lines.extend(p)
    return lines or None


def global_speaker_map(mao_dir: str) -> dict[str, str]:
    """Cached corpus-wide unanimous JP -> EN speaker map from MAO."""
    cached = _global_spk_cache.get(mao_dir)
    if cached is not None:
        return cached
    m = _voice_global_speaker_map(manuscript_index(mao_dir))
    _global_spk_cache[mao_dir] = m
    return m


def build_pak_speaker_map(
    pairs: list[tuple[bytes | None, bytes]],
) -> dict[str, str]:
    """Corpus-wide unanimous JP -> EN speaker map derived from an EN pak.

    For manuscript-less builds (e.g. TodokanaiTL), EN speaker names that fail
    `parse_txt.valid_name` (such as apostrophe names like "Setsuna's Mother")
    or single speaker tokens left untranslated in `en.pak` fall back to the JP
    spine name in `_replay_spine`. Reading the pak's own JP-latch token pairs
    recovers those names with zero hardcoded entries. Pure.
    """
    votes: dict[str, dict[str, int]] = {}
    for jp_txt, en_txt in pairs:
        if jp_txt is None:
            continue
        jt = naive_tokens(jp_txt)
        et = naive_tokens(en_txt)
        jp_evs, _ = parse_txt.parse_tokens(jt)
        for ev in jp_evs:
            if ev.get("t") != "latch":
                continue
            tok = ev.get("tok")
            if not isinstance(tok, int) or tok >= len(et):
                continue
            jn = (ev.get("name") or "").strip()
            en = strip_quotes(et[tok]).strip()
            if (not jn or not en or en == jn or _CJK_RE.search(en)
                    or "\ufffd" in en or "\\n" in en or len(en) > 40
                    or parse_txt.classify_bare(en) != "text"):
                continue
            cands = votes.setdefault(jn, {})
            cands[en] = cands.get(en, 0) + 1
    return {jn: next(iter(cands)) for jn, cands in votes.items() if len(cands) == 1}


def match_en_to_mao(en_texts: list[str], mao_en: list[str],
                    window: int = 60) -> dict[int, int]:
    """EN line ordinal -> manuscript line ordinal by normalized containment.

    EN-only scripts have no JP spine text to align with, but the EN txt
    fragments are (truncated) prefixes of the manuscript English, so the
    same monotonic containment matcher works on the English side. Pure.
    """
    mnorm = [_norm_en(x) for x in mao_en]
    o2m: dict[int, int] = {}
    cur = 0
    for o, text in enumerate(en_texts):
        ne = _norm_en(text)
        if not ne:
            continue
        hit = None
        for j in range(cur, min(cur + window, len(mnorm))):
            if ne and ne in mnorm[j]:
                hit = j
                break
            mj = mnorm[j]
            if mj and mj in ne and len(mj) >= 20:
                hit = j
                break
        if hit is not None:
            o2m[o] = hit
            cur = hit
    _fill_runs(o2m, len(en_texts), len(mnorm))
    return o2m


def _is_interjection(prev: tuple | None, key, speaker, nj: str,
                     row_jp: str, prev_speaker) -> bool:
    """True when a display line is a fragment of the row the previous line
    (another speaker) already claimed.

    The manuscript keeps one row where the engine splits an interruption
    across speakers; copying the whole row onto the interrupter would show
    the previous speaker's sentence under their name. Identical rows
    (a shared 'え？' / 'やっぱり…') are legitimate and keep the text; a
    strict fragment falls back to the en-token text instead.
    """
    return (prev is not None and prev == key and speaker != prev_speaker
            and bool(nj) and nj != row_jp)


def _manuscript_pass(events: list[dict], disp_texts: list[str],
                     mao_lines: list[dict], use_en: bool,
                     warnings: list[str],
                     mao_parts: list[list[dict]] | None = None) -> dict[str, int]:
    """Replace say/narrate text with the aligned manuscript English.

    use_en: align by English containment (EN-only scripts) instead of JP.
    """
    stats = {"manuscript": 0, "fallback": 0}
    disp = [e for e in events if e.get("t") in ("say", "narrate")]
    if len(disp) != len(disp_texts):
        warnings.append("display drift; manuscript pass skipped")
        stats["fallback"] = len(disp)
        return stats
    if use_en:
        o2m = match_en_to_mao(disp_texts,
                              [l.get("english") or "" for l in mao_lines])
        for o, e in enumerate(disp):
            m = o2m.get(o)
            en = ""
            if m is not None:
                en = (mao_lines[m].get("english") or "").translate(_QMAP)
                en = en.replace("\n", "\\n").strip()
            if not en:
                stats["fallback"] += 1
                continue
            e["text"] = strip_quotes(en) if e["t"] == "say" else en
            stats["manuscript"] += 1
        return stats

    if mao_parts and len(mao_parts) > 1:
        parts_jp = [[jp_norm(l.get("japanese") or "") for l in pl]
                    for pl in mao_parts]
        o2pm = match_jp_to_mao_parts(disp_texts, parts_jp)
        prev, prev_spk = None, None
        for o, e in enumerate(disp):
            pm = o2pm.get(o)
            en = ""
            if pm is not None and _is_interjection(
                    prev, pm, e.get("speaker"), jp_norm(disp_texts[o]),
                    parts_jp[pm[0]][pm[1]], prev_spk):
                pm = None
                stats["interjection"] = stats.get("interjection", 0) + 1
            if pm is not None:
                prev, prev_spk = pm, e.get("speaker")
                row = mao_parts[pm[0]][pm[1]]
                en = (row.get("english") or "").translate(_QMAP)
                en = en.replace("\n", "\\n").strip()
            if not en:
                stats["fallback"] += 1
                continue
            e["text"] = strip_quotes(en) if e["t"] == "say" else en
            stats["manuscript"] += 1
        return stats

    o2m = match_jp_to_mao(disp_texts,
                          [jp_norm(l.get("japanese") or "")
                           for l in mao_lines])
    prev, prev_spk = None, None
    for o, e in enumerate(disp):
        m = o2m.get(o)
        en = ""
        if m is not None and _is_interjection(
                prev, m, e.get("speaker"), jp_norm(disp_texts[o]),
                jp_norm(mao_lines[m].get("japanese") or ""), prev_spk):
            m = None
            stats["interjection"] = stats.get("interjection", 0) + 1
        if m is not None:
            prev, prev_spk = m, e.get("speaker")
            en = (mao_lines[m].get("english") or "").translate(_QMAP)
            en = en.replace("\n", "\\n").strip()
        if not en:
            stats["fallback"] += 1
            continue
        # engine convention: say bodies carry no outer quote pair (the
        # reader styles dialogue itself)
        e["text"] = strip_quotes(en) if e["t"] == "say" else en
        stats["manuscript"] += 1
    return stats


_OPT_LINE = re.compile(r"^([0-9０-９]+)[.．]\s?(.*)$")


def _choice_pass(events: list[dict], mao_lines: list[dict],
                 jp_events: list[dict] | None = None) -> int:
    """Complete choice option text from the manuscript.

    Manuscript option rows are `N．text` (JP) with an `N. text` EN twin;
    index EN bodies by the JP body and by the EN body, then replace
    option text (JP spine text or truncated EN) with the full English.
    Presentation only — option number/goto routing is untouched.
    Returns the number of option texts replaced.
    """
    by_jp: dict[str, str] = {}
    by_en: dict[str, str] = {}
    for l in mao_lines:
        m = _OPT_LINE.match((l.get("english") or "").strip())
        if not m:
            continue
        body = m.group(2).translate(_QMAP).replace("\n", "\\n").strip()
        if not body:
            continue
        jm = _OPT_LINE.match((l.get("japanese") or "").strip())
        if jm and jm.group(1).translate(_FW_DIGITS) == \
                m.group(1).translate(_FW_DIGITS):
            by_jp.setdefault(jp_norm(jm.group(2)), body)
        by_en.setdefault(_norm_en(m.group(2)), body)
    n = 0
    for ev_i, e in enumerate(events):
        if e.get("t") != "choice":
            continue
        jp_opts = (
            jp_events[ev_i].get("options") or []
            if jp_events and ev_i < len(jp_events) and jp_events[ev_i].get("t") == "choice"
            else []
        )
        for k, o in enumerate(e.get("options") or []):
            t = o.get("text") or ""
            if not t:
                continue
            jp_t = jp_opts[k].get("text") or "" if k < len(jp_opts) else ""
            en = (
                by_jp.get(jp_norm(t))
                or (by_jp.get(jp_norm(jp_t)) if jp_t else None)
                or by_en.get(_norm_en(t))
            )
            if en and en != t:
                o["text"] = en
                n += 1
    return n


def _resolve_speaker_name(name: str,
                          speaker_map: dict[str, str] | None) -> str:
    if not name:
        return ""
    if name in ("？？？",):
        return "???"
    if speaker_map and name in speaker_map:
        return speaker_map[name]
    if _NONASCII_FW_RE.search(name) and not _CJK_RE.search(name):
        return unicodedata.normalize("NFKC", name)
    return name


def _normalize_speakers(events: list[dict],
                        speaker_map: dict[str, str] | None) -> None:
    if not speaker_map:
        return
    for e in events:
        if e.get("t") == "latch" and isinstance(e.get("name"), str):
            e["name"] = _resolve_speaker_name(e["name"], speaker_map)
        elif e.get("t") == "say" and isinstance(e.get("speaker"), str):
            e["speaker"] = _resolve_speaker_name(e["speaker"], speaker_map)


def fold_fragments(en_toks: list[str], attach: dict[int, int],
                   warnings: list[str]) -> tuple[list[str], int, int]:
    """Apply a fragment->source map to the EN token list (pure).

    Fragments fold in reverse index order so chains (a fragment continued
    by a later fragment) concatenate completely; folded positions become ""
    so the stream keeps its 1:1 spine alignment. Non-empty tokens the map
    never pairs (truncated but unanchored) are counted and warned.
    Returns (tokens, fragments folded, unlabeled orphans).
    """
    toks = list(en_toks)
    for frag in sorted(attach, reverse=True):
        toks[attach[frag]] = (toks[attach[frag]] or "") + (toks[frag] or "")
        toks[frag] = ""
    orphans = 0
    if attach:
        zone = range(min(attach), len(toks))
        orphans = sum(1 for i in zone if i not in attach and toks[i])
        if orphans:
            warnings.append(f"{orphans} unlabeled tail fragments (dropped)")
    return toks, len(attach), orphans


def rejoin_tail_fragments(en_toks: list[str], bnr_payload: bytes | None,
                          warnings: list[str]) -> tuple[list[str], int, int]:
    """Fold EN tail-fragment tokens back into their source lines.

    The patched exe truncates each EN line to the engine's token budget and
    appends the overflow, in source order, after the file's last token; the
    .bnr stream pairs every fragment with its source via the sync-label
    statement `(3,src),(4,131),(3,frag),(4,131)` (docs/PARSING.md "MAO
    en.pak layout"). Returns (tokens, fragments folded, unlabeled orphans).

    Shape-preserving: folded fragment positions become "" so the naive EN
    stream keeps its 1:1 spine alignment and the hybrid substitution replay
    is untouched. With a manuscript pass upstream the fold is mostly
    redundant (the manuscript replaces display text), but it still
    completes the fallback lines and the option payloads.
    """
    if not bnr_payload or len(en_toks) < 2:
        return en_toks, 0, 0
    attach: dict[int, int] = {}
    for stmt in iter_statements(bnr_payload):
        ops = stmt[3] if len(stmt) > 3 and isinstance(stmt[3], list) else []
        for k in range(len(ops) - 3):
            if (ops[k][0], ops[k + 1][0], ops[k + 2][0], ops[k + 3][0]) != (3, 4, 3, 4):
                continue
            if ops[k + 1][1] != 131 or ops[k + 3][1] != 131:
                continue
            src, frag = ops[k][1], ops[k + 2][1]
            if 0 <= src < frag < len(en_toks):
                attach[frag] = src
    if not attach:
        return en_toks, 0, 0
    return fold_fragments(en_toks, attach, warnings)


def merge_split_tokens(
    jp_toks: list[str],
    en_toks: list[str],
    splits: list[tuple[list[str], list[str] | None]],
) -> tuple[list[str], int]:
    """Fold translated tokens from `_N` split overlays into the base EN stream.

    The WA2 English patch toolchain splits long / H-scene scripts across
    `base.txt` and `base_2.txt`, `base_3.txt`, ... leaving the split's
    range untranslated (verbatim JP) in `base.txt`. Two shapes exist:
      - EN-only splits (`split_jp_toks is None`, e.g. `2402_2`): full copy
        of the base JP spine with its own segment translated at the same
        token indices.
      - JP-present suffix splits (`split_jp_toks is not None`, e.g.
        `1012_030_2`): a standalone JP script whose tokens `[1:]` match
        the exact tail of `jp_toks`; its translated tokens fill that
        tail in `base`.

    Only tokens still identical to `jp_toks[i]` are replaced, so an
    already-translated base token is never overwritten. Pure.
    """
    merged = list(en_toks)
    filled = 0
    n = len(jp_toks)
    for split_en, split_jp in splits:
        if split_jp is None:
            limit = min(n, len(merged), len(split_en))
            for i in range(limit):
                if (merged[i] == jp_toks[i]
                        and split_en[i] and split_en[i] != jp_toks[i]):
                    merged[i] = split_en[i]
                    filled += 1
        else:
            m = len(split_jp) - 1
            if m < 10 or m > n or jp_toks[n - m:] != split_jp[1:]:
                continue
            off = n - m
            for k in range(m):
                bi, si = off + k, 1 + k
                if (bi < len(merged) and si < len(split_en)
                        and merged[bi] == jp_toks[bi]
                        and split_en[si] and split_en[si] != jp_toks[bi]):
                    merged[bi] = split_en[si]
                    filled += 1
    return merged, filled


def annotate_movie_flags(
    events: list[dict],
    bnr: bytes | None,
    split_sources: list[tuple[bytes, dict[int, int]]] | None = None,
) -> None:
    """Attach literal movie flags at exact base or verified split token anchors."""
    sources = ([(bnr, None)] if bnr else []) + (split_sources or [])
    by_token: dict[int, set[int]] = {}
    for payload, remap in sources:
        for _idx, _off, pushes, ops, raw, floats in iter_statements(payload):
            if len(pushes) != 1 or len(ops) != 2 or ops[0][0] != 3 or ops[1] != (4, 193) or raw or floats:
                continue
            token = ops[0][1]
            if remap is not None:
                if token not in remap:
                    continue
                token = remap[token]
            flag = pushes[0] if pushes[0] < 0x80000000 else pushes[0] - 0x100000000
            by_token.setdefault(token, set()).add(flag)
    for event in events:
        flags = by_token.get(event.get("tok"), set())
        if event.get("t") == "movie" and len(flags) == 1:
            flag = next(iter(flags))
            if -0x80000000 <= flag < 1024:
                event["movieFlag"] = flag
                event["movieFlagConf"] = "high"


def build_script_ir(jp_txt: bytes | None, en_txt: bytes | None,
                    mao_lines: list[dict] | None,
                    mao_parts: list[list[dict]] | None = None,
                    speaker_map: dict[str, str] | None = None,
                    en_bnr: bytes | None = None,
                    en_splits: list[tuple[bytes, bytes | None, bytes | None]] | None = None) -> tuple[dict, dict]:
    warnings: list[str] = []
    stats = {"manuscript": 0, "fallback": 0}
    if jp_txt is not None and en_txt is not None:
        return _build_hybrid(jp_txt, en_txt, mao_lines, warnings,
                             mao_parts=mao_parts, speaker_map=speaker_map,
                             en_bnr=en_bnr, en_splits=en_splits)
    if en_txt is not None:
        toks = naive_tokens(en_txt)
        if en_bnr is not None:
            toks, n_fold, _ = rejoin_tail_fragments(toks, en_bnr, warnings)
            stats["rejoined"] = n_fold
        events, w = parse_txt.parse_tokens(toks)
        warnings.extend(w)
        if en_bnr is not None and any(e["t"] == "movie" for e in events):
            annotate_movie_flags(events, en_bnr)
        if mao_lines:
            stats.update(_manuscript_pass(
                events, [e.get("text") or "" for e in events
                         if e.get("t") in ("say", "narrate")],
                mao_lines, use_en=True, warnings=warnings))
            stats["options"] = _choice_pass(events, mao_lines)
        else:
            stats["fallback"] = sum(1 for e in events
                                    if e.get("t") in ("say", "narrate"))
        _normalize_speakers(events, speaker_map)
        return ({"script": "", "tokens": len(toks), "events": events,
                 "warnings": warnings}, stats)
    if jp_txt is not None:
        toks = naive_tokens(jp_txt)
        events, w = parse_txt.parse_tokens(toks)
        warnings.extend(w)
        if mao_lines:
            stats = _manuscript_pass(
                events, [e.get("text") or "" for e in events
                         if e.get("t") in ("say", "narrate")],
                mao_lines, use_en=False, warnings=warnings,
                mao_parts=mao_parts)
            stats["options"] = _choice_pass(events, mao_lines)
        else:
            warnings.append("no en txt, no manuscript; jp text kept")
            stats["fallback"] = sum(1 for e in events
                                    if e.get("t") in ("say", "narrate"))
        _normalize_speakers(events, speaker_map)
        return ({"script": "", "tokens": len(toks), "events": events,
                 "warnings": warnings}, stats)
    raise ValueError("build_script_ir needs jp_txt or en_txt")


def _build_hybrid(jp_txt: bytes, en_txt: bytes,
                  mao_lines: list[dict] | None,
                  warnings: list[str],
                  mao_parts: list[list[dict]] | None = None,
                  speaker_map: dict[str, str] | None = None,
                  en_bnr: bytes | None = None,
                  en_splits: list[tuple[bytes, bytes | None, bytes | None]] | None = None) -> tuple[dict, dict]:
    stats = {"manuscript": 0, "fallback": 0}
    jp_toks = naive_tokens(jp_txt)
    en_toks = naive_tokens(en_txt)
    if en_bnr is not None:
        en_toks, n_fold, _ = rejoin_tail_fragments(en_toks, en_bnr, warnings)
        stats["rejoined"] = n_fold
    split_movie_sources: list[tuple[bytes, dict[int, int]]] = []
    if en_splits:
        split_toks: list[tuple[list[str], list[str] | None]] = []
        n = len(jp_toks)
        for s_en, s_bnr, s_jp in en_splits:
            s_jp_toks = naive_tokens(s_jp) if s_jp is not None else None
            if s_jp_toks is not None:
                m = len(s_jp_toks) - 1
                if m < 10 or m > n or jp_toks[n - m:] != s_jp_toks[1:]:
                    continue
            st = naive_tokens(s_en)
            if s_bnr is not None:
                st, sn_fold, _ = rejoin_tail_fragments(st, s_bnr, warnings)
                stats["rejoined"] = stats.get("rejoined", 0) + sn_fold
            split_toks.append((st, s_jp_toks))
            if s_bnr is not None:
                # A JP-present split has a proven suffix offset. For the
                # same-index EN-only form, require the exact movie token
                # at the corresponding JP-spine position.
                offset = n - len(s_jp_toks) if s_jp_toks is not None else 0
                split_events, _ = parse_txt.parse_tokens(st)
                movie_tokens = {
                    token: token + offset
                    for event in split_events if event.get("t") == "movie"
                    for token in [event["tok"]]
                    if (s_jp_toks is None or token > 0) and
                    0 <= token + offset < n and st[token] == jp_toks[token + offset]
                }
                if movie_tokens:
                    split_movie_sources.append((s_bnr, movie_tokens))
        if split_toks:
            en_toks, n_merged = merge_split_tokens(jp_toks, en_toks, split_toks)
            if n_merged:
                stats["split_merged"] = n_merged

    hyb: list[str] = []
    notes: dict[str, int] = {}
    for j, jt in enumerate(jp_toks):
        et = en_toks[j] if en_toks is not None and j < len(en_toks) else None
        t, note = hybrid_token(jt, et)
        hyb.append(t)
        notes[note] = notes.get(note, 0) + 1
    if en_toks is not None and len(en_toks) > len(jp_toks):
        notes["tail_dropped"] = len(en_toks) - len(jp_toks)
    if en_toks is not None and len(en_toks) < len(jp_toks):
        warnings.append(f"en short by {len(jp_toks) - len(en_toks)} tokens;"
                        " jp payload kept")

    jp_events, _ = parse_txt.parse_tokens(jp_toks)
    events, hwarn = parse_txt.parse_tokens(hyb)
    warnings.extend(hwarn)
    # Structural sanity: substitution preserves shape, so the hybrid event
    # stream must mirror the spine 1:1. Replay the spine's classification
    # onto the hybrid stream (EN name tokens can fail JP-side latch
    # validation — "Setsuna's Mother" carries an apostrophe — and a
    # mislatched name would corrupt every following speaker).
    if len(events) != len(jp_events):
        warnings.append(f"event drift: hybrid {len(events)} vs jp "
                        f"{len(jp_events)}; spine replay skipped")
    else:
        _replay_spine(jp_events, events, warnings, speaker_map=speaker_map)

    # ---- manuscript pass: complete EN text for display lines ----
    if mao_lines:
        disp = [e for e in jp_events if e.get("t") in ("say", "narrate")]
        hyb_disp = [e for e in events if e.get("t") in ("say", "narrate")]
        if len(hyb_disp) != len(disp):
            warnings.append("hybrid/jp display drift; manuscript pass "
                            "skipped")
            stats["fallback"] = len(hyb_disp)
        else:
            stats.update(_manuscript_pass(
                events, [e.get("text") or "" for e in disp],
                mao_lines, use_en=False, warnings=warnings,
                mao_parts=mao_parts))
        stats["options"] = _choice_pass(events, mao_lines, jp_events=jp_events)
    else:
        stats["fallback"] = sum(1 for e in events
                                if e.get("t") in ("say", "narrate"))
    annotate_movie_flags(events, en_bnr, split_movie_sources)
    return ({"script": "", "tokens": len(jp_toks), "events": events,
             "warnings": warnings}, stats)


def _replay_spine(jp_events: list[dict], hy_events: list[dict],
                  warnings: list[str],
                  speaker_map: dict[str, str] | None = None) -> None:
    """Force the hybrid event stream onto the JP spine's classification.

    The hybrid tokens preserve shape, but EN name payloads can fail the
    JP-tuned latch validator (apostrophes etc.) and flip latch/narrate or
    stale the following speaker. The spine is authoritative for WHAT each
    line is; the hybrid stream only contributes text.
    """
    name_votes: dict[str, dict[str, int]] = {}
    # pair by ordinal (lengths verified equal by the caller)
    for jp, hy in zip(jp_events, hy_events):
        t = jp["t"]
        if t == "latch":
            # Name payload: a hybrid event that is itself a latch may carry
            # the EN name in `text` (the reader's latch shape puts it in
            # `name`, but the resplit/census paths emit `text` rows too).
            # A hybrid *narrate* event never donates its text: that would
            # relatch narration as a speaker, so the JP spine name is
            # authoritative whenever the hybrid latch payload is empty.
            name = (hy.get("name") or "").strip()
            if not name and hy.get("t") == "latch":
                name = (hy.get("text") or "").strip()
            if not name:
                name = jp["name"].strip()
            name = _resolve_speaker_name(name, speaker_map)
            votes = name_votes.setdefault(jp["name"], {})
            votes[name] = votes.get(name, 0) + 1
            hy.clear()
            hy.update({"t": "latch", "name": name, "tok": jp["tok"]})
        elif t == "say":
            hy["t"] = "say"
            sp = ""
            if jp.get("speaker"):
                votes = name_votes.get(jp["speaker"])
                sp = max(votes, key=votes.get) if votes else jp["speaker"]
            sp = _resolve_speaker_name(sp, speaker_map)
            hy["speaker"] = sp
            if "tok" not in hy:
                hy["tok"] = jp["tok"]
        elif t == "narrate":
            hy["t"] = "narrate"
            if "tok" not in hy:
                hy["tok"] = jp["tok"]
        elif t == "choice":
            jpo, hyo = jp.get("options") or [], hy.get("options") or []
            if len(jpo) != len(hyo):
                warnings.append(f"option count drift at tok {jp.get('tok')}"
                                f" ({len(jpo)} jp vs {len(hyo)} en)")
            opts = []
            for k, jo in enumerate(jpo):
                ho = hyo[k] if k < len(hyo) else {}
                opts.append({"n": jo["n"], "goto": jo["goto"],
                             "text": ho.get("text") or jo["text"]})
            hy.clear()
            hy.update({"t": "choice", "options": opts, "tok": jp["tok"]})
        else:
            # image/anim/filter/movie/jump/layer: structural passthrough
            # (classify_bare-guarded substitution) — copy spine fields
            hy.clear()
            hy.update(jp)


def pak_entry(data: bytes, name: str) -> bytes | None:
    try:
        e = {x.name: x for x in kcap.read_index(data)
             if not x.is_folder}[name]
    except KeyError:
        return None
    t = data[e.offset:e.offset + e.length]
    if e.is_compressed:
        orig, lz = lzss.split_datahdr(t)
        t = lzss.decompress(lz, orig)
    return t


def txt_entry(data: bytes, script: str) -> bytes | None:
    return pak_entry(data, script + ".txt")


def main() -> None:
    argv = sys.argv[1:]
    *paks, mao_dir, ir_dir = argv
    os.makedirs(ir_dir, exist_ok=True)
    jp_pak, en_paks = paks[0], paks[1:]
    jp_data = open(jp_pak, "rb").read()

    # later paks override (mirrors build.py: special beats main stub)
    en_txts: dict[str, bytes] = {}
    en_bnrs: dict[str, bytes] = {}
    for p in en_paks:
        d = open(p, "rb").read()
        for e in kcap.read_index(d):
            if e.is_folder:
                continue
            t = d[e.offset:e.offset + e.length]
            if e.is_compressed:
                orig, lz = lzss.split_datahdr(t)
                t = lzss.decompress(lz, orig)
            if e.name.endswith(".txt"):
                en_txts[e.name[:-4]] = t
            elif e.name.endswith(".bnr"):
                en_bnrs[e.name[:-4]] = t

    jp_scripts = sorted({e.name[:-4] for e in kcap.read_index(jp_data)
                         if not e.is_folder and e.name.endswith(".txt")})
    # Engine-internal files that live in script.pak but are NOT scenarios:
    # catch/catch2/catch3 are title/menu test screens (catch_*.tga art),
    # 9999 is the flag-init/debug script (23 bare targets, no story), and
    # LF3 is the Japanese sample/digital-novel test scene ("サンプル",
    # "ループします").  Emitting them added 5 fake scripts + 2 fake choices.
    ENGINE_INTERNAL = {"catch", "catch2", "catch3", "9999", "LF3"}
    jp_scripts = [s for s in jp_scripts if s not in ENGINE_INTERNAL]
    # The JP pak is the spine: the patched exe routes only through its
    # script set. MAO's EN-only `NNNN_N` files (2031_2 etc.) are toolchain
    # splits of branch content that the JP base files carry inline — no JP
    # script targets them (corpus-verified), so they are not emitted.
    # Standalone EN-only ids (5200/7000-class omake) stay: the exe's extra
    # menus launch them directly, and data/terminals.json pins them.
    emit = set(jp_scripts) | {
        s for s in en_txts
        if s not in jp_scripts and not re.fullmatch(r"\d{4}_\d+", s)
    }
    # EN paks can carry copies of the engine-internal names too.
    emit -= ENGINE_INTERNAL
    has_mao = bool(mao_dir) and os.path.isdir(mao_dir)
    if has_mao:
        g_spk = global_speaker_map(mao_dir)
    elif en_txts:
        g_spk = build_pak_speaker_map([
            (txt_entry(jp_data, s), en_txts[s])
            for s in jp_scripts if s in en_txts
        ])
    else:
        g_spk = {}
    index: list[str] = []
    tot_man = tot_fb = tot_rej = tot_split = 0
    for script in sorted(emit):
        jp_txt = txt_entry(jp_data, script)
        en_txt = en_txts.get(script)
        split_names = sorted(
            (int(m.group(1)), s)
            for s in en_txts
            if (m := re.fullmatch(re.escape(script) + r"_(\d+)", s))
        )
        en_splits = [
            (en_txts[s], en_bnrs.get(s), txt_entry(jp_data, s))
            for _, s in split_names
        ] or None
        parts = manuscript_parts(mao_dir, script) if has_mao else None
        mao = [l for p in parts for l in p] if parts else None
        spk_map = (speaker_name_map(mao, fallback_map=g_spk)
                   if mao else (g_spk or None))
        ir, stats = build_script_ir(jp_txt, en_txt, mao, mao_parts=parts,
                                    speaker_map=spk_map,
                                    en_bnr=en_bnrs.get(script),
                                    en_splits=en_splits)
        # A JP-only script bypasses the hybrid pass. Its movie tokens refer
        # directly to the matching JP bytecode, including shared unlock flags.
        if en_txt is None and any(e["t"] == "movie" for e in ir["events"]):
            annotate_movie_flags(ir["events"], pak_entry(jp_data, script + ".bnr"))
        ir["script"] = script
        tot_man += stats["manuscript"]
        tot_fb += stats["fallback"]
        tot_rej += stats.get("rejoined", 0)
        tot_split += stats.get("split_merged", 0)
        with open(os.path.join(ir_dir, script + ".json"), "w",
                  encoding="utf-8") as f:
            json.dump(ir, f, ensure_ascii=False, indent=1)
        index.append(script)
        if ir["warnings"]:
            print(f"      WARN {script}: {'; '.join(ir['warnings'])}")
    with open(os.path.join(ir_dir, "index.json"), "w",
              encoding="utf-8") as f:
        json.dump(index, f)
    split_note = f", {tot_split} split tokens merged" if tot_split else ""
    print(f"ir: {len(index)} jp-spine scripts; display text: "
          f"{tot_man} manuscript + {tot_fb} en-token fallback "
          f"({tot_rej} tail fragments rejoined{split_note})")


if __name__ == "__main__":
    main()
