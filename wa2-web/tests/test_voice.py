"""Unit tests for tools/build_voice.py exact voice anchor chain (pure)."""

import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))

from build_voice import (  # noqa: E402
    jp_norm,
    load_mao_index,
    load_mao_lines,
    manuscript_files,
    match_jp_to_mao,
    match_mao_to_en,
    resolve_voice_key,
    speaker_name_map,
)


def test_jp_norm_strips_ruby_readings():
    # engine ruby <R surface|reading> keeps the surface only
    assert jp_norm("小難しい<R小難しい曲|こむずかしいの>ばっか") == \
        "小難しい小難しい曲ばっか"
    assert jp_norm("「そ、そう？」") == "そそう"
    assert jp_norm("………") == ""


def test_match_jp_to_mao_containment_and_gapfill():
    jp = ["こんにちは", "………", "さようなら"]
    mao = ["こんにちは", "………", "さようななら"]  # ellipsis row absent from
    # manuscript is absent -> gap fill must not invent it; delta differs
    got = match_jp_to_mao(jp, [m.replace("なら", "") for m in mao])
    assert got[0] == 0
    # exact same-length lists align 1:1 including empty rows
    got = match_jp_to_mao(jp, mao)
    assert got == {0: 0, 1: 1, 2: 2}


def test_match_jp_to_mao_merged_rows():
    # manuscript merges two JP rows into one line
    jp = ["春希だ", "雪菜だ"]
    mao = ["春希だ、雪菜だ", "次の行"]
    got = match_jp_to_mao(jp, mao)
    assert got[0] == 0 and got[1] == 0


def test_match_mao_to_en_first_event_wins():
    mao_en = ["wait for me and also go home", "next line"]
    mao_jp = ["", ""]
    # first two fragments of line 0, then line 1
    events = [("wait", ""), ("for me", ""), ("next line", "")]
    j2e, e2j = match_mao_to_en(mao_en, mao_jp, events)
    assert j2e == {0: 0, 1: 2}
    assert e2j == {0: 0, 1: 0, 2: 1}


def test_match_mao_to_en_jp_fallback_for_untranslated_events():
    # untranslated (JP) engine events match via the manuscript Japanese
    mao_en = ["", ""]
    mao_jp = ["春希だよ", "雪菜だよ"]
    events = [("", jp_norm("「春希だよ」")), ("", jp_norm("雪菜だよ"))]
    j2e, _e2j = match_mao_to_en(mao_en, mao_jp, events)
    assert j2e == {0: 0, 1: 1}


def test_resolve_voice_key_family_base():
    main = {"1008_0199", "2031_0612", "2031_0000"}
    ic = {"1002_0000", "1006_0534"}
    assert resolve_voice_key("1008", 199, main, ic) == "1008_0199"
    assert resolve_voice_key("1008_020", 199, main, ic) == "1008_0199"
    assert resolve_voice_key("2031_3", 612, main, ic) == "2031_0612"
    assert resolve_voice_key("1002", 0, main, ic) == "ic/1002_0000"
    assert resolve_voice_key("1006_2", 534, main, ic) == "ic/1006_0534"
    # unknown everywhere -> None (unvoiced, never a guess)
    assert resolve_voice_key("4009", 0, main, ic) is None
    # main pak wins over ic on ambiguity
    both_main = main | {"1002_0000"}
    assert resolve_voice_key("1002", 0, both_main, ic) == "1002_0000"


def test_speaker_name_map_majority_vote():
    lines = ([{"speakerJa": "春希", "speakerEn": "Haruki"}] * 10 +
             [{"speakerJa": "武也", "speakerEn": "Takeya"}] * 5 +
             [{"speakerJa": "朋", "speakerEn": "Tomo"}] * 4)
    got = speaker_name_map(lines)
    assert got["武也"] == "Takeya"
    assert got["朋"] == "Tomo"
    assert got["春希"] == "Haruki"


def test_speaker_name_map_rejects_ambiguous_and_thin_votes():
    lines = ([{"speakerJa": "謎", "speakerEn": "A"}] * 3 +
             [{"speakerJa": "謎", "speakerEn": "B"}] * 3 +
             [{"speakerJa": "脇", "speakerEn": "Extra"}] * 2)
    got = speaker_name_map(lines)
    assert "謎" not in got  # 50/50 split: stay on the JP name
    assert "脇" not in got  # fewer than 3 votes


