"""Build BGM cue table from en.pak .bnr bytecode (static, no game run).

Finding (tools/proto_bgm_report.md): LSCR statement with opcode (4,158)
is a BGM play; pushes[0] = track (BGM_%03d; engine derives _a/_b loop
pair or solo file); pushes[1] = fade (60 Hz frames); pushes[3] = volume
(0..255, emitted when != 255). Opcode (4,159) [fade] is the primary
StopBGM (1,257 uses in en_main.pak); shape (-2,1,255)+(4,5),(3,X),(4,158)
is also an explicit stop. Opcode (4,161) [vol, fade] adjusts active BGM
volume. Engine otherwise sustains BGM across files.

Placement: with `--jp` the .bnr `(3,X)` line labels anchor each play to the
JP-spine event exactly (tools/bnr_anchor.py); without it, the
`stmt/n_stmts * m` fractional guess is used (accurate to the scene, ±a few
lines within it). With JP data, split fragments also contribute their
high-confidence inline BGM cues to the base script's lookup timeline.

Output (build artifact, NOT committed game content - only track numbers +
event indices, like flow.json option labels):
  {version: 1, cues: {script: [{ev, track?, stop?, vol?, fade?}, ...]}}
Files with no cue inherit prior BGM (player must NOT stop on file change).

Usage:
  python3 build_bgm.py MAIN_EN_PAK [SPECIAL_EN_PAK] OUT_JSON
  python3 build_bgm.py --selftest   (synthetic opcode check, no game)
"""

from __future__ import annotations

import json
import os
import re
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import kcap  # noqa: E402
import lzss  # noqa: E402
import parse_txt  # noqa: E402
import bnr_anchor  # noqa: E402
from decode_bnr import iter_decoded_splits  # noqa: E402
from proto_bgm import (  # noqa: E402
    code_off, find_bgm, find_bgm_vol, frames_to_ms, load_bnr,
)


def scene_events(txt_payload: bytes):
    toks = parse_txt.split_tokens(txt_payload)
    events, _ = parse_txt.parse_tokens(toks)
    return events


def track_set(game_dir: str | None) -> set[int]:
    """Track numbers present in main + IC BGM.PAKs (XOR-0xFF names)."""
    import glob as _glob
    have: set[int] = set()
    if not game_dir:
        return have
    for pak in [os.path.join(game_dir, "BGM.PAK"),
                os.path.join(game_dir, "IC", "BGM.PAK")]:
        for p in _glob.glob(pak):
            try:
                with open(p, "rb") as f:
                    data = f.read()
                if data[:4] != b"LAC\x00":
                    continue
                (count,) = struct.unpack_from("<I", data, 4)
                for i in range(count):
                    raw = data[8 + i * 40:8 + i * 40 + 24]
                    s = bytes(b ^ 0xFF for b in raw.split(b"\x00")[0])
                    # Solo files are BGM_NNN.OGG (no _A/_B suffix), so match
                    # the numeric prefix rather than splitting on "_".
                    m = re.match(r"BGM_(\d+)", s.decode())
                    if m:
                        have.add(int(m.group(1)))
            except OSError:
                pass
    return have