def test_speaker_name_map_maps_fullwidth_unknown_tag():
    # 1001/1007 latches carry `？？？`; the UI must never show it beside
    # EN cast names.
    assert speaker_name_map([])["？？？"] == "???"


def _mk_mao(tmp: str, files: dict[str, str], idx: list[dict]) -> dict:
    import json
    with open(os.path.join(tmp, "index.json"), "w") as f:
        json.dump({"routes": [{"scripts": idx}]}, f)
    for name, tag in files.items():
        with open(os.path.join(tmp, name), "w") as f:
            json.dump({"lines": [
                {"japanese": tag, "english": tag,
                 "speakerJa": tag.upper(), "speakerEn": tag.upper()}
            ]}, f)
    return load_mao_index(tmp)


def test_manuscript_files_includes_numeric_continuations():
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        idx = _mk_mao(tmp, {"coda-3906.json": "a", "coda-3906_2.json": "b",
                            "coda-3907.json": "x"},
                      [{"id": "3906", "file": "coda-3906.json"},
                       {"id": "3906_2", "file": "coda-3906_2.json"},
                       {"id": "3907", "file": "coda-3907.json"}])
        got = [os.path.basename(p) for p in manuscript_files(idx, "3906")]
        assert got == ["coda-3906.json", "coda-3906_2.json"]
        assert [os.path.basename(p) for p in manuscript_files(idx, "3907")] \
            == ["coda-3907.json"]


def test_load_mao_lines_joins_continuations_for_speaker_votes():
    """3906's 武也/朋 live only in coda-3906_2.json: the join must see them."""
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        import json
        with open(os.path.join(tmp, "index.json"), "w") as f:
            json.dump({"routes": [{"scripts": [
                {"id": "3906", "file": "coda-3906.json"},
                {"id": "3906_2", "file": "coda-3906_2.json"},
            ]}]}, f)
        with open(os.path.join(tmp, "coda-3906.json"), "w") as f:
            json.dump({"lines": [
                {"speakerJa": "春希", "speakerEn": "Haruki", "japanese": "a",
                 "english": "a"}] * 5}, f)
        with open(os.path.join(tmp, "coda-3906_2.json"), "w") as f:
            json.dump({"lines": [
                {"speakerJa": "武也", "speakerEn": "Takeya", "japanese": "b",
                 "english": "b"}] * 4 +
                [{"speakerJa": "朋", "speakerEn": "Tomo", "japanese": "c",
                  "english": "c"}] * 3}, f)
        import build_voice
        idx = build_voice.load_mao_index(tmp)
        lines = load_mao_lines(idx, "3906")
        assert len(lines) == 12
        got = speaker_name_map(lines)
        assert got["武也"] == "Takeya" and got["朋"] == "Tomo"
        assert got["春希"] == "Haruki"


def test_chars_from_payload_maps_character_slot_by_exact_anchor():
    import struct
    from build_voice import chars_from_payload

    def stmt(words):
        return words + [6, 30]

    words = (stmt([5, 3, 0, 5, 3, 256, 5, 3, 0, 5, 3, 0, 5, 3, 7,
                  4, 138])
             + stmt([3, 0, 4, 131]))
    payload = (b"LSCR" + struct.pack("<II", 0x14, 0) + b"\x00" * 16
               + struct.pack(f"<{len(words)}I", *words))
    assert chars_from_payload(payload, [0]) == {"0": 0}
    # An out-of-range label is skipped instead of guessed.
    assert chars_from_payload(payload, []) == {}


def test_match_jp_to_mao_short_beat_prefers_exact_next_row():
    # A short reply that is a substring of the previous speaker's row must
    # map to its own (exact) row, not to the neighbour's row.
    jp = ["あのこれはどうだろうか", "どうだ", "つぎのしゃべり"]
    mao = ["あのこれはどうだろうか", "どうだ", "つぎのしゃべり"]
    assert match_jp_to_mao(jp, mao) == {0: 0, 1: 1, 2: 2}
    # same shape, short beat strictly inside the previous row
    jp = ["あのこれはどうだろうか", "これ", "つぎのしゃべり"]
    mao = ["あのこれはどうだろうか", "これ", "つぎのしゃべり"]
    assert match_jp_to_mao(jp, mao) == {0: 0, 1: 1, 2: 2}


def test_match_jp_to_mao_short_beat_merged_row_still_contains():
    # No exact row exists: the beat is folded into the neighbour's row, so
    # the local containment fallback still applies.
    jp = ["あのこれはどうだろうか", "これ", "つぎのしゃべりです"]
    mao = ["あのこれはどうだろうか", "つぎのしゃべりです"]
    got = match_jp_to_mao(jp, mao)
    assert got[1] == 0 and got[2] == 1


def test_voice_anchors_beyond_3_stmts_144_130_and_vols(monkeypatch):
    import struct
    import build_voice

    def stmt(words):
        return words + [6, 30]

    # Voice 0 anchored 6 statements ahead on (4,144); voice 1 anchored on (4,130);
    # voice 2 stops before stealing later voice's token when separated by (4,138);
    # both carry attenuated per-line volumes.
    words = (
        stmt([5, 3, 2, 5, 3, 128, 5, 3, 0, 5, 3, 0, 5, 3, 10, 4, 138])
        + stmt([4, 195])
        + stmt([4, 185])
        + stmt([4, 170])
        + stmt([4, 146])
        + stmt([4, 154])
        + stmt([3, 0, 4, 144])
        + stmt([5, 3, 15, 5, 3, 80, 5, 3, 0, 5, 3, 0, 5, 3, 11, 4, 138])
        + stmt([3, 1, 4, 130])
    )
    payload = (b"LSCR" + struct.pack("<II", 0x14, 0) + b"\x00" * 16
               + struct.pack(f"<{len(words)}I", *words))
    monkeypatch.setattr(build_voice, "load_bnr", lambda *_a: (payload, None))
    assert build_voice.anchor_toks(b"", "syn") == [0, 1]
    assert build_voice.voice_vols(b"", "syn") == [128, 80]
    assert build_voice.chars_from_payload(payload, [0, 1]) == {"0": 2, "1": 15}


# ------------------------------- MAO `_N` split voice records ---


def _lscr(words: list[int]) -> bytes:
    import struct
    return (b"LSCR" + struct.pack("<II", 0x14, 0) + b"\x00" * 16
            + struct.pack(f"<{len(words)}I", *words))


def _stmt(words: list[int]) -> list[int]:
    return words + [6, 30]


def _pak(entries: dict[str, bytes]) -> bytes:
    """Minimal uncompressed KCAP archive holding `entries`."""
    import struct
    names = list(entries)
    header = b"KCAP" + struct.pack("<III", 0, 0, len(names))
    table = b""
    payload = b""
    off = 16 + 44 * len(names)
    for name in names:
        data = entries[name]
        raw = name.encode("cp932")
        table += struct.pack("<I", 0) + raw.ljust(24, b"\x00")[:24]
        table += struct.pack("<IIII", 0xFFFFFFFF, 0x0000FFFF, off + len(payload),
                             len(data))
        payload += data
    return header + table + payload


def test_split_voice_anchors_merges_mao_only_split_into_base():
    # A MAO `_N` split has no IR of its own (its .txt is absent from
    # script.pak), so its (4,138) stream must be anchored onto the base
    # spine. 2504_2's voice records cover the segment the base never
    # addresses; dropping them silences the whole split segment.
    from build_voice import split_voice_anchors

    base_bnr = _lscr(_stmt([5, 3, 0, 4, 131]))
    split_bnr = _lscr(
        # chr 2, vol 256, pad 0, pad 0, NNN 900 -> label token 2 (2nd line)
        _stmt([5, 3, 2, 5, 3, 256, 5, 3, 0, 5, 3, 0, 5, 3, 900, 4, 138])
        + _stmt([3, 2, 4, 131])
    )
    src = {"2504": _pak({"2504.bnr": base_bnr, "2504.txt": b",x"}),
           "2504_2": _pak({"2504_2.bnr": split_bnr,
                           "2504_2.txt": b",shorter"})}
    # base spine: two display lines -> token 2 is the SECOND event
    jp = _pak({"2504.txt": b",First.,Second."})
    got = split_voice_anchors(src, jp)
    assert got["2504"]["map"] == {"1": 900}
    assert got["2504"]["chars"] == {"1": 2}


def test_split_voice_anchors_skips_duplicate_split_copy():
    # 3901_2 ships a verbatim copy of 3901.txt. Its voice records repeat
    # the base's own, so merging would re-voice the same lines.
    from build_voice import split_voice_anchors

    same = b",B990000.tga,,bak,Kazusa"
    base_bnr = _lscr(_stmt([5, 3, 0, 4, 131]))
    split_bnr = _lscr(
        _stmt([5, 3, 0, 5, 3, 256, 5, 3, 0, 5, 3, 0, 5, 3, 3, 4, 138])
        + _stmt([3, 1, 4, 131])
    )
    src = {"3901": _pak({"3901.bnr": base_bnr, "3901.txt": same}),
           "3901_2": _pak({"3901_2.bnr": split_bnr, "3901_2.txt": same})}
    assert split_voice_anchors(src, _pak({"3901.txt": b",x"})) == {}