def build(paks: list[str], game_dir: str | None = None,
          jp_path: str | None = None) -> dict:
    with open(paks[0], "rb") as f:
        main = f.read()
    # script -> (pak_data, wins): later paks override (mirrors build.py)
    src: dict[str, bytes] = {}
    for pak_path in paks:
        with open(pak_path, "rb") as f:
            data = f.read()
        for e in kcap.read_index(data):
            if e.is_folder or not e.name.endswith(".bnr"):
                continue
            src[e.name[:-4]] = data
    _ = main
    have = track_set(game_dir)
    JPDATA: bytes | None = None
    if jp_path and os.path.isfile(jp_path):
        with open(jp_path, "rb") as f:
            JPDATA = f.read()
        print(f"bgm: exact anchors via {jp_path}")
    splits = list(iter_decoded_splits(src, JPDATA)) if JPDATA is not None else []
    replaced_stmts: dict[str, set[int]] = {}
    for _, base, _, replaced in splits:
        replaced_stmts.setdefault(base, set()).update(replaced)
    cues: dict[str, list[dict]] = {}
    n_play = n_stop = n_vol = 0
    missing_tracks: set[int] = set()
    for script in sorted(src):
        data = src[script]
        try:
            payload, _entry = load_bnr(data, script)
        except KeyError:
            continue
        plays, stops, n = find_bgm(payload)
        vols = find_bgm_vol(payload)
        # Exact anchors via the JP token spine (bnr_anchor); fractional
        # fallback without --jp.
        anchors: list[int] | None = None
        events: list[dict] = []
        if JPDATA is not None:
            try:
                e = {x.name: x for x in kcap.read_index(JPDATA)
                     if not x.is_folder}[script + ".txt"]
                txt = JPDATA[e.offset:e.offset + e.length]
                if e.is_compressed:
                    orig, lz = lzss.split_datahdr(txt)
                    txt = lzss.decompress(lz, orig)
                events = bnr_anchor.jp_spine_events(txt)
            except KeyError:
                events = []
            if events and bnr_anchor.has_sync(payload):
                anchors = bnr_anchor.anchor_stmts(
                    payload, bnr_anchor.next_event_map(events))
        if anchors is None:
            try:
                entries = {e.name: e for e in kcap.read_index(data)
                           if not e.is_folder}
                tentry = entries[script + ".txt"]
                txt = data[tentry.offset:tentry.offset + tentry.length]
                if tentry.is_compressed:
                    orig, lz = lzss.split_datahdr(txt)
                    txt = lzss.decompress(lz, orig)
                events = scene_events(txt)
            except KeyError:
                events = []
        m = len(events)
        replaced = replaced_stmts.get(script, set())
        rows: list[dict] = []
        for p in plays:
            if p["stmt"] in replaced:
                continue
            if anchors is not None:
                ev = anchors[p["stmt"]]
            else:
                frac = p["stmt"] / max(1, n)
                ev = min(m - 1, int(frac * m)) if m else 0
            # Track zero retains the legacy stop interpretation.
            row: dict = {"ev": ev, "fade": p["fade"], "_stmt": p["stmt"]}
            fade_ms = frames_to_ms(p["fade"] if p["fade"] is not None else 0)
            if fade_ms is not None:
                row["fadeMs"] = fade_ms
            if p["track"] == 0:
                rows.append({**row, "stop": True})
                n_stop += 1
                continue
            row["track"] = p["track"]
            if p.get("vol", 255) != 255:
                row["vol"] = p["vol"]
            if have and p["track"] not in have:
                row["missing"] = True
                missing_tracks.add(p["track"])
            rows.append(row)
            n_play += 1
        for s in stops:
            if s["stmt"] in replaced:
                continue
            if anchors is not None:
                ev = anchors[s["stmt"]]
            else:
                frac = s["stmt"] / max(1, n)
                ev = min(m - 1, int(frac * m)) if m else 0
            srow: dict = {"ev": ev, "_stmt": s["stmt"], "stop": True}
            if s.get("fade") is not None:
                srow["fade"] = s["fade"]
                fade_ms = frames_to_ms(s["fade"])
                if fade_ms is not None:
                    srow["fadeMs"] = fade_ms
            rows.append(srow)
            n_stop += 1
        for v in vols:
            if v["stmt"] in replaced:
                continue
            if anchors is not None:
                ev = anchors[v["stmt"]]
            else:
                frac = v["stmt"] / max(1, n)
                ev = min(m - 1, int(frac * m)) if m else 0
            vrow = {"ev": ev, "_stmt": v["stmt"],
                    "vol": v["vol"], "fade": v["fade"]}
            fade_ms = frames_to_ms(v["fade"])
            if fade_ms is not None:
                vrow["fadeMs"] = fade_ms
            rows.append(vrow)
            n_vol += 1
        # Statement order breaks ties at one event (plays were appended
        # before stops, so an event with both always stopped before).
        rows.sort(key=lambda r: (r["ev"], r["_stmt"]))
        for r in rows:
            del r["_stmt"]
        if rows:
            cues[script] = rows
    n_split = 0
    for _split, base, records, _replaced in splits:
        split_cues = []
        for record in records:
            if record["conf"] != "high" or "bgm" not in record:
                continue
            cue = {"ev": record["ev"], **record["bgm"]}
            track = cue.get("track")
            if track is not None and have and track not in have:
                cue["missing"] = True
                missing_tracks.add(track)
            split_cues.append(cue)
        if split_cues:
            # Match BNR ordering at the resume event: the split's tail
            # runs before the base's continuation.
            cues[base] = sorted(split_cues + cues.get(base, []), key=lambda cue: cue["ev"])
            n_split += len(split_cues)
    print(f"bgm: {len(cues)} scripts, {n_play} plays, {n_stop} stops, {n_vol} vol cues"
          f" + {n_split} merged split cues")
    if missing_tracks:
        print(f"bgm: tracks cued but absent from BGM.PAKs: {sorted(missing_tracks)} "
              f"(player sustains previous BGM; see docs/QA.md)")
    return {"version": 1, "cues": cues}


def selftest() -> None:
    import struct
    # synthetic stream: 3 statements, middle one is a (4,158) play track 7
    def stmt(words):
        return words + [6, 30]
    words = stmt([5, 3, 1]) + stmt([5, 3, 7, 5, 3, -2 & 0xFFFFFFFF,
                                    5, 3, 1, 5, 3, 255, 4, 158]) + stmt([5, 3, 9])
    payload = b"LSCR" + struct.pack("<II", 0x14, 0) + b"\x00" * 16 + \
        struct.pack(f"<{len(words)}I", *words)
    plays, stops, n = find_bgm(payload)
    assert n == 3, n
    assert len(plays) == 1 and plays[0]["track"] == 7, plays
    assert not stops
    print("build_bgm selftest ok")


def main() -> None:
    if len(sys.argv) == 2 and sys.argv[1] == "--selftest":
        selftest()
        return
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(2)
    import argparse as _ap
    ap = _ap.ArgumentParser(description="build bgm.json from en.pak .bnr")
    ap.add_argument("paks", nargs="+",
                    help="MAIN_EN_PAK [SPECIAL_EN_PAK] OUT_JSON")
    ap.add_argument("--game", default=None,
                    help="installed game dir (for BGM.PAK availability flags)")
    ap.add_argument("--jp", default=None,
                    help="script.pak (JP spine) for exact (4,158) anchors")
    args = ap.parse_args()
    *paks, out = args.paks
    table = build(paks, args.game, args.jp)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(table, f)
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