def test_split_voice_anchors_ignores_standalone_jp_split():
    # 1012_030_2 exists in script.pak and owns its own timeline; it must
    # not be folded into 1012_030.
    from build_voice import split_voice_anchors

    src = {"1012_030": _pak({"1012_030.bnr": _lscr(_stmt([3, 0, 4, 131]))}),
           "1012_030_2": _pak({"1012_030_2.bnr": _lscr(
               _stmt([5, 3, 0, 5, 3, 256, 5, 3, 0, 5, 3, 0, 5, 3, 5, 4, 138])
               + _stmt([3, 0, 4, 131]))})}
    jp = _pak({"1012_030.txt": b",x", "1012_030_2.txt": b",y"})
    assert split_voice_anchors(src, jp) == {}


@pytest.mark.skipif(
    not (os.environ.get("WA2_EN_PAK") and os.path.exists(
        os.environ.get("WA2_SCRIPT_PAK", ""))),
    reason="BYOA EN pak + JP script.pak not provided")
def test_2504_split_voice_covers_split_segment_corpus():
    # Regression: build_voice skipped `_N` splits (no ir/<split>.json), so
    # the 109 voice records the split owns never reached voicemap.json and
    # the whole 2504 split segment played silent.
    import kcap
    from build_voice import split_voice_anchors

    with open(os.environ["WA2_SCRIPT_PAK"], "rb") as f:
        jp = f.read()
    with open(os.environ["WA2_EN_PAK"], "rb") as f:
        en = f.read()
    src = {"2504": en, "2504_2": en}
    got = split_voice_anchors(src, jp)
    rows = got["2504"]["map"]
    assert len(rows) == 109
    assert min(int(e) for e in rows) == 731
    assert max(int(e) for e in rows) == 1044
    # Every anchored event is a hole the base .bnr's NNN values never
    # address: the split's records are the complement, not duplicates.
    assert len(set(rows.values())) == 109
    # The split's voice NNN values are the exact complement of the base's:
    # zero overlap, and together they cover the script's whole NNN range.
    # This is the invariant PARSING.md claims is pinned; nothing compared
    # the two sets until now.
    from proto_bgm import load_bnr, iter_statements, s32

    def nnns(script: str) -> set[int]:
        payload, _ = load_bnr(en, script)
        return {s32(p[4]) for _i, _o, p, ops, _r, _f in iter_statements(payload)
                if any(o == 4 and a == 138 for o, a in ops) and len(p) >= 5}

    base_nnns, split_nnns = nnns("2504"), nnns("2504_2")
    assert not (base_nnns & split_nnns), base_nnns & split_nnns
    assert base_nnns | split_nnns == set(range(440)), len(base_nnns | split_nnns)
    assert kcap.read_index(jp)


# ------------------------- split rows reach the voicemap (wiring) ---
#
# `split_voice_anchors` returning the right rows is not enough: the rows
# only reach voicemap.json through `_apply_split_rows`, which `main()`
# calls once per script. Disabling that call site (or its `continue`
# branch) leaves every unit test above green while the segment goes silent
# again, so pin the merge step itself.


def test_apply_split_rows_fills_holes_without_overwriting_base():
    from build_voice import _apply_split_rows

    rows: dict[str, object] = {"0": "2504_0000", "5": "2504_0005"}
    split_voice = {"2504": {"map": {"5": 999, "9": 900, "12": 901},
                            "chars": {"5": 0, "9": 2, "12": 2}}}
    added = _apply_split_rows("2504", rows, split_voice,
                              {"2504_0000", "2504_0005", "2504_0900",
                               "2504_0901"}, set())
    # event 5 already had a base key: the split must not re-voice it
    assert rows["5"] == "2504_0005"
    assert rows["9"] == "2504_0900" and rows["12"] == "2504_0901"
    assert added == 2


def test_apply_split_rows_skips_unresolvable_keys_and_missing_scripts():
    from build_voice import _apply_split_rows

    # Key 900 is absent from the archive, so it must not be emitted as a
    # bare number (that would be an audible wrong clip, not silence).
    rows: dict[str, object] = {}
    added = _apply_split_rows("2504", rows,
                              {"2504": {"map": {"9": 900}, "chars": {}}},
                              {"2504_0000"}, set())
    assert added == 0 and rows == {}
    # A script with no split rows is a no-op, not a KeyError.
    assert _apply_split_rows("1002", {}, {}, set(), set()) == 0


def test_apply_split_rows_carries_authored_attenuation():
    # (4,138) arg1 < 256 is per-line attenuation. A split line authored at
    # 128 must reach voicemap.vols, or it plays at full volume because the
    # base .bnr never covered it.
    from build_voice import _apply_split_rows

    rows: dict[str, object] = {}
    vol_rows: dict[str, int] = {}
    split_voice = {"2504": {"map": {"9": 900, "12": 901},
                            "chars": {"9": 2, "12": 2},
                            "vols": {"9": 128}}}
    _apply_split_rows("2504", rows, split_voice,
                      {"2504_0900", "2504_0901"}, set(), vol_rows)
    assert vol_rows == {"9": 128}, vol_rows
    # full-volume rows stay implicit
    assert "12" not in vol_rows


def test_split_voice_anchors_skips_non_line_targets():
    # The token spine can clamp a voice record onto a latch; emitting it
    # would point the player at an inert event and leave the real line
    # silent (1006 ev 2686).
    from build_voice import split_voice_anchors

    base_bnr = _lscr(_stmt([5, 3, 0, 4, 131]))
    split_bnr = _lscr(
        # label token 1 is the latch event; token 2 is the say line
        _stmt([5, 3, 2, 5, 3, 256, 5, 3, 0, 5, 3, 0, 5, 3, 900, 4, 138])
        + _stmt([3, 1, 4, 131])
    )
    src = {"1006": _pak({"1006.bnr": base_bnr, "1006.txt": b",base"}),
           "1006_2": _pak({"1006_2.bnr": split_bnr,
                           "1006_2.txt": b",shorter"})}
    # spine: token 1 narrate (event 0), token 2 latch (event 1),
    # token 3 say (event 2). The split labels token 1 -> event 0, a line,
    # so it is kept.
    jp = _pak({"1006.txt": b',Prose.,Haruki,"Line."'})
    got = split_voice_anchors(src, jp)
    assert got["1006"]["map"] == {"0": 900}

    # Now label the latch (token 2 -> event 1): the record must be dropped
    # rather than pointing the player at an inert event.
    split_latch = _lscr(
        _stmt([5, 3, 2, 5, 3, 256, 5, 3, 0, 5, 3, 0, 5, 3, 900, 4, 138])
        + _stmt([3, 2, 4, 131])
    )
    src2 = {"1006": _pak({"1006.bnr": base_bnr, "1006.txt": b",base"}),
            "1006_2": _pak({"1006_2.bnr": split_latch,
                            "1006_2.txt": b",shorter"})}
    assert split_voice_anchors(src2, jp).get("1006", {}).get("map", {}) == {}


def test_apply_split_rows_can_seed_a_script_with_no_base_rows():
    # The split may cover a script whose base .bnr produced nothing at all
    # (a base with no voice records at all); the call site must still
    # create the entry.
    from build_voice import _apply_split_rows

    rows: dict[str, object] = {}
    added = _apply_split_rows("2504", rows,
                              {"2504": {"map": {"9": 900}, "chars": {}}},
                              {"2504_0900"}, set())
    assert added == 1 and rows == {"9": "2504_0900"}


def _lac(names: list[str]) -> bytes:
    """Minimal voice LAC archive.

    Layout is `LAC\0`, u32 count, then 40-byte records: 32-byte XOR-0xFF
    name (NUL padded) + u32 size + u32 offset. The name field is 32 bytes,
    not 24 — a 24-byte field silently truncates the key.
    """
    import struct
    table = b""
    payload = b""
    off = 8 + 40 * len(names)
    for name in names:
        raw = bytes(b ^ 0xFF for b in name.encode())
        table += raw.ljust(32, b"\x00")[:32]
        table += struct.pack("<II", 1, off + len(payload))
        payload += b"OggS"
    return b"LAC\x00" + struct.pack("<I", len(names)) + table + payload


def _ir_events(n: int) -> dict:
    """Minimal IR for `n` display lines (one say per token)."""
    return {"script": "syn", "tokens": n, "events": [
        {"t": "say", "tok": i, "text": f"line {i}", "speaker": "S"}
        for i in range(n)
    ], "warnings": []}


def test_main_writes_split_voice_rows_end_to_end(tmp_path):
    # End-to-end guard for the `main()` wiring. Every unit test above can
    # pass while `main()` forgets to call `_apply_split_rows`; that is
    # exactly the shape of the original bug (the helper did not exist and
    # the loop skipped splits), so drive the real CLI and read the JSON.
    import json
    import build_voice

    en = _pak({
        # base carries its own (4,138) for line 0; the loop skips a script
        # with no base voice records entirely.
        "2504.bnr": _lscr(
            _stmt([5, 3, 0, 5, 3, 256, 5, 3, 0, 5, 3, 0, 5, 3, 0, 4, 138])
            + _stmt([3, 0, 4, 131])),
        "2504.txt": b",base",
        # split owns the second line's voice: chr 2, vol 128 (attenuated),
        # NNN 900
        "2504_2.bnr": _lscr(
            _stmt([5, 3, 2, 5, 3, 128, 5, 3, 0, 5, 3, 0, 5, 3, 900, 4, 138])
            + _stmt([3, 2, 4, 131])),
        "2504_2.txt": b",shorter",
    })
    jp = _pak({"2504.txt": b",First.,Second."})
    voice = _lac(["2504_0000_00.OGG", "2504_0900_00.OGG"])
    vdir = tmp_path / "voice"
    vdir.mkdir()
    (vdir / "VOICE.PAK").write_bytes(voice)
    en_pak = tmp_path / "en.pak"
    en_pak.write_bytes(en)
    jp_pak = tmp_path / "jp.pak"
    jp_pak.write_bytes(jp)
    ir_dir = tmp_path / "ir"
    ir_dir.mkdir()
    (ir_dir / "2504.json").write_text(json.dumps(_ir_events(2)), "utf-8")
    out = tmp_path / "voicemap.json"

    argv = [str(en_pak), str(out), "--ir", str(ir_dir),
            "--jp", str(jp_pak), "--voice-dir", str(vdir)]
    old = sys.argv
    sys.argv = ["build_voice.py"] + argv
    try:
        build_voice.main()
    finally:
        sys.argv = old

    payload_out = json.loads(out.read_text("utf-8"))
    # event 1 is the split's own segment: it must carry the split's key
    assert payload_out["map"]["2504"]["1"] == "2504_0900"
    # and the split's authored attenuation must reach voicemap.vols, or the
    # line plays at full volume because the base .bnr never covered it
    assert payload_out["vols"]["2504"]["1"] == 128


def test_main_gives_a_split_only_script_its_voices(tmp_path):
    # A base .bnr with no (4,138) of its own must still receive its split's
    # voices. `main()`'s `if not recs: continue` short-circuited before the
    # split pass, making this path unreachable from the CLI even though a
    # helper test described it.
    import json
    import build_voice

    en = _pak({
        # base has no voice record at all
        "2504.bnr": _lscr(_stmt([3, 0, 4, 131])),
        "2504.txt": b",base",
        "2504_2.bnr": _lscr(
            _stmt([5, 3, 2, 5, 3, 256, 5, 3, 0, 5, 3, 0, 5, 3, 900, 4, 138])
            + _stmt([3, 2, 4, 131])),
        "2504_2.txt": b",shorter",
    })
    jp = _pak({"2504.txt": b",First.,Second."})
    vdir = tmp_path / "voice"
    vdir.mkdir()
    (vdir / "VOICE.PAK").write_bytes(_lac(["2504_0900_00.OGG"]))
    en_pak = tmp_path / "en.pak"
    en_pak.write_bytes(en)
    jp_pak = tmp_path / "jp.pak"
    jp_pak.write_bytes(jp)
    ir_dir = tmp_path / "ir"
    ir_dir.mkdir()
    (ir_dir / "2504.json").write_text(json.dumps(_ir_events(2)), "utf-8")
    out = tmp_path / "voicemap.json"

    old = sys.argv
    sys.argv = ["build_voice.py", str(en_pak), str(out), "--ir", str(ir_dir),
                "--jp", str(jp_pak), "--voice-dir", str(vdir)]
    try:
        build_voice.main()
    finally:
        sys.argv = old

    written = json.loads(out.read_text("utf-8"))["map"]
    assert written["2504"] == {"1": "2504_0900"}, written
