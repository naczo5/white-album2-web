"""Unit tests for .bnr decoding + nested-LAC audio names (synthetic, no assets)."""

import os
import struct
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))

HERE = os.path.dirname(__file__)
SCRIPT_PAK = os.environ.get("WA2_SCRIPT_PAK") or os.path.join(
    HERE, "..", "..", ".cache", "game", "script.pak")

from extract_assets import _pak_tag, decode_lac_name, voice_line_key  # noqa: E402
from proto_bgm import frames_to_ms, find_bgm, find_bgm_vol, find_se, iter_statements  # noqa: E402


def xor_name(s: str) -> bytes:
    return bytes(b ^ 0xFF for b in s.encode()) + b"\x00" * (24 - len(s))


def lscr_payload(words: list[int]) -> bytes:
    return b"LSCR" + struct.pack("<II", 0x14, 0) + b"\x00" * 16 + \
        struct.pack(f"<{len(words)}I", *[w & 0xFFFFFFFF for w in words])


def stmt(words: list[int]) -> list[int]:
    return words + [6, 30]


def pushes(*vals: int) -> list[int]:
    out: list[int] = []
    for v in vals:
        out.extend([5, 3, v & 0xFFFFFFFF])
    return out


def real_push(v: float) -> list[int]:
    return [5, 4, struct.unpack("<I", struct.pack("<f", v))[0]]


def test_sprite_show_folds_expression_and_rejects_unknown_values(monkeypatch):
    import decode_bnr
    body = (pushes(2, 115, 1000, 100000) + [6, 16, 6, 16]
            + pushes(1, 0, 256, 128) + [4, 155])
    monkeypatch.setattr(decode_bnr, "load_bnr",
                        lambda *_: (lscr_payload(stmt(body)), None))
    monkeypatch.setattr(decode_bnr.kcap, "read_index", lambda *_: [])
    rows = decode_bnr.decode_script(b"", "test")
    assert any(r.get("spr") == {"id": 2, "stem": "set101115", "pos": 1}
               for r in rows)
    assert not any("fadeMs" in r for r in rows)
    assert next(r for r in rows if "spr" in r)["sprStyle"] == {"layer": 0, "alpha": 255}
    assert next(r for r in rows if "spr" in r)["sprTransition"] == {"effect": 3, "durationMs": 0}
    for unknown in ([1, 1], [2, 1], [6, 16]):
        body[:0] = unknown
        assert not any("spr" in r for r in decode_bnr.decode_script(b"", "test"))
        del body[:len(unknown)]


def test_sprite_style_uses_evaluated_show_arguments():
    rows = _decode_syn(pushes(2, 1111, 1, 7, 0, 30, 96, 128) + [4, 154])
    sprite = next(r for r in rows if "spr" in r)
    assert sprite["sprStyle"] == {"layer": 7, "alpha": 96}
    assert sprite["sprTransition"] == {"effect": 0, "durationMs": 500}


@pytest.mark.parametrize("alpha, expected", [(-1, 0), (257, 255), (65537, 1)])
def test_sprite_alpha_clamps_after_signed_word_conversion(alpha, expected):
    rows = _decode_syn(pushes(2, 1111, 1, 7, alpha, 128) + [4, 155])
    sprite = next(r for r in rows if "spr" in r)
    assert sprite["sprStyle"] == {"layer": 7, "alpha": expected}


def test_sprite_hide_keeps_legacy_field_and_decodes_optional_timing():
    rows = _decode_syn(pushes(2, 0, 15) + [4, 156], pushes(3) + [4, 157])
    assert rows[0]["sprHide"] == 2
    assert rows[0]["sprHideTransition"] == {"effect": 0, "durationMs": 250}
    assert rows[1]["sprHide"] == 3
    assert "sprHideTransition" not in rows[1]


@pytest.mark.skipif(not os.path.isfile(SCRIPT_PAK),
                    reason="BYOA JP script.pak not present")
def test_corpus_sprite_show_numbers_and_positions():
    import decode_bnr
    with open(SCRIPT_PAK, "rb") as f:
        data = f.read()
    for sid, sprite in (
            ("1002", {"id": 10, "stem": "tak001111", "pos": 1}),
            ("1005", {"id": 2, "stem": "set101115", "pos": 1})):
        rows = decode_bnr.decode_script(data, sid)
        assert sum("spr" in row for row in rows) > 50
        assert any(row.get("spr") == sprite for row in rows)


def test_decode_lac_name_accepts_bgm_se_voice():
    assert decode_lac_name(xor_name("BGM_001_A.OGG")) == "BGM_001_A.OGG"
    assert decode_lac_name(xor_name("BGM_074.OGG")) == "BGM_074.OGG"
    assert decode_lac_name(xor_name("SE_0000.WAV")) == "SE_0000.WAV"
    assert decode_lac_name(xor_name("1008_199_04.OGG")) == "1008_199_04.OGG"


def test_decode_lac_name_rejects_garbage():
    assert decode_lac_name(b"\x01\x02\x03" + b"\x00" * 21) == ""
    assert decode_lac_name(b"noext" + b"\x00" * 19) == ""


def test_voice_line_key_accepts_variant_script_suffix():
    assert voice_line_key("1008_0199_04.OGG") == ("1008_0199", "OGG")
    # variant scripts can carry their own suffix before the line number
    assert voice_line_key("1008_020_0199_04.OGG") == ("1008_020_0199", "OGG")
    assert voice_line_key("not-a-voice.OGG") is None
    assert voice_line_key("1008_0199.OGG") is None


def test_find_bgm_play_shape():
    payload = lscr_payload(
        stmt([5, 3, 1]) +
        stmt([5, 3, 7, 5, 3, -2, 5, 3, 1, 5, 3, 255, 4, 158]))
    plays, stops, n = find_bgm(payload)
    assert n == 2
    assert len(plays) == 1 and plays[0]["track"] == 7
    assert plays[0]["fade"] == -2
    assert stops == []


def test_find_bgm_stop_shape_is_ops_based():
    # (4,5),(3,X),(4,158): stop even though pushes[0]=120 looks like a track
    payload = lscr_payload(
        stmt([5, 3, 120, 5, 3, 1, 5, 3, 255, 4, 5, 3, 10, 4, 158]))
    plays, stops, _ = find_bgm(payload)
    assert plays == []
    assert len(stops) == 1 and stops[0]["fade"] == 120


def test_find_bgm_channel_variant_is_play():
    payload = lscr_payload(
        stmt([5, 3, 20, 5, 3, 2, 5, 3, 0, 5, 3, 0, 6, 23, 4, 158]))
    plays, stops, _ = find_bgm(payload)
    assert len(plays) == 1 and plays[0]["track"] == 20
    assert plays[0]["vol"] == 0
    assert stops == []


def test_find_bgm_op159_stop_and_op161_vol():
    payload = lscr_payload(
        stmt([5, 3, 1, 5, 3, 120, 5, 3, 1, 5, 3, 255, 4, 158]) +
        stmt([5, 3, 40, 5, 3, 60, 4, 161]) +
        stmt([5, 3, 180, 4, 159]))
    plays, stops, n = find_bgm(payload)
    vols = find_bgm_vol(payload)
    assert n == 3
    assert len(plays) == 1 and plays[0]["track"] == 1 and plays[0]["vol"] == 255
    assert len(stops) == 1 and stops[0]["stmt"] == 2 and stops[0]["fade"] == 180
    assert len(vols) == 1 and vols[0] == {"stmt": 1, "off": vols[0]["off"], "vol": 40, "fade": 60}


def test_audio_fade_frames_convert_only_positive_durations():
    assert frames_to_ms(60) == 1000
    assert frames_to_ms(120) == 2000
    assert frames_to_ms(1) == 17
    assert frames_to_ms(0) is None
    assert frames_to_ms(-2) is None


def test_decode_bnr_op167_amb_vol():
    recs = _decode_syn(
        [5, 3, 2, 5, 3, 9700, 5, 3, 0, 5, 3, 1, 5, 3, 0, 5, 3, 1, 4, 165],
        [5, 3, 2, 5, 3, 150, 5, 3, 60, 4, 167],
        # 2411.bnr stmt 1033 shape: ch=3, vol=(255*30)/100=76, fade=60*4=240
        [5, 3, 3, 5, 3, 255, 5, 3, 30, 6, 18, 5, 3, 100, 6, 19,
         5, 3, 60, 5, 3, 4, 6, 18, 4, 167],
    )
    vols = [r["ambVol"] for r in recs if "ambVol" in r]
    assert vols == [
        {"ch": 2, "vol": 150, "fadeMs": 1000},
        {"ch": 3, "vol": 76, "fadeMs": 4000},
    ]


def test_find_se_shape():
    payload = lscr_payload(
        stmt([5, 3, 1001, 5, 3, 255, 4, 164]) +
        stmt([5, 3, 7, 5, 3, -2, 5, 3, 1, 5, 3, 255, 4, 158]))
    out = find_se(payload)
    assert len(out) == 1 and out[0]["se"] == 1001
    # BGM statement is not an SE statement
    assert out[0]["stmt"] == 0


def test_iter_statements_captures_float_pushes():
    zoom_bits = struct.unpack("<I", struct.pack("<f", 2.0))[0]
    payload = lscr_payload(
        stmt([6, 27, 5, 4, zoom_bits, 5, 3, 1000, 6, 18]))
    rows = list(iter_statements(payload))
    assert len(rows) == 1
    _idx, _off, _pushes, ops, _raw, floats = rows[0]
    assert (6, 27) in ops and (6, 18) in ops
    assert floats == [2.0]


def test_pak_tag_finds_nested_ic_disc_layout():
    assert _pak_tag("/g/IC/BGM.PAK", "/g") == "ic"
    assert _pak_tag("/g/disc1/IC/BGM.PAK", "/g") == "ic"
    assert _pak_tag("/g/disc1/BGM.PAK", "/g") == ""


def _decode_syn(*stmts: list[int]):
    from unittest.mock import patch
    import decode_bnr
    payload = lscr_payload(sum((stmt(s) for s in stmts), []))
    with patch.object(decode_bnr.kcap, "read_index", return_value=[]), patch.object(
        decode_bnr, "load_bnr", return_value=(payload, None),
    ):
        return decode_bnr.decode_script(b"", "syn")


def _img_row(recs, **kw):
    rows = [r for r in recs if r.get("layer") in ("bak", "grp") and "stems" in r]
    assert len(rows) == 1, recs
    for k, v in kw.items():
        assert rows[0][k] == v, rows[0]
    return rows[0]


def test_decode_img_op146_bak_sprclear_tod_default():
    recs = _decode_syn(pushes(1, 1001, 0, 60, 0, 0, 0) + [4, 146])
    _img_row(recs, layer="bak", sprClear=True, stems=["100100"])


def test_decode_img_op146_x0_fade_still_wipes_sprites():
    # (4,146) passes arg2=0 to 0x4167e0 regardless of X; X=0,Y=0 loads
    # B00000{tod}.tga (solid black) and still wipes standing sprites.
    recs = _decode_syn(pushes(1, 0, 0, 120, 0, 0, 0) + [4, 146])
    fade = [r for r in recs if "fadeMs" in r]
    assert len(fade) == 1
    assert fade[0]["sprClear"] is True
    assert fade[0]["layer"] == "bak"
    assert fade[0]["clear"] is True


def test_decode_img_op147_x0_fade_keeps_sprites():
    recs = _decode_syn(pushes(1, 0, 0, 120, 0, 0, 0) + [4, 147])
    fade = [r for r in recs if "fadeMs" in r]
    assert len(fade) == 1
    assert not fade[0].get("sprClear")
    assert fade[0]["layer"] == "bak"
    assert fade[0]["clear"] is True


def test_decode_img_op147_neg2_reuses_backdrop_never_clears():
    # WA2.exe 0x4168f1 (cmp ebx, 0xffffffec = -2*10+0) copies the previous BG
    # texture slot rather than clearing to black (1010_030 ev 848 Kazusa
    # reposition over b105813.tga).
    recs = _decode_syn(pushes(1, -2, 0, 30, 0, 0, 0) + [4, 147])
    reuse = [r for r in recs if r.get("bgReuse")]
    assert len(reuse) == 1
    assert reuse[0]["layer"] == "bak"
    assert reuse[0]["sprClear"] is False
    assert reuse[0]["fadeMs"] == 500
    assert not reuse[0].get("clear")


def test_decode_img_op146_neg2_reuses_backdrop_and_wipes_sprites():
    recs = _decode_syn(pushes(1, -2, 0, 15, 0, 0, 0) + [4, 146])
    reuse = [r for r in recs if r.get("bgReuse")]
    assert len(reuse) == 1
    assert reuse[0]["layer"] == "bak"
    assert reuse[0]["sprClear"] is True
    assert not reuse[0].get("clear")


def test_decode_img_ext_ops_225_226_227():
    # Extended bak/grp ops (WA2.exe 0x456130/0x4561c0/0x456250) carry float
    # zoom/angle + trailing wait arg after [effect, X, Y, fade, mode, px, py].
    recs = _decode_syn(pushes(1, 2006, 0, 120, 0, 0, 50, 0, 0) + [4, 225])
    _img_row(recs, layer="bak", sprClear=True, stems=["200600"], fadeMs=2000)

    recs = _decode_syn(pushes(1, 2006, 0, 60, 0, 0, 0, 0, 0) + [4, 226])
    _img_row(recs, layer="bak", sprClear=False, stems=["200600"], fadeMs=1000)

    recs = _decode_syn(pushes(1, 20020, 0, 120, 0, 0, 0, 0, 0) + [4, 227])
    row = _img_row(recs, layer="grp", sprClear=True, fadeMs=2000)
    assert "200200" in row["stems"]

    recs = _decode_syn(pushes(1, 0, 0, 90, 0, 0, 0, 0, 0) + [4, 225])
    clr = [r for r in recs if r.get("clear")]
    assert len(clr) == 1 and clr[0]["layer"] == "bak" and clr[0]["sprClear"] is True


def test_extended_image_camera_operands_are_attached_only_for_exact_shapes():
    import decode_bnr

    for op, number, layer in ((225, 2006, "bak"), (226, 2006, "bak"),
                              (227, 20020, "grp")):
        body = (pushes(1, number, 0, 60, 0, -80, 10)
                + real_push(1.25) + real_push(1.5) + real_push(12.5)
                + pushes(0) + [4, op])
        row = _img_row(_decode_syn(body), layer=layer)
        assert row["bgTransform"] == {
            "x": -80, "y": 10, "scaleX": 1.25,
            "scaleY": 1.5, "angle": 12.5,
        }

    # 10000 means "retain camera bank value" in the native camera; it is
    # stateful and is deliberately omitted from a standalone cue.
    sentinel = _img_row(_decode_syn(
        pushes(1, 2006, 0, 60, 0, 10000, 0)
        + real_push(1.25) + real_push(1.5) + real_push(0)
        + pushes(0) + [4, 225]))
    assert "bgTransform" not in sentinel

    # Android/native extended commands consume exactly 11 operands. Extra
    # values stay gated while the image stem can still be decoded from its
    # independently proven first four arguments.
    extra = _img_row(_decode_syn(
        pushes(1, 2006, 0, 60, 0, -80, 10)
        + real_push(1.25) + real_push(1.5) + real_push(0)
        + pushes(0, 1) + [4, 225]))
    assert "bgTransform" not in extra
    assert decode_bnr._extract_ext_bg_transform(
        pushes(1, 2006, 0, 60, 0, -80, 10)
        + real_push(1.25) + real_push(1.5) + real_push(0)
        + pushes(0, 1) + [4, 225]) is None
    tainted = (pushes(1, 2006, 0, 60, 0, -80, 10)
               + real_push(1.25) + real_push(1.5) + real_push(0)
               + pushes(0) + [1, 2, 4, 225])
    assert decode_bnr._extract_ext_bg_transform(tainted) is None


@pytest.mark.skipif(not os.environ.get("WA2_EN_PAK"),
                    reason="BYOA EN pak not provided")
def test_en_main_extended_image_transform_corpus_and_exact_operands():
    import decode_bnr
    import kcap
    from proto_bgm import load_bnr

    with open(os.environ["WA2_EN_PAK"], "rb") as f:
        data = f.read()
    op_counts = {225: 0, 226: 0, 227: 0}
    rows = total = 0
    for entry in kcap.read_index(data):
        if entry.is_folder or not entry.name.lower().endswith(".bnr"):
            continue
        payload, _ = load_bnr(data, entry.name[:-4])
        bodies = decode_bnr._stmt_bodies(payload)
        for statement, body in zip(iter_statements(payload), bodies):
            idx, offset, _pushes, ops, _raw, _floats = statement
            ext_ops = [a for o, a in ops if o == 4 and a in op_counts]
            if not ext_ops:
                continue
            rows += 1
            for op in ext_ops:
                op_counts[op] += 1
            total += decode_bnr._extract_ext_bg_transform(body) is not None
            if entry.name == "2001.bnr" and idx == 26:
                assert offset == 2888
                assert ext_ops == [225]
                assert decode_bnr._extract_ext_bg_transform(body) == {
                    "x": 0, "y": 0,
                    "scaleX": 1.2999999523162842,
                    "scaleY": 1.2999999523162842, "angle": 0,
                }

    assert rows == 486
    assert op_counts == {225: 445, 226: 0, 227: 41}
    assert total == 482  # four 10000 retain-camera statements are gated


@pytest.mark.skipif(not os.environ.get("WA2_EN_SPECIAL_PAK"),
                    reason="BYOA special EN pak not provided")
def test_en_special_extended_transform_retain_and_arity_cases_stay_gated():
    import decode_bnr
    import kcap
    from proto_bgm import load_bnr

    with open(os.environ["WA2_EN_SPECIAL_PAK"], "rb") as f:
        data = f.read()
    counts = {225: 0, 226: 0, 227: 0}
    rows = explicit = sentinel = noncanonical = 0
    for entry in kcap.read_index(data):
        if entry.is_folder or not entry.name.lower().endswith(".bnr"):
            continue
        payload, _ = load_bnr(data, entry.name[:-4])
        bodies = decode_bnr._stmt_bodies(payload)
        for statement, body in zip(iter_statements(payload), bodies):
            idx, offset, _pushes, ops, _raw, _floats = statement
            ext_ops = [a for o, a in ops if o == 4 and a in counts]
            if not ext_ops:
                continue
            rows += 1
            for op in ext_ops:
                counts[op] += 1
            values, _body_ops, tainted = decode_bnr._eval_stmt_body(body)
            transform = decode_bnr._extract_ext_bg_transform(body)
            if transform is not None:
                explicit += 1
            elif not tainted and any(v == 10000 for v in values[5:10]):
                sentinel += 1
            else:
                noncanonical += 1
            if entry.name == "6104.bnr" and idx == 981:
                assert offset == 51456
                assert len(values) == 14
                assert values[:11] == [1, 1060, 2, 120, 0, 0, 0,
                                       1.2000000476837158,
                                       1.2000000476837158, 0, 0]
                assert values[11:] == [1.0, 1.0, 3000]
                assert transform is None

    assert rows == 318
    assert counts == {225: 306, 226: 0, 227: 12}
    assert (explicit, sentinel, noncanonical) == (313, 3, 2)


def test_decode_img_op148_x0_fade_wipes_sprites():
    recs = _decode_syn(pushes(1, 0, 0, 120, 0, 0, 0) + [4, 148])
    fade = [r for r in recs if "fadeMs" in r]
    assert len(fade) == 1
    assert fade[0]["sprClear"] is True


def test_decode_img_op147_bak_keeps_sprites():
    recs = _decode_syn(pushes(1, 1001, 0, 60, 0, 0, 0) + [4, 147])
    _img_row(recs, layer="bak", sprClear=False, stems=["100100"])


def test_decode_img_op148_grp_sprclear():
    recs = _decode_syn(pushes(1, 10010, 0, 60, 0, 0, 0) + [4, 148])
    row = _img_row(recs, layer="grp", sprClear=True)
    assert "100100" in row["stems"]


def test_decode_tod170_push_list_sets_evening_stem():
    recs = _decode_syn(
        pushes(1) + [4, 170],
        pushes(1, 1001, 0, 60, 0, 0, 0) + [4, 146],
    )
    _img_row(recs, stems=["100101"])


def test_decode_tod170_via_bgm_stop_push():
    recs = _decode_syn(
        [4, 5, 3, 2, 4, 170],
        pushes(1, 1033, 0, 30, 0, 0, 0) + [4, 146],
    )
    _img_row(recs, stems=["103302"])


def test_decode_tod170_multiop_trailing_zero():
    recs = _decode_syn(
        pushes(447, 1600, 10, 0) + [6, 18, 6, 19, 4, 196, 4, 170, 6, 21],
        pushes(1, 1001, 0, 60, 0, 0, 0) + [4, 146],
    )
    _img_row(recs, stems=["100100"])


def test_decode_img_multiop_trailing_6_slice():
    recs = _decode_syn(
        pushes(9, 8, 1, 2001, 1, 45, 0, 0, 0)
        + [6, 18, 6, 19, 4, 196, 4, 148, 6, 21],
    )
    row = _img_row(recs, layer="grp")
    assert row["fadeMs"] == 750
    assert "200101" in row["stems"]


def test_decode_img_trailing_4_132_drop():
    recs = _decode_syn(
        pushes(1, 1001, 0, 60, 0, 0, 0, 99) + [4, 146, 4, 132],
    )
    _img_row(recs, stems=["100100"])


def test_decode_img_6_27_variant_slice():
    recs = _decode_syn(
        [2, 0, 6, 27, 6, 16]
        + pushes(1, 2, 3, 9, 8, 4, 7, 0, 0, 0)
        + [4, 148],
    )
    row = _img_row(recs, layer="grp")
    assert row["fadeMs"] == 117
    assert "908" in row["stems"]


def test_decode_img_3907_resolution_pushes():
    zoom = struct.unpack("<I", struct.pack("<f", 1.0))[0]
    recs = _decode_syn(
        pushes(1, 5010, 2, 90, 0, 0, 0)
        + [6, 23, 6, 18, 5, 4, zoom]
        + pushes(1280, 720)
        + [4, 146],
    )
    _img_row(recs, layer="bak", stems=["501020"], fadeMs=1500)


def test_decode_amb_channel_is_not_clamped_to_three():
    # 0x40f400 indexes 16 channel records (0x5e7360 stride 0x34, update loop
    # ends at 0x5e76ac); the corpus uses channels 0-6. Folding ch 5 onto ch 3
    # made unrelated sounds share one slot.
    recs = _decode_syn(pushes(5, 2210, 0, 0, 255, 0) + [4, 165])
    amb = [r for r in recs if "amb" in r]
    assert len(amb) == 1
    assert amb[0]["amb"] == {"se": 2210, "ch": 5, "vol": 255, "loop": False}
    stop = _decode_syn(pushes(6, 0) + [4, 166])
    assert [r for r in stop if "ambStop" in r][0]["ambStop"] == 6


def test_decode_amb_loop_volume_and_fade_args():
    # [ch, se, fade, loop, volume, mode]: loop=1 persists, volume is s[4].
    recs = _decode_syn(pushes(2, 3019, 30, 1, 80, 0) + [4, 165])
    amb = [r for r in recs if "amb" in r][0]["amb"]
    assert amb == {"se": 3019, "ch": 2, "vol": 80, "loop": True, "fadeMs": 500}


def test_channel_se_evaluates_operands_and_uses_opcode_specific_fades():
    recs = _decode_syn(
        pushes(1, 1) + [6, 16] + pushes(3019, -1, 1, 300, 0) + [4, 165],
        pushes(2, -10, -2) + [4, 167],
        pushes(1, 1) + [6, 16] + pushes(-2) + [4, 166],
    )
    assert [r["amb"] for r in recs if "amb" in r] == [
        {"ch": 2, "se": 3019, "vol": 255, "loop": True, "fadeMs": 250}]
    assert [r["ambVol"] for r in recs if "ambVol" in r] == [
        {"ch": 2, "vol": 0, "fadeMs": 500}]
    stop = next(r for r in recs if "ambStop" in r)
    assert stop["ambStop"] == 2 and "ambStopFadeMs" not in stop


def test_decode_amb_166_fade_out_stops_channel():    # (4,166) [ch, V] ends the channel. V is a fade-out duration (V>0,
    # often 300/360/420/480 in the corpus); V<=0 is an immediate stop.
    # 0x40f590 -> 0x4067a0(ch, target_volume=0, duration=V).
    for v in (0, 120, 360):
        recs = _decode_syn(pushes(5, v) + [4, 166])
        stops = [r for r in recs if "ambStop" in r]
        assert len(stops) == 1 and stops[0]["ambStop"] == 5, (v, recs)
        assert stops[0].get("ambStopFadeMs") == frames_to_ms(v)
        assert not [r for r in recs if "ambVol" in r]


def test_decode_rejects_multi_op_165_with_short_pushes():
    # Intro variant shape (4,5),(3,1),(4,165) has only 5 pushes; the pushes
    # belong to the earlier ops. Reading them as [ch,se,...] produced a fake
    # ch15 loop (SE 3019) in 1008_020/1009_020/etc.
    recs = _decode_syn(pushes(3019, 20, 1, 60, 0) + [4, 5, 3, 1, 4, 165])
    assert not [r for r in recs if "amb" in r]


def test_decode_165_prepare_replaces_channel_without_audible_play():
    recs = _decode_syn(pushes(2, 2210, 0, 0, 255, 1) + [4, 165])
    assert not [r for r in recs if "amb" in r]
    assert [r["ambPrepare"] for r in recs if "ambPrepare" in r] == [
        {"ch": 2, "se": 2210, "vol": 255, "loop": False}]


def test_decode_165_mode2_is_not_a_play():
    # Mode 2 starts a prepared handle; it cannot safely be emitted alone.
    recs = _decode_syn(pushes(0, 2210, 0, 0, 255, 2) + [4, 165])
    assert not [r for r in recs if "amb" in r]
    assert [r["ambStart"] for r in recs if "ambStart" in r] == [
        {"ch": 0, "vol": 255, "loop": False}]


def test_decode_165_prepared_start_uses_start_fade_not_prepare_fade():
    recs = _decode_syn(
        pushes(2, 2210, 120, 1, 0, 1) + [4, 165],
        pushes(2, 2210, 60, 1, 150, 2) + [4, 165],
    )
    assert recs[0]["ambPrepare"] == {
        "ch": 2, "se": 2210, "vol": 0, "loop": True,
    }
    assert "fadeMs" not in recs[0]["ambPrepare"]
    assert recs[1]["ambStart"] == {
        "ch": 2, "vol": 150, "loop": True, "fadeMs": 1000,
    }


def test_decode_rejects_out_of_range_channels():
    # (4,166)[120,0] is a duration/other shape, not channel 120. Clamping
    # would inject a fake ch15 stop.
    recs = _decode_syn(pushes(120, 0) + [4, 166])
    assert not [r for r in recs if "ambStop" in r]
    recs = _decode_syn(pushes(20, 2210, 0, 0, 255, 0) + [4, 165])
    assert not [r for r in recs if "amb" in r]


def test_split_records_anchor_to_base_token():
    # A MAO `_N` split's (3,X) label maps through the base JP spine's
    # next_event_map. 2504_2's grp CGs must land on base 2504 ev 730 etc.
    from decode_bnr import split_records
    payload = lscr_payload(
        stmt(pushes(1) + [4, 221])
        + stmt(pushes(1, 20490, 0, 90, 0, 0, 0) + [4, 148])
        + stmt([3, 730, 4, 144]),
    )
    recs = split_records(payload, [{"tok": 730}])
    assert {"ev": 0, "ero": True, "conf": "high"} in recs
    grp = [r for r in recs if r.get("layer") == "grp"]
    assert len(grp) == 1
    assert grp[0]["ev"] == 0
    assert "204900" in grp[0]["stems"]


def test_split_trailing_ero_exit_is_not_playback_evidence():
    from decode_bnr import split_records
    payload = lscr_payload(
        stmt(pushes(1) + [4, 221])
        + stmt([3, 10, 4, 131])
        + stmt(pushes(0, 0) + [4, 221]),
    )
    rows = split_records(payload, [{"tok": 10}])
    assert {"ev": 0, "ero": True, "conf": "high"} in rows
    assert {"ev": 0, "ero": False, "conf": "hypothesis"} in rows


def test_split_records_carry_bgm_and_ambience_into_base():
    # The split is never played on its own (no IR, absent from
    # scripts/index.json), so everything it carries must land on the base:
    # 2504_2's BGM play at its first line is what keeps the segment scored
    # after the base's ev-727 StopBGM. Merging images alone left it silent.
    from decode_bnr import split_records
    payload = lscr_payload(
        stmt(pushes(1) + [4, 221])
        + stmt(pushes(46, -2, 1, 255) + [4, 158])
        + stmt(pushes(0, 3012, 0, 0, 120, 0) + [4, 165])
        + stmt([3, 1, 4, 131])
    )
    recs = split_records(payload, [{"t": "say", "tok": 0},
                                         {"t": "say", "tok": 1}])
    bgm = [r for r in recs if "bgm" in r]
    assert bgm == [{"ev": 1, "bgm": {"fade": -2, "track": 46},
                    "conf": "high"}]
    amb = [r for r in recs if "amb" in r]
    assert amb and amb[0]["ev"] == 1 and amb[0]["amb"]["se"] == 3012


def test_split_records_carry_standing_sprites():
    # The old image-only merger emitted waits and ero too, so a wait/ero
    # assertion passes pre-fix and proves nothing. Standing sprites are a
    # family it dropped (1006 alone gains 207 spr records), so this fails
    # on the old code.
    from decode_bnr import split_records
    payload = lscr_payload(
        stmt(pushes(2, 1111, 1, 7, 0, 30, 96, 128) + [4, 154])
        + stmt([3, 1, 4, 131])
    )
    recs = split_records(payload, [{"t": "say", "tok": 0},
                                   {"t": "say", "tok": 1}])
    spr = [r for r in recs if "spr" in r]
    assert spr and spr[0]["spr"]["stem"] == "set001111"
    assert spr[0]["sprStyle"] == {"layer": 7, "alpha": 96}


def test_split_tail_without_a_native_continuation_is_reference_only():
    from decode_bnr import split_records
    payload = lscr_payload(
        stmt([3, 0, 4, 131])
        + stmt(pushes(180) + [4, 159])
        + stmt(pushes(90, 0, 0) + [4, 194])
        + stmt(pushes(0, 0, 0, 90, 0, 0, 0) + [4, 146])
        + stmt(pushes(0) + [4, 221])
    )
    rows = split_records(payload, [{"t": "say", "tok": 0}], native_payload=payload)
    assert [next(key for key in ("bgm", "wait", "clear", "ero") if key in row)
            for row in rows] == ["bgm", "wait", "clear", "ero"]
    assert all(r["ev"] == 0 and r["conf"] == "hypothesis" for r in rows)


def test_split_tail_recovers_native_anchor_for_matching_prefix():
    from decode_bnr import split_records
    stop = stmt(pushes(180) + [4, 159])
    wait = stmt(pushes(90, 0, 0) + [4, 194])
    label = stmt([3, 0, 4, 131])
    split = lscr_payload(label + stop + wait + wait)
    native = lscr_payload(label + stop + wait + stmt([3, 2, 4, 131]))
    events = [{"tok": 0, "t": "say"}, {"tok": 1, "t": "latch"}, {"tok": 2, "t": "say"}]
    rows = split_records(split, events, native_payload=native)
    assert rows == [
        {"ev": 2, "bgm": {"stop": True, "fade": 180, "fadeMs": 3000}, "conf": "high"},
        {"ev": 2, "wait": 90, "conf": "high"},
        {"ev": 2, "wait": 90, "conf": "hypothesis"},
    ]


def test_split_resume_replaces_only_the_base_call_prelude(tmp_path, monkeypatch):
    import json
    import build_bgm
    import decode_bnr

    start = stmt([3, 1, 4, 131])
    resume = stmt([3, 2, 4, 131])
    cleanup = stmt(pushes(1) + [4, 132]) + stmt(pushes(-1, 0) + [4, 143])
    wait = stmt(pushes(180, 0, 0) + [4, 194])
    stop = stmt(pushes(150) + [4, 159])
    play = stmt(pushes(41, -2, 1, 255) + [4, 158])
    tail = cleanup + wait + stop + stmt(pushes(0, 0) + [4, 221])
    continuation = wait + wait + play + resume
    en_pak = tmp_path / "en.pak"
    en_pak.write_bytes(_kcap({
        "2504.txt": b",One.,Two.,2504_2",
        "2504.bnr": lscr_payload(
            start + cleanup + wait + stmt(pushes(60) + [4, 159])
            + stmt([3, 3] + pushes(0) + [4, 1]) + continuation),
        "2504_2.bnr": lscr_payload(start + tail),
    }))
    jp_pak = tmp_path / "script.pak"
    jp_pak.write_bytes(_kcap({
        "2504.txt": b",One.,Two.",
        "2504.bnr": lscr_payload(start + tail + continuation),
    }))
    bnr_out = tmp_path / "bnr.json"
    monkeypatch.setattr(decode_bnr, "JPGAME", None)
    monkeypatch.setattr(sys, "argv",
                        ["decode_bnr.py", str(en_pak), str(bnr_out), "--jp", str(jp_pak)])
    decode_bnr.main()
    rows = json.loads(bnr_out.read_bytes())["recs"]["2504"]
    assert [r["wait"] for r in rows if "wait" in r] == [180, 180, 180]
    bgm = build_bgm.build([str(en_pak)], jp_path=str(jp_pak))["cues"]["2504"]
    assert bgm == [
        {"ev": 1, "stop": True, "fade": 150, "fadeMs": 2500},
        {"ev": 1, "track": 41, "fade": -2},
    ]
    assert bgm == [{"ev": r["ev"], **r["bgm"]} for r in rows if "bgm" in r]


@pytest.mark.skipif(
    not (os.environ.get("WA2_EN_PAK") and os.path.exists(SCRIPT_PAK)),
    reason="BYOA EN pak + JP script.pak not provided")
def test_2504_split_merge_scores_the_split_segment_corpus():
    # Regression: the base .bnr stops BGM at ev 727 and the split owns
    # everything after it. Decoding images only left the whole 2504 split
    # with no BGM cue at all (silent for ~330 lines).
    import bnr_anchor
    import decode_bnr
    import kcap
    import lzss
    with open(SCRIPT_PAK, "rb") as f:
        jp = f.read()
    entry = next(e for e in kcap.read_index(jp) if e.name == "2504.txt")
    txt = jp[entry.offset:entry.offset + entry.length]
    if entry.is_compressed:
        size, compressed = lzss.split_datahdr(txt)
        txt = lzss.decompress(compressed, size)
    with open(os.environ["WA2_EN_PAK"], "rb") as f:
        en = f.read()
    decode_bnr.JPGAME = jp
    try:
        base = decode_bnr.decode_script(en, "2504")
        payload, _ = decode_bnr.load_bnr(en, "2504_2")
        extra = decode_bnr.split_records(
            payload, bnr_anchor.jp_spine_events(txt))
    finally:
        decode_bnr.JPGAME = None
    # The base stops BGM at 727 and does not restart it before 1048; the
    # split's play must fill that hole.
    base_stop = [r["ev"] for r in base
                 if r.get("bgm", {}).get("stop") and r["ev"] == 727]
    assert base_stop, "fixture changed: 2504 ev-727 StopBGM missing"
    split_play = [r for r in extra
                  if r.get("bgm", {}).get("track") == 46]
    assert split_play and split_play[0]["ev"] == 730
    merged = sorted(base + extra, key=lambda r: r["ev"])
    scored = [r for r in merged
              if 727 < r["ev"] < 1048 and r.get("bgm", {}).get("track")]
    assert scored, "the 2504 split window has no BGM after the merge"


@pytest.mark.skipif(not os.environ.get("WA2_EN_PAK"), reason="BYOA EN pak not provided")
def test_2504_split_trailing_ero_exit_corpus():
    from decode_bnr import load_bnr, split_records
    payload, _ = load_bnr(open(os.environ["WA2_EN_PAK"], "rb").read(), "2504_2")
    stmts = list(iter_statements(payload))
    assert stmts[716][1] == 0x7a98 and (3, 1050) in stmts[716][3]
    assert stmts[721][1] == 0x7b68 and (4, 221) in stmts[721][3]
    if not os.path.exists(SCRIPT_PAK):
        pytest.skip("BYOA JP script.pak not present")
    import bnr_anchor
    import kcap
    import lzss
    with open(SCRIPT_PAK, "rb") as f:
        pak = f.read()
    entry = next(e for e in kcap.read_index(pak) if e.name == "2504.txt")
    txt = pak[entry.offset:entry.offset + entry.length]
    if entry.is_compressed:
        size, compressed = lzss.split_datahdr(txt)
        txt = lzss.decompress(compressed, size)
    native, _ = load_bnr(pak, "2504")
    rows = split_records(payload, bnr_anchor.jp_spine_events(txt), native_payload=native)
    assert {"ev": 730, "ero": True, "conf": "high"} in rows
    assert {"ev": 1048, "wait": 150, "conf": "high"} in rows
    assert {"ev": 1048, "ero": False, "conf": "high"} in rows


# ------------------------------------- weather / shake / calendar ops ---


def test_decode_weather_set_173():
    recs = _decode_syn(pushes(3, 10, 10, 128, 2, 0) + [4, 173])
    weather = [r for r in recs if "weather" in r]
    assert len(weather) == 1
    assert weather[0]["weather"] == {
        "mode": 3, "sx": 10, "sy": 10, "count": 128,
        "flag2": 2, "index": 0, "turb": 0,
    }
    assert weather[0]["conf"] == "high"


def test_decode_weather_set_173_has_no_seven_arg_turbulence_path():
    # Turbulence is arg 3 of SetWeather2 (0xe5), not (4,173). A leading
    # extra value is ignored by taking the last six; the test pins that the
    # old invented `turb = vals[6]` shape cannot reappear.
    recs = _decode_syn(pushes(99, 6, 10, 20, 30, 2, 0) + [4, 173])
    w = [r for r in recs if "weather" in r][0]["weather"]
    assert w["turb"] == 0
    assert (w["mode"], w["sx"], w["sy"], w["count"]) == (6, 10, 20, 30)


def test_decode_weather_set_173_expression_fused_args():
    # (6,22) OR and (6,23) negate sit between pushes; the stack evaluator
    # must fold them instead of dropping the expression words.
    recs = _decode_syn(
        [5, 3, 3, 5, 3, 256, 6, 22] + pushes(10, 10, 128, 2, 0) + [4, 173],
    )
    w = [r for r in recs if "weather" in r][0]["weather"]
    assert (w["mode"], w["sx"]) == (259, 10)

    recs = _decode_syn(
        [5, 3, 3, 5, 3, 2, 6, 23] + pushes(20, 256, 2, 0) + [4, 173],
    )
    w = [r for r in recs if "weather" in r][0]["weather"]
    assert (w["mode"], w["sx"], w["sy"]) == (3, -2, 20)


def test_decode_weather_change_174_changed_fields_only():
    recs = _decode_syn(pushes(30, 30, 128, -1000, 1) + [4, 174])
    weather = [r for r in recs if "weather" in r]
    assert len(weather) == 1
    assert weather[0]["weather"] == {"sx": 30, "sy": 30, "count": 128,
                                     "index": 1}


def test_decode_weather_change_174_all_unchanged_is_noop():
    recs = _decode_syn(
        pushes(-1000, -1000, -1000, -1000, -1000) + [4, 174])
    assert not [r for r in recs if "weather" in r]


def test_decode_weather_reset_175():
    recs = _decode_syn([4, 175])
    assert [r for r in recs if "weatherStop" in r] == [
        {"ev": 0, "weatherStop": True, "conf": "high"}
    ]


def test_decode_weather_set2_229_and_change2_230():
    # SetWeather2 (WA2.exe 0x4564b0) pushes 7 args with turbulence as arg 6.
    recs = _decode_syn(
        [5, 3, 6, 5, 3, 256, 6, 22] + pushes(3, 7, 90, 2, 1, 5) + [4, 229],
    )
    w = [r for r in recs if "weather" in r][0]["weather"]
    assert w == {
        "mode": 262, "sx": 3, "sy": 7, "count": 90,
        "flag2": 2, "index": 1, "turb": 5,
    }

    recs2 = _decode_syn(pushes(-1000, 12, -1000, -1000, 0, 8) + [4, 230])
    w2 = [r for r in recs2 if "weather" in r][0]["weather"]
    assert w2 == {"sy": 12, "index": 0, "turb": 8}


def test_decode_shake_150_all_proven_types_231_and_151_stop():
    recs = _decode_syn(pushes(9, 32, 30, 2, 32) + [4, 150])
    shake = [r for r in recs if "shake" in r]
    assert len(shake) == 1
    assert shake[0]["shake"] == {"type": 9, "strength": 32, "frames": 30, "direction": 2}

    recs = _decode_syn(pushes(1, 16, 20, 2, 32) + [4, 150])
    assert [r for r in recs if "shake" in r][0]["shake"]["type"] == 1

    # All 7 statically proven types decode cleanly; speed is preserved where used.
    for typ in (0, 2, 12, 13, 15):
        recs = _decode_syn(pushes(typ, 32, 30, 2, 64) + [4, 150])
        got = [r for r in recs if "shake" in r]
        assert len(got) == 1 and got[0]["shake"]["type"] == typ
        if typ in (0, 12, 13, 15):
            assert got[0]["shake"]["speed"] == 64

    # Scopes 0x100 (dialogue) and 0x200 (both) encode into the high bits of mode.
    recs = _decode_syn(pushes(0x200 | 9, 5, 30, 2, 32, 1) + [4, 231])
    assert [r for r in recs if "shake" in r][0]["shake"] == {
        "type": 9, "strength": 5, "frames": 30,
        "direction": 2, "speed": 32, "scope": 0x200, "wait": True,
    }
    recs_nowait = _decode_syn(pushes(9, 5, 30, 2, 32, 0) + [4, 231])
    assert [r for r in recs_nowait if "shake" in r][0]["shake"]["wait"] is False
    assert _decode_syn([4, 151]) == [{"ev": 0, "shakeStop": True, "conf": "high"}]

    # Unimplemented types or scopes stay gated.
    for bad in (3, 7, 99, 0x300 | 1):
        recs = _decode_syn(pushes(bad, 32, 30, 2, 32) + [4, 150])
        assert not [r for r in recs if "shake" in r]


def test_decode_calendar_203_computes_dow_and_handles_variants():
    recs = _decode_syn(pushes(2010, 11, 24, -1, 1) + [4, 203])
    cal = [r for r in recs if "cal" in r]
    assert len(cal) == 1
    assert cal[0]["cal"] == {"year": 2010, "month": 11, "day": 24,
                             "dow": 3, "display": True}

    # Explicit dow 7 is accepted only for non-displaying commands.
    recs = _decode_syn(pushes(2010, 11, 24, 7, 0) + [4, 203])
    assert [r for r in recs if "cal" in r][0]["cal"] == {"year": 2010, "month": 11, "day": 24, "dow": 7, "display": False}
    assert not [r for r in _decode_syn(pushes(2010, 11, 24, 7, 1) + [4, 203]) if "cal" in r]
    assert [r for r in _decode_syn(pushes(201, 1, 29, -1, 1) + [4, 203]) if "cal" in r]

    # 6-push variant: one trailing unproven word is ignored, not emitted.
    recs = _decode_syn(pushes(2013, 12, 25, -1, 1, 0) + [4, 203])
    assert [r for r in recs if "cal" in r][0]["cal"] == {
        "year": 2013, "month": 12, "day": 25, "dow": 3, "display": True,
    }


def test_decode_calendar_op0_else_header():
    # 3016.bnr @2148 starts `0,4` (OP0 ELSE), then push 2013, 1, 28, -1, 1.
    # The generic statement iterator misreads this as (4,5) + (3,2013) and
    # drops the year push; the local body evaluator must consume the OP0
    # header instead of treating its operand as a call opcode.
    recs = _decode_syn(
        [0, 4] + pushes(2013, 1, 28, -1, 1) + [4, 203],
    )
    assert [r for r in recs if "cal" in r][0]["cal"] == {
        "year": 2013, "month": 1, "day": 28, "dow": 1, "display": True,
    }

    # 2014.bnr @55748 has the same shape with 2010-12-18.
    recs = _decode_syn(
        [0, 4] + pushes(2010, 12, 18, -1, 0) + [4, 203],
    )
    assert [r for r in recs if "cal" in r][0]["cal"] == {
        "year": 2010, "month": 12, "day": 18, "dow": 6, "display": False,
    }


def test_decode_calendar_does_not_use_line_label_as_year():
    # (3,X) is a line-sync label, not the year. Without a year push the
    # 4-argument calendar must stay undecoded.
    recs = _decode_syn(
        pushes(12, 18, -1, 0) + [3, 2010, 4, 5, 4, 203],
    )
    assert not [r for r in recs if "cal" in r]


@pytest.mark.skipif(not os.path.isfile(SCRIPT_PAK),
                    reason="BYOA JP script.pak not present")
def test_corpus_calendar_op0_else_years_2014_3016():
    import decode_bnr

    with open(SCRIPT_PAK, "rb") as f:
        data = f.read()
    cals_2014 = [r["cal"] for r in decode_bnr.decode_script(data, "2014")
                 if "cal" in r]
    assert {"year": 2010, "month": 12, "day": 18,
            "dow": 6, "display": False} in cals_2014

    cals_3016 = [r["cal"] for r in decode_bnr.decode_script(data, "3016")
                 if "cal" in r]
    assert {"year": 2013, "month": 1, "day": 28,
            "dow": 1, "display": True} in cals_3016


def test_dedupe_preserves_presentation_only_records():
    from decode_bnr import dedupe_recs
    shake = {"type": 9, "strength": 32, "frames": 30, "direction": 2}
    cal = {"year": 2010, "month": 11, "day": 24, "dow": 3}
    rows = [
        {"ev": 1, "weather": {"sx": 30}, "conf": "high"},
        {"ev": 1, "weather": {"sx": 30}, "conf": "high"},  # duplicate
        {"ev": 1, "weatherStop": True, "conf": "high"},
        {"ev": 1, "shake": shake, "conf": "high"},
        {"ev": 1, "cal": cal, "conf": "high"},
    ]
    out = dedupe_recs(rows)
    assert len(out) == 4
    assert out[0]["weather"] == {"sx": 30}
    assert out[1]["weatherStop"] is True
    assert out[2]["shake"] == shake
    assert out[3]["cal"] == cal


def test_presentation_decoder_bails_on_unmodelled_value_producers():
    # (2,N) is a global-variable read, not a no-op: it pushes a value, so a
    # weather statement that consumes it must not emit a guessed high record.
    recs = _decode_syn([2, 0] + pushes(3, 10, 10, 128, 2, 0) + [4, 173])
    assert not [r for r in recs if "weather" in r]
    # GetClick/GetSkip/GetTimer etc. are value-returning engine calls.
    recs = _decode_syn(pushes(3, 10, 10, 128, 2, 0) + [4, 206, 4, 173])
    assert not [r for r in recs if "weather" in r]


# ------------------------------------------------ BMP overlays + modes ---


def test_bmp_load_resolves_string_tokens_and_order():
    import decode_bnr
    body = ([5, 3, 0, 3, 0, 5, 3, 14, 5, 3, 2, 3, 1, 5, 3, 256,
             3, 2, 5, 3, 1, 4, 176])
    rows = decode_bnr.bmp_records(body, ["guitar.tga", "", "grp"], 7)
    assert rows == [{"ev": 7,
                     "bmp": {"id": 0, "file": "guitar.tga", "z": 14,
                             "folder": "grp", "independent": True},
                     "conf": "high"}]

    # Arg 7 is positional and explicit zero is meaningful; legacy output may
    # omit this field, but newly decoded records must never infer it by name.
    ordinary = [5, 3, 0, 3, 0, 5, 3, 5, 5, 3, 2, 3, 1,
                5, 3, 256, 3, 2, 5, 3, 0, 4, 176]
    rows = decode_bnr.bmp_records(ordinary, ["other.tga", "", "grp"], 8)
    assert rows[0]["bmp"]["independent"] is False
    ordinary[20] = 2
    assert decode_bnr.bmp_records(ordinary, ["other.tga", "", "grp"], 8) == []


def test_bmp_alpha_move_and_zoom_shapes():
    import decode_bnr
    alpha = decode_bnr.bmp_records(
        pushes(0, 1, 128, 60) + [4, 185], None, 2)
    assert alpha[0]["bmpAlpha"] == {"id": 0, "mode": 1, "alpha": 128,
                                   "frames": 60}
    move = decode_bnr.bmp_records(pushes(0, 641, 361) + [4, 188], None, 2)
    assert move[0]["bmpMove"] == {"id": 0, "x": 641, "y": 361}
    rect = decode_bnr.bmp_records(
        pushes(3, 129, 243, 283, 199) + [4, 190], None, 2)
    assert rect[0]["bmpRect"] == {"id": 3, "x": 129, "y": 243,
                                  "w": 283, "h": 199}
    scale = decode_bnr.bmp_records(pushes(0, 640, 360, 8) + [4, 191], None, 2)
    assert scale[0]["bmpScale"] == {"id": 0, "x": 640, "y": 360, "scale": 8}
    import struct
    bits = struct.unpack("<I", struct.pack("<f", 1.5))[0]
    scale = decode_bnr.bmp_records(pushes(0, 640, 360) + [5, 4, bits, 4, 191], None, 2)
    assert scale[0]["bmpScale"]["scale"] == 1.5
    rel = decode_bnr.bmp_records(pushes(0) + [4, 180], None, 2)
    assert rel[0]["bmpRelease"] == 0


def test_novel_ero_and_wait_records():
    import decode_bnr
    assert decode_bnr.mode_records(pushes(1) + [4, 220], 3) == [
        {"ev": 3, "novel": True, "conf": "high"}]
    assert decode_bnr.mode_records(pushes(0) + [4, 220], 3) == [
        {"ev": 3, "novel": False, "conf": "high"}]
    assert decode_bnr.mode_records(pushes(1) + [4, 221], 4) == [
        {"ev": 4, "ero": True, "conf": "high"}]
    assert decode_bnr.mode_records(pushes(30, 0, 0) + [4, 194], 5) == [
        {"ev": 5, "wait": 30, "conf": "high"}]


@pytest.mark.skipif(not os.path.isfile(SCRIPT_PAK),
                    reason="BYOA JP script.pak not present")
def test_corpus_bmp_samples_1002_1003_1007():
    import decode_bnr
    with open(SCRIPT_PAK, "rb") as f:
        data = f.read()
    rows = decode_bnr.decode_script(data, "1002")
    loads = [r["bmp"] for r in rows if "bmp" in r]
    assert any(r.get("independent") is True for r in loads)
    assert any(r.get("independent") is False for r in loads)
    assert any(r.get("bmpAlpha", {}).get("alpha") == 128 for r in rows)
    assert any(r.get("bmpRelease") == 0 for r in rows)
    rows = decode_bnr.decode_script(data, "1003")
    assert any("bmpScale" in r for r in rows)
    rows = decode_bnr.decode_script(data, "1007")
    assert any(r.get("bmp", {}).get("folder") == "bak" for r in rows)


def test_bmp_unary_operator_does_not_shift_arguments():
    # push -128; (6,23) negate -> 128; SetBmpParam [0,1,128,60].
    import decode_bnr
    body = ([5, 3, 0, 5, 3, 1, 5, 3, -128, 6, 23,
             5, 3, 60, 4, 185])
    rows = decode_bnr.bmp_records(body, None, 1)
    assert rows[0]["bmpAlpha"] == {"id": 0, "mode": 1, "alpha": 128,
                                   "frames": 60}


def test_dedupe_keeps_duplicate_waits():
    import decode_bnr
    rows = [{"ev": 1, "wait": 120, "conf": "high"}] * 3
    assert len(decode_bnr.dedupe_recs(rows)) == 3
    assert len(decode_bnr.dedupe_recs(
        [{"ev": 1, "bmp": {"id": 0, "file": "a.tga", "z": 1},
          "conf": "high"}] * 2)) == 1


def test_dedupe_preserves_non_adjacent_state_transitions():
    # A -> B -> A at the same event (e.g. 3012 ev 721: bak -> clear -> bak,
    # or 3003 ev 206: index=0 -> SetWeather2(index=1) -> index=0) must keep
    # the returning A so the final state is A, not B.
    import decode_bnr
    a = {"ev": 721, "layer": "bak", "stems": ["208603"], "fade": 30,
         "sprClear": True, "conf": "high"}
    b = {"ev": 721, "layer": "bak", "clear": True, "fadeMs": 240,
         "sprClear": True, "conf": "high"}
    out = decode_bnr.dedupe_recs([a, b, a])
    assert out == [a, b, a]


def test_decode_img_ext_225_bails_on_tainted_body():
    # Variable read (2,0) before (4,225) shifts the stack; decoder must bail
    # rather than falling back to unfolded pushes or shifted args.
    recs = _decode_syn(
        [2, 0] + pushes(1, 2006, 0, 120, 0, 0, 0, 0, 0) + [4, 225],
    )
    assert not [r for r in recs if r.get("layer") == "bak"]


def test_image_transition_ticks_and_instant_effect():
    row = _img_row(_decode_syn(pushes(1, 1001, 0, 120, 0, 0, 0) + [4, 146]))
    assert row["fadeMs"] == 2000
    row = _img_row(_decode_syn(pushes(-1, 1001, 0, 120, 0, 0, 0) + [4, 146]))
    assert row["fadeMs"] == 0


def test_amp_composes_master_after_channel_tables():
    from build_luts import decode_lut
    master = bytes(reversed(range(256)))
    red = bytes((x + 1) % 256 for x in range(256))
    identity = bytes(range(256))
    lut = decode_lut(master + red + identity + identity + identity)
    assert lut["r"][10] == 244
    assert lut["g"][10] == 245
    assert decode_lut(identity)["b"][10] == 10


def test_colour_and_chroma_records_require_unambiguous_arguments():
    from decode_bnr import presentation_records

    assert presentation_records(pushes(3, 40, 300, -5, 64) + [4, 152], 7) == [
        {"ev": 7, "colour": {"frames": 3, "returnFrames": 40,
                              "rgb": [255, 0, 64]}, "conf": "high"}]
    assert presentation_records(pushes(60, 128, 128, 128) + [4, 153], 8) == [
        {"ev": 8, "colour": {"frames": 60, "returnFrames": None,
                              "rgb": [128, 128, 128]}, "conf": "high"}]
    assert presentation_records(pushes(0, 2) + [4, 171], 9) == [
        {"ev": 9, "chroma": {"value": 0, "selector": 2}, "conf": "high"}]
    assert presentation_records(pushes(0, 3) + [4, 171], 9) == []
    assert presentation_records(pushes(257, 0) + [4, 171], 9) == []
    assert presentation_records(pushes(60, 0, 0) + [4, 153], 9) == []
    assert presentation_records([2, 1] + pushes(0, 0) + [4, 171], 9) == []
    assert presentation_records([1, 1] + pushes(0, 0) + [4, 171], 9) == []
    assert presentation_records(pushes(0, 0) + [4, 171, 4, 173], 9) == []


def test_amb_wait_inline_bgm_and_wait_without_bmp():
    # Synthetic script with NO BMP ops still emits Wait (4,194), WaitSE (4,168),
    # and inline BGM ops ((4,158)/(4,159)/(4,161)) in exact statement order.
    stmts = (
        pushes(240) + [4, 159, 6, 30]
        + pushes(0, 2900, 0, 0, 255, 0) + [4, 165, 6, 30]
        + pushes(90, 0, 0) + [4, 194, 6, 30]
        + pushes(0, 120) + [4, 166, 6, 30]
        + pushes(0, 2912, 0, 0, 255, 0) + [4, 165, 6, 30]
        + pushes(0, 0) + [4, 168, 6, 30]
        + pushes(14, -2, 1, 255) + [4, 158, 6, 30]
        + pushes(0, 60) + [4, 161, 6, 30]
        + pushes(180, 0, 0) + [4, 194, 6, 30]
        + pushes(255, 120) + [4, 161, 6, 30]
    )
    recs = _decode_syn(stmts[:-2])  # _decode_syn appends final (6,30)
    kinds = []
    for r in recs:
        if "bgm" in r:
            kinds.append(("bgm", r["bgm"]))
        elif "amb" in r:
            kinds.append(("amb", r["amb"]["se"]))
        elif "ambStop" in r:
            kinds.append(("ambStop", r["ambStop"]))
        elif "ambWait" in r:
            kinds.append(("ambWait", r["ambWait"]))
        elif "wait" in r:
            kinds.append(("wait", r["wait"]))
    assert kinds == [
        ("bgm", {"stop": True, "fade": 240, "fadeMs": 4000}),
        ("amb", 2900),
        ("wait", 90),
        ("ambStop", 0),
        ("amb", 2912),
        ("ambWait", 0),
        ("bgm", {"track": 14, "fade": -2}),
        ("bgm", {"vol": 0, "fade": 60, "fadeMs": 1000}),
        ("wait", 180),
        ("bgm", {"vol": 255, "fade": 120, "fadeMs": 2000}),
    ]


@pytest.mark.skipif(not os.path.isfile(SCRIPT_PAK),
                    reason="BYOA JP script.pak not present")
def test_corpus_1001_waits_and_1002_transition_sequence(monkeypatch):
    import decode_bnr
    with open(SCRIPT_PAK, "rb") as f:
        data = f.read()
    monkeypatch.setattr(decode_bnr, "JPGAME", data)
    # 1001 has no BMP ops, yet its (4,194) waits are now preserved.
    r1001 = decode_bnr.decode_script(data, "1001")
    assert any("wait" in r for r in r1001)

    # 1002 ev 229 preserves full Kazusa-desk -> outside-classroom order:
    # bgm stop -> amb 2900 -> clear -> wait 90 -> ambStop 0 -> wait 240
    # -> amb 2912 -> ambWait 0 -> bgm 14 -> wait 30 -> sprites -> bak 100700.
    r1002 = decode_bnr.decode_script(data, "1002")
    ev229 = [r for r in r1002 if r["ev"] == 229]
    summary = []
    for r in ev229:
        if "bgm" in r:
            summary.append("bgm:stop" if r["bgm"].get("stop") else f"bgm:{r['bgm'].get('track')}")
        elif "amb" in r:
            summary.append(f"amb:{r['amb']['se']}")
        elif "ambStop" in r:
            summary.append(f"ambStop:{r['ambStop']}")
        elif "ambWait" in r:
            summary.append(f"ambWait:{r['ambWait']}")
        elif "wait" in r:
            summary.append(f"wait:{r['wait']}")
        elif r.get("clear"):
            summary.append("bak:clear")
        elif r.get("stems"):
            summary.append(f"bak:{r['stems'][0]}")
    assert summary == [
        "bgm:stop", "amb:2900", "bak:clear", "wait:90", "ambStop:0",
        "wait:240", "amb:2912", "ambWait:0", "bgm:14", "wait:30", "bak:100700",
    ]
    # 1002 ev 215 carries ambWait on ch 2 (waiting for SE_9764 lecture to finish).
    assert any(r.get("ambWait") == 2 for r in r1002 if r["ev"] == 215)


def test_inline_bgm_gates_tainted_and_folds_unary_minus():
    import decode_bnr
    # 3008:66 shape: variable read (2,1) + literal 0 + (6,27) -> must NOT emit a stop.
    tainted_body = [2, 1, 5, 3, 0, 6, 27, 5, 3, 0xFFFFFFFE, 5, 3, 1, 5, 3, 255, 4, 158]
    assert decode_bnr.inline_bgm_records(tainted_body, 66) == []
    # 1003 shape: fade=2 followed by unary minus (6,23) -> fade=-2 (no 33ms ramp!).
    neg_fade_body = [5, 3, 28, 5, 3, 2, 6, 23, 5, 3, 0, 5, 3, 0, 4, 158]
    assert decode_bnr.inline_bgm_records(neg_fade_body, 10) == [
        {"ev": 10, "bgm": {"fade": -2, "track": 28, "vol": 0}, "conf": "high"},
    ]
    # Untainted literal track 0 still emits a stop.
    zero_body = pushes(0, 60, 1, 255) + [4, 158]
    assert decode_bnr.inline_bgm_records(zero_body, 12) == [
        {"ev": 12, "bgm": {"fade": 60, "fadeMs": 1000, "stop": True}, "conf": "high"},
    ]


def test_wait_uninterruptible_and_bg_async_flags():
    import decode_bnr
    # Wait [frames, 0, 1] preserves waitUninterruptible; ms-mode [frames, 1, 0] is gated.
    assert decode_bnr.mode_records(pushes(60, 0, 1) + [4, 194], 5) == [
        {"ev": 5, "wait": 60, "waitUninterruptible": True, "conf": "high"},
    ]
    assert decode_bnr.mode_records(pushes(1000, 1, 0) + [4, 194], 5) == []

    # Extended (4,225) with arg10==0 emits bgAsync: True; arg10==1 omits it.
    import struct
    f2 = struct.unpack("<I", struct.pack("<f", 2.0))[0]
    ext_async = (
        pushes(1, 2001, 1, 120, 0, 120, 0)
        + [5, 4, f2, 5, 4, f2]
        + pushes(0, 0)
        + [4, 225]
    )
    row_async = _img_row(_decode_syn(ext_async))
    assert row_async.get("bgAsync") is True
    assert row_async.get("fadeMs") == 2000

    ext_block = (
        pushes(1, 2001, 1, 120, 0, 120, 0)
        + [5, 4, f2, 5, 4, f2]
        + pushes(0, 1)
        + [4, 225]
    )
    row_block = _img_row(_decode_syn(ext_block))
    assert "bgAsync" not in row_block


@pytest.mark.skipif(not os.path.isfile(SCRIPT_PAK),
                    reason="BYOA JP script.pak not present")
def test_corpus_1013_movie_wait_boundaries_and_2001_bg_async(monkeypatch):
    import decode_bnr
    with open(SCRIPT_PAK, "rb") as f:
        data = f.read()
    monkeypatch.setattr(decode_bnr, "JPGAME", data)

    # 1013: post-movie Wait(240) after mv08 (ev 479) must anchor to ev 480,
    # NOT clamp backwards to ev 478 before movie 1.
    r1013 = decode_bnr.decode_script(data, "1013")
    assert not any(r.get("wait") == 240 for r in r1013 if r["ev"] == 478)
    assert any(r.get("wait") == 240 for r in r1013 if r["ev"] >= 480)

    # 2001 ev 5: extended (4,225) with arg10==0 carries bgAsync: True.
    r2001 = decode_bnr.decode_script(data, "2001")
    assert any(r.get("bgAsync") is True and r.get("fadeMs") == 2000 for r in r2001 if r["ev"] == 5)

    # 2010: uninterruptible Wait(frames, 0, 1) preserves waitUninterruptible.
    r2010 = decode_bnr.decode_script(data, "2010")
    assert any(r.get("waitUninterruptible") is True for r in r2010)


def test_decode_effct_camera_mask_anime_voice_and_modes(monkeypatch):
    import decode_bnr
    from extract_assets import convert_inas_ani

    # SetEffctMode (4,172) resolves string token + selector 0..2
    assert decode_bnr.presentation_records([3, 0, 5, 3, 2, 4, 172], 4, ["sepia.AMP"]) == [
        {"ev": 4, "effct": {"file": "sepia", "selector": 2}, "conf": "high"},
    ]
    assert decode_bnr.presentation_records([3, 0, 5, 3, 0, 4, 172], 5, [""]) == [
        {"ev": 5, "effct": {"file": "", "selector": 0}, "conf": "high"},
    ]

    # Dynamic background camera S(210), Z(211), WSZ(213), StopSZR(214)
    f15 = struct.unpack("<I", struct.pack("<f", 1.5))[0]
    assert decode_bnr.presentation_records(pushes(-100, 50, 2500, 2, 0) + [4, 210], 7) == [
        {"ev": 7, "bgCam": {"kind": "pan", "x": -100, "y": 50, "frames": 2500, "easing": 2}, "conf": "high"},
    ]
    assert decode_bnr.presentation_records(
        [5, 4, f15, 5, 4, f15] + pushes(120, 3, 640, 360, 0) + [4, 211], 8,
    ) == [
        {"ev": 8, "bgCam": {"kind": "zoom", "scaleX": 1.5, "scaleY": 1.5,
                            "frames": 120, "easing": 3, "px": 640, "py": 360},
         "conf": "high"},
    ]
    assert decode_bnr.presentation_records([4, 213], 9) == [
        {"ev": 9, "bgCamWait": True, "conf": "high"},
    ]
    assert decode_bnr.presentation_records(pushes(1, 100) + [4, 214], 10) == [
        {"ev": 10, "bgCamStop": {"paused": True, "frames": 100}, "conf": "high"},
    ]

    # Mask wipe (128+30 + invert 0x100 = 414) + zoom (12) + slide (17) + maskMode
    row_mask = _img_row(_decode_syn(pushes(128 + 30 + 0x100, 1060, 0, 120, 2, 0, 0) + [4, 146]))
    assert row_mask["effect"] == 414
    assert row_mask["maskMode"] == 2
    row_zoom = _img_row(_decode_syn(pushes(12, 1006, 0, 30, 0, 0, 0) + [4, 146]))
    assert row_zoom["effect"] == 12
    assert "maskMode" not in row_zoom

    # LoadBmpAnime (4,177) and SetBmpZoom2 0..100 range
    assert decode_bnr.bmp_records(
        [5, 3, 2, 3, 0, 5, 3, 10, 3, 1, 5, 3, 256, 3, 2, 5, 3, 1, 4, 177],
        ["page_01.ani", "", "grp"], 11,
    ) == [
        {"ev": 11, "bmpAnime": {"id": 2, "file": "page_01.ani", "z": 10,
                                "independent": True, "folder": "grp"}, "conf": "high"},
    ]
    assert decode_bnr.bmp_records(pushes(0, 640, 360, 40) + [4, 191], None, 11) == [
        {"ev": 11, "bmpScale": {"id": 0, "x": 640, "y": 360, "scale": 40}, "conf": "high"},
    ]

    # Extended voice channels VX/VW/VS/VXV & ChangeWeather priority delta
    assert decode_bnr.presentation_records(
        pushes(2, 8000, -1, 200, 1, 1) + [4, 139], 12, base_script="1002",
    ) == [
        {"ev": 12, "vx": {"ch": 1, "sp": 2, "key": "1002_8000", "vol": 200, "loop": True}, "conf": "high"},
    ]
    assert decode_bnr.presentation_records(pushes(1, 1) + [4, 140], 13) == [
        {"ev": 13, "vw": {"ch": 1, "interruptible": True}, "conf": "high"},
    ]
    assert decode_bnr.presentation_records(pushes(60, 1) + [4, 141], 14) == [
        {"ev": 14, "vs": {"ch": 1, "fadeMs": 1000}, "conf": "high"},
    ]
    assert decode_bnr.presentation_records(pushes(128, 30, 0) + [4, 235], 15) == [
        {"ev": 15, "vxv": {"ch": 0, "vol": 128, "fadeMs": 500}, "conf": "high"},
    ]
    assert decode_bnr.presentation_records(pushes(-1000, -1000, -1000, 2, -1000) + [4, 174], 16) == [
        {"ev": 16, "weather": {"flag2": 2}, "conf": "high"},
    ]

    # NB/NBR, Wait2, SetDemoMode, K
    assert decode_bnr.mode_records(pushes(30, 1) + [4, 233], 17) == [
        {"ev": 17, "novelHide": {"hide": True, "frames": 30, "wait": True}, "conf": "high"},
    ]
    assert decode_bnr.mode_records(pushes(15, 0) + [4, 234], 17) == [
        {"ev": 17, "novelHide": {"hide": False, "frames": 15}, "conf": "high"},
    ]
    assert decode_bnr.mode_records(pushes(660, 0, 0, 1) + [4, 236], 18) == [
        {"ev": 18, "wait": 660, "waitReadable": True, "conf": "high"},
    ]
    assert decode_bnr.mode_records(pushes(1, 0) + [4, 136], 19) == [
        {"ev": 19, "demoMode": {"mode": 1, "ticks": 0}, "conf": "high"},
    ]
    assert decode_bnr.mode_records([4, 135], 20) == [
        {"ev": 20, "waitKey": True, "conf": "high"},
    ]

    # INAS .ani parser round-trip + zero-area piece / clip header validation
    header = b"INAS" + b"\x00" * 12 + b"\x01\x00\x00\x00" + struct.pack("<IIII", 60, 1, 1, 1)
    frame_hdr = b"\x01\x80\x80\x80" + b"\x00" * 16 + struct.pack("<I", 2)
    piece_valid = b"\x01\x80\x80\x80" + b"\x00" + b"\x00" * 19 + struct.pack("<hhhhhh", 0, 0, 32, 16, 4, 8) + b"\x00" * 4
    piece_zero = b"\x01\x80\x80\x80" + b"\x00" + b"\x00" * 19 + struct.pack("<hhhhhh", 0, 0, 0, 0, 0, 0) + b"\x00" * 4
    clip = struct.pack("<II", 1, 1) + struct.pack("<HHHH", 1, 0, 0, 5) + struct.pack("<HHHH", 0, 0, 0, 0)
    ani = convert_inas_ani(header + frame_hdr + piece_valid + piece_zero + clip + b"rain.tga\x00", "rain.ani")
    assert ani == {
        "rate": 60,
        "textures": ["rain.tga"],
        "frames": [[[0, 0, 0, 32, 16, 4, 8], [0, 0, 0, 0, 0, 0, 0]]],
        "clips": [[[1, 0, 5], [0, 0, 0]]],
    }
    bad_clip = struct.pack("<II", 2, 1) + struct.pack("<HHHH", 1, 0, 0, 5) + struct.pack("<HHHH", 0, 0, 0, 0)
    assert convert_inas_ani(header + frame_hdr + piece_valid + piece_zero + bad_clip + b"rain.tga\x00", "bad.ani") is None


# ------------------------------- split duplicate guard (decode side) ---
#
# `build_voice` got a synthetic duplicate-split test; `decode_bnr` did not,
# and deleting the guard left all 84 tests green. The protection must not
# rest on `3901_2` happening to ship a byte-identical `.txt` in en_main.pak:
# if a future EN rebuild perturbs that copy, `3901` silently re-doubles its
# waits and no gate fails.


def _kcap(entries: dict[str, bytes]) -> bytes:
    names = list(entries)
    header = b"KCAP" + struct.pack("<III", 0, 0, len(names))
    table = b""
    payload = b""
    off = 16 + 44 * len(names)
    for name in names:
        data = entries[name]
        raw = name.encode("cp932")
        table += struct.pack("<I", 0) + raw.ljust(24, b"\x00")[:24]
        table += struct.pack("<IIII", 0xFFFFFFFF, 0x0000FFFF,
                             off + len(payload), len(data))
        payload += data
    return header + table + payload


def test_same_txt_flags_only_byte_identical_splits():
    from decode_bnr import _same_txt
    same = b",B990000.tga,,bak,Kazusa"
    src = {"3901": _kcap({"3901.txt": same}),
           "3901_2": _kcap({"3901_2.txt": same}),
           "2504": _kcap({"2504.txt": b",base"}),
           "2504_2": _kcap({"2504_2.txt": b",shorter"})}
    assert _same_txt(src, "3901", "3901_2") is True
    assert _same_txt(src, "2504", "2504_2") is False
    # A missing .txt on either side is not evidence of a duplicate.
    assert _same_txt({"a": _kcap({"a.txt": b",x"}), "b": _kcap({})},
                     "a", "b") is False


@pytest.mark.parametrize("native_tod", [None, 3])
def test_split_uses_prior_time_mode_and_honors_its_own_override(native_tod):
    from decode_bnr import iter_decoded_splits

    def base_bnr(tod):
        return lscr_payload(
            stmt(pushes(tod) + [4, 170])
            + stmt([3, 1, 4, 131])
            + stmt(pushes(1) + [4, 170])  # Same event as the split's first backdrop.
            + stmt([3, 2, 4, 131])
        )

    backdrop = stmt(pushes(1, 1033, 0, 30, 0, 0, 0) + [4, 146])
    en = _kcap({
        "2504.bnr": base_bnr(2),
        "2504_2.bnr": lscr_payload(
            backdrop + stmt([3, 2, 4, 131])
            + stmt(pushes(0) + [4, 170]) + backdrop + stmt([3, 3, 4, 131])
        ),
    })
    jp_entries = {"2504.txt": b",One.,Two.,Three."}
    if native_tod is not None:
        jp_entries["2504.bnr"] = base_bnr(native_tod)
    [(_, _, rows, _)] = list(iter_decoded_splits({"2504": en, "2504_2": en}, _kcap(jp_entries)))
    assert [(r["ev"], r["stems"]) for r in rows if r.get("layer") == "bak"] == [
        (1, [f"10330{native_tod if native_tod is not None else 2}"]),
        (2, ["103300"]),
    ]


@pytest.mark.skipif(
    not (os.environ.get("WA2_EN_PAK") and os.path.exists(SCRIPT_PAK)),
    reason="BYOA EN pak + JP script.pak not provided")
def test_split_backdrops_match_unsplit_jp_corpus(monkeypatch):
    from pathlib import Path
    import decode_bnr
    import kcap

    jp = Path(SCRIPT_PAK).read_bytes()
    en = Path(os.environ["WA2_EN_PAK"]).read_bytes()
    sources = {e.name[:-4]: en for e in kcap.read_index(en)
               if not e.is_folder and e.name.endswith(".bnr")}
    monkeypatch.setattr(decode_bnr, "JPGAME", jp)
    expected = {}
    checked = 0
    for split, base, rows, _ in decode_bnr.iter_decoded_splits(sources, jp):
        backdrops = [r for r in rows if r.get("layer") == "bak" and r.get("stems")]
        if not backdrops:
            continue
        if base not in expected:
            expected[base] = {(r["ev"], tuple(r["stems"]))
                              for r in decode_bnr.decode_script(jp, base)
                              if r.get("layer") == "bak" and r.get("stems")}
        for r in backdrops:
            assert (r["ev"], tuple(r["stems"])) in expected[base], (split, r)
            checked += 1
    assert checked == 49


@pytest.mark.skipif(
    not (os.environ.get("WA2_EN_PAK") and os.path.exists(SCRIPT_PAK)),
    reason="BYOA EN pak + JP script.pak not provided")
def test_split_tails_match_unsplit_jp_corpus(monkeypatch):
    from pathlib import Path
    import bnr_anchor
    import decode_bnr
    import kcap

    jp = Path(SCRIPT_PAK).read_bytes()
    en = Path(os.environ["WA2_EN_PAK"]).read_bytes()
    sources = {e.name[:-4]: en for e in kcap.read_index(en)
               if not e.is_folder and e.name.endswith(".bnr")}
    monkeypatch.setattr(decode_bnr, "JPGAME", jp)
    waits = stops = 0
    checked_resumes = 0
    waits_before_calls = []
    for split, base, merged, replaced in decode_bnr.iter_decoded_splits(sources, jp):
        native, _ = decode_bnr.load_bnr(jp, base)
        payload, _ = decode_bnr.load_bnr(en, split)
        events = bnr_anchor.jp_spine_events(decode_bnr.load_txt(jp, base))
        event_map = bnr_anchor.next_event_map(events)
        split_anchors = bnr_anchor.anchor_stmts(payload, event_map)
        split_end = max(split_anchors)
        tail = [r for r in merged if r["ev"] > split_end and r["conf"] == "high"]
        if not tail:
            continue
        native_rows = decode_bnr.decode_statements(
            native, bnr_anchor.anchor_stmts(native, event_map), len(events), base_script=base)
        resume = tail[-1]["ev"]
        waits_before_calls.extend((base, r["ev"], r["wait"]) for r in tail if r.get("beforeCall"))
        projected = [{k: v for k, v in r.items() if k != "beforeCall"} | {"ev": resume}
                     if r.get("beforeCall") else r for r in tail]
        assert projected == [r for r in native_rows if r["ev"] == resume][:len(tail)], split
        waits += sum("wait" in r for r in tail)
        stops += sum(r.get("bgm", {}).get("stop", False) for r in tail)
        if replaced:
            base_rows = decode_bnr.decode_script(en, base, skip_stmts=set(replaced))

            def timed(rows):
                return [r for r in rows if r["ev"] == resume and r["conf"] == "high"
                        and any(k in r for k in ("wait", "bgm", "amb", "ambWait"))]

            assert timed(projected + base_rows) == timed(native_rows), split
            checked_resumes += 1
    assert (waits, stops) == (22, 2)
    assert checked_resumes == 21
    assert waits_before_calls == [("3015", 737, 360)]


def test_split_prelude_reanchors_to_entry_and_fails_closed():
    """EN pre-SCall statements matching native entry_ev run before the split."""
    import decode_bnr

    opening = [
        stmt(pushes(1) + [4, 132]),
        stmt(pushes(-1, 0) + [4, 143]),
    ]
    prelude = opening + [
        stmt([3, 1] + pushes(0) + [4, 172]),    # effct ""
        stmt(pushes(255, 0) + [4, 171]),        # chroma 255
        stmt(pushes(120) + [4, 159]),           # bgm stop 120
    ]
    split_open = [stmt(pushes(1, 0) + [4, 221])]
    split_line = [stmt([3, 2, 4, 131])]
    tail = opening + [stmt(pushes(180, 0, 0) + [4, 194])]
    call = [stmt([3, 4, 5, 3, 0, 4, 1])]

    def words(seq):
        return [w for s in seq for w in s]

    en_base = lscr_payload(
        stmt([3, 0, 4, 131])
        + words(prelude)
        + words(call)
        + stmt([3, 3, 4, 131])
    )
    en_split = lscr_payload(
        words(split_open)
        + words(split_line)
        + words(tail)
    )
    native = lscr_payload(
        stmt([3, 0, 4, 131])
        + words(prelude)
        + words(split_open)
        + words(split_line)
        + words(tail)
        + stmt([3, 3, 4, 131])
    )
    en_txt = b"One.,,Two.,Three.,2031_2"
    jp_txt = b"One.,,Two.,Three."
    en_pak = _kcap({
        "2031.bnr": en_base, "2031.txt": en_txt,
        "2031_2.bnr": en_split, "2031_2.txt": b"Two.",
    })
    jp_pak = _kcap({"2031.bnr": native, "2031.txt": jp_txt})

    [(_, base, rows, replaced)] = list(
        decode_bnr.iter_decoded_splits({"2031": en_pak, "2031_2": en_pak}, jp_pak)
    )
    assert base == "2031"
    assert list(replaced) == [1, 2, 3, 4, 5]
    # Entry event is 1 (Two.); prelude must precede split's EroMode(1).
    entry_rows = [r for r in rows if r["ev"] == 1 and r["conf"] == "high"]
    assert entry_rows == [
        {"ev": 1, "effct": {"file": "", "selector": 0}, "conf": "high"},
        {"ev": 1, "chroma": {"value": 255, "selector": 0}, "conf": "high"},
        {"ev": 1, "bgm": {"stop": True, "fade": 120, "fadeMs": 2000}, "conf": "high"},
        {"ev": 1, "ero": True, "conf": "high"},
    ]
    # Base stream skips the omitted prelude at resume_ev (2 = Three.).
    base_rows = decode_bnr.decode_script(en_pak, "2031", skip_stmts=set(replaced))
    assert [r for r in base_rows if "effct" in r or "chroma" in r or "bgm" in r] == []

    # Fail closed if the native stream does not match the prelude uniquely.
    mismatched_native = lscr_payload(
        stmt([3, 0, 4, 131])
        + words(opening)
        + words(split_open)
        + words(split_line)
        + words(tail)
        + stmt([3, 3, 4, 131])
    )
    bad_jp_pak = _kcap({"2031.bnr": mismatched_native, "2031.txt": jp_txt})
    [(_, _, bad_rows, _)] = list(
        decode_bnr.iter_decoded_splits({"2031": en_pak, "2031_2": en_pak}, bad_jp_pak)
    )
    assert [r for r in bad_rows if "effct" in r or "chroma" in r or "bgm" in r] == []


def test_unresumed_split_prelude_reanchors_and_fails_closed():
    """Splits without a proven resume (like 3015_2/3904_2) re-anchor their entry prelude."""
    import decode_bnr

    def words(seq):
        return [w for s in seq for w in s]

    prelude = [
        stmt(pushes(0) + [4, 159]),              # bgm stop 0
        stmt(pushes(0) + [4, 170]),              # tod 0
        stmt(pushes(60, 0, 0) + [4, 194]),       # wait 60
    ]
    split_open = [
        stmt(pushes(1, 0) + [4, 221]),           # ero 1
        stmt(pushes(47, -2, 1, 255) + [4, 158]), # bgm 47
    ]
    split_line = [stmt([3, 1, 4, 131])]
    call = [stmt([3, 3, 5, 3, 0, 4, 1])]
    en_base = lscr_payload(words(prelude) + words(call) + stmt([3, 2, 4, 131]))
    en_split = lscr_payload(words(split_open) + words(split_line))
    native = lscr_payload(words(prelude) + words(split_open) + words(split_line) + stmt([3, 2, 4, 131]))
    en_txt = b"Opening.,Inside.,After.,3015_2"
    jp_txt = b"Opening.,Inside.,After."
    en_pak = _kcap({
        "3015.bnr": en_base, "3015.txt": en_txt,
        "3015_2.bnr": en_split, "3015_2.txt": b"Inside.",
    })
    jp_pak = _kcap({"3015.bnr": native, "3015.txt": jp_txt})

    [(_, base, rows, replaced)] = list(
        decode_bnr.iter_decoded_splits({"3015": en_pak, "3015_2": en_pak}, jp_pak)
    )
    assert base == "3015"
    assert list(replaced) == [0, 1, 2]
    assert [r for r in rows if r["ev"] == 1 and r["conf"] == "high"] == [
        {"ev": 1, "bgm": {"stop": True, "fade": 0}, "conf": "high"},
        {"ev": 1, "tod": 0, "conf": "high"},
        {"ev": 1, "wait": 60, "conf": "high"},
        {"ev": 1, "ero": True, "conf": "high"},
        {"ev": 1, "bgm": {"fade": -2, "track": 47}, "conf": "high"},
    ]
    base_rows = decode_bnr.decode_script(en_pak, "3015", skip_stmts=set(replaced))
    assert base_rows == []

    # Fail closed if native lacks the matching split opening at entry_ev.
    bad_native = lscr_payload(words(prelude) + words(split_line) + stmt([3, 2, 4, 131]))
    bad_jp_pak = _kcap({"3015.bnr": bad_native, "3015.txt": jp_txt})
    [(_, _, bad_rows, bad_replaced)] = list(
        decode_bnr.iter_decoded_splits({"3015": en_pak, "3015_2": en_pak}, bad_jp_pak)
    )
    assert not bad_replaced
    assert [r for r in bad_rows if r.get("wait") == 60 or r.get("bgm", {}).get("stop")] == []


@pytest.mark.skipif(
    not (os.environ.get("WA2_EN_PAK") and os.path.exists(SCRIPT_PAK)),
    reason="BYOA EN pak + JP script.pak not provided")
def test_split_preludes_match_unsplit_jp_corpus(monkeypatch):
    from pathlib import Path
    import bnr_anchor
    import decode_bnr
    import kcap

    jp = Path(SCRIPT_PAK).read_bytes()
    en = Path(os.environ["WA2_EN_PAK"]).read_bytes()
    sources = {e.name[:-4]: en for e in kcap.read_index(en)
               if not e.is_folder and e.name.endswith(".bnr")}
    monkeypatch.setattr(decode_bnr, "JPGAME", jp)
    checked = 0
    seen_2031_entry = []
    seen_3906_entry = []
    seen_3015_entry = []
    seen_3904_entry = []
    skip_2031 = set()
    skip_3015 = set()
    skip_3904 = set()
    for split, base, rows, replaced in decode_bnr.iter_decoded_splits(sources, jp):
        if not replaced:
            continue
        if base == "2031":
            skip_2031.update(replaced)
        elif base == "3015":
            skip_3015.update(replaced)
        elif base == "3904":
            skip_3904.update(replaced)
        native, _ = decode_bnr.load_bnr(jp, base)
        split_p, _ = decode_bnr.load_bnr(en, split)
        jp_txt = decode_bnr.load_txt(jp, base)
        events = bnr_anchor.jp_spine_events(jp_txt)
        event_map = bnr_anchor.next_event_map(events)
        entry_ev = bnr_anchor.anchor_stmts(split_p, event_map)[0]
        native_tokens = [t.decode("cp932", "replace") for t in jp_txt.split(b",")]
        native_rows = decode_bnr.decode_statements(
            native, bnr_anchor.anchor_stmts(native, event_map),
            len(events), native_tokens, base_script=base)
        got_entry = [r for r in rows if r["ev"] == entry_ev and r["conf"] == "high"]
        nat_entry = [r for r in native_rows if r["ev"] == entry_ev and r["conf"] == "high"]
        assert got_entry == nat_entry, split
        if split == "2031_2":
            seen_2031_entry = got_entry
        elif split == "3906_2":
            seen_3906_entry = got_entry
        elif split == "3015_2":
            seen_3015_entry = got_entry
        elif split == "3904_2":
            seen_3904_entry = got_entry
        checked += 1
    assert checked == 22
    assert {"ev": 917, "effct": {"file": "", "selector": 0}, "conf": "high"} in seen_2031_entry
    assert {"ev": 917, "chroma": {"value": 255, "selector": 0}, "conf": "high"} in seen_2031_entry
    assert seen_2031_entry.index({"ev": 917, "bgm": {"stop": True, "fade": 120, "fadeMs": 2000}, "conf": "high"}) < \
        seen_2031_entry.index({"ev": 917, "bgm": {"fade": -2, "track": 50}, "conf": "high"})
    assert {"ev": 613, "bgm": {"fade": -2, "track": 8}, "conf": "high"} in seen_3906_entry
    assert seen_3015_entry.index({"ev": 2, "bgm": {"stop": True, "fade": 0}, "conf": "high"}) < \
        seen_3015_entry.index({"ev": 2, "bgm": {"fade": -2, "track": 47}, "conf": "high"})
    assert seen_3904_entry.index({"ev": 321, "bgm": {"stop": True, "fade": 150, "fadeMs": 2500}, "conf": "high"}) < \
        seen_3904_entry.index({"ev": 321, "bgm": {"fade": -2, "track": 9}, "conf": "high"})
    # Base scripts must NOT replay the re-anchored preludes at their old events.
    base_2031 = decode_bnr.decode_script(en, "2031", skip_stmts=skip_2031)
    assert [r for r in base_2031 if r["ev"] == 1442 and ("effct" in r or "chroma" in r)] == []
    base_3015 = decode_bnr.decode_script(en, "3015", skip_stmts=skip_3015)
    assert [r for r in base_3015 if r["ev"] == 738 and r.get("bgm", {}).get("stop")] == []
    base_3904 = decode_bnr.decode_script(en, "3904", skip_stmts=skip_3904)
    assert [r for r in base_3904 if r["ev"] == 320 and r.get("bgm", {}).get("stop")] == []


def test_merge_skips_duplicate_split_and_keeps_real_one(tmp_path, monkeypatch):
    # Both CLI outputs must skip the duplicate and carry the real split.
    import build_bgm
    import decode_bnr
    dup_txt = b",B990000.tga,,bak,Kazusa"
    # base carries its own BGM cue; the split carries a second one, so a
    # duplicate merge would leave two cues on the same event
    base_bnr = lscr_payload(
        stmt(pushes(7, -2, 1, 255) + [4, 158])
        + stmt([3, 0, 4, 131]))
    split_bnr = lscr_payload(
        stmt(pushes(46, -2, 1, 255) + [4, 158])
        + stmt(pushes(128, 30) + [4, 161])
        + stmt(pushes(60) + [4, 159])
        + stmt([3, 2, 4, 131]))
    label_only = lscr_payload(stmt([3, 0, 4, 131]))
    en = _kcap({
        "3901.bnr": base_bnr, "3901.txt": dup_txt,
        "3901_2.bnr": split_bnr, "3901_2.txt": dup_txt,     # duplicate
        "2504.bnr": base_bnr, "2504.txt": b",base",
        "2504_2.bnr": split_bnr, "2504_2.txt": b",shorter",  # real split
        "2504_3.bnr": split_bnr, "2504_3.txt": b",standalone",
        "2505.bnr": label_only, "2505.txt": b",base",
        "2505_2.bnr": split_bnr, "2505_2.txt": b",shorter",
    })
    jp = _kcap({
        "3901.txt": b",One.,Two.",
        "2504.txt": b",One.,Two.",
        "2504_3.txt": b",One.,Two.",
        "2505.txt": b",One.,Two.",
    })
    en_pak = tmp_path / "en.pak"
    en_pak.write_bytes(en)
    jp_pak = tmp_path / "jp.pak"
    jp_pak.write_bytes(jp)
    out = tmp_path / "bnr.json"
    monkeypatch.setattr(sys, "argv",
                        ["decode_bnr.py", str(en_pak), str(out),
                         "--jp", str(jp_pak)])
    decode_bnr.JPGAME = jp
    try:
        decode_bnr.main()
    finally:
        decode_bnr.JPGAME = None
    import json
    recs = json.loads(out.read_text("utf-8"))["recs"]
    # duplicate: the base's own cue must not be joined by the split's
    tracks = [r["bgm"].get("track") for r in recs["3901"] if "bgm" in r]
    assert tracks == [7], recs["3901"]
    # real split: both the base's and the split's cue reach the base
    tracks = [r["bgm"].get("track") for r in recs["2504"] if "bgm" in r]
    assert sorted(t for t in tracks if t) == [7, 46], recs["2504"]

    bgm_out = tmp_path / "bgm.json"
    monkeypatch.setattr(sys, "argv",
                        ["build_bgm.py", str(en_pak), str(bgm_out),
                         "--jp", str(jp_pak)])
    build_bgm.main()
    cues = json.loads(bgm_out.read_text("utf-8"))["cues"]
    assert cues["3901"] == [{"ev": 0, "track": 7, "fade": -2}]
    assert cues["2504"] == [
        {"ev": 0, "track": 7, "fade": -2},
        {"ev": 1, "track": 46, "fade": -2},
        {"ev": 1, "vol": 128, "fade": 30, "fadeMs": 500},
        {"ev": 1, "stop": True, "fade": 60, "fadeMs": 1000},
    ]
    assert cues["2504"] == [
        {"ev": r["ev"], **r["bgm"]} for r in recs["2504"] if "bgm" in r
    ]
    assert cues["2504_3"] == cues["2504"][1:]
    assert cues["2505"] == cues["2504"][1:]
    assert cues["2505"] == [
        {"ev": r["ev"], **r["bgm"]} for r in recs["2505"] if "bgm" in r
    ]


@pytest.mark.skipif(
    not (os.environ.get("WA2_EN_PAK") and os.path.exists(SCRIPT_PAK)),
    reason="BYOA EN pak + JP script.pak not provided")
def test_split_windows_are_disjoint_from_base_corpus():
    # docs/PARSING.md calls this an invariant "pinned by tests" and it was
    # not: nothing compared the base's event window against the split's.
    # If anchoring ever shifts so a split overlaps the base, records
    # double-emit and the suite stayed green. `dedupe_recs` cannot save it —
    # it only collapses ADJACENT identical rows and never collapses waits.
    import bnr_anchor
    import decode_bnr
    import kcap
    import lzss
    with open(SCRIPT_PAK, "rb") as f:
        jp = f.read()
    jp_entries = {e.name: e for e in kcap.read_index(jp) if not e.is_folder}
    with open(os.environ["WA2_EN_PAK"], "rb") as f:
        en = f.read()
    names = [e.name[:-4] for e in kcap.read_index(en)
             if not e.is_folder and e.name.endswith(".bnr")]
    decode_bnr.JPGAME = jp
    checked = 0
    try:
        for split in sorted(names):
            if "_" not in split or (split + ".txt") in jp_entries:
                continue
            base = split.rsplit("_", 1)[0]
            if base not in names or (base + ".txt") not in jp_entries:
                continue
            if decode_bnr._same_txt({base: en, split: en}, base, split):
                continue
            entry = jp_entries[base + ".txt"]
            txt = jp[entry.offset:entry.offset + entry.length]
            if entry.is_compressed:
                size, compressed = lzss.split_datahdr(txt)
                txt = lzss.decompress(compressed, size)
            payload, _ = decode_bnr.load_bnr(en, split)
            extra = decode_bnr.split_records(
                payload, bnr_anchor.jp_spine_events(txt), base)
            base_rows = decode_bnr.decode_script(en, base)
            if not extra:
                continue
            lo = min(r["ev"] for r in extra)
            hi = max(r["ev"] for r in extra)
            inside = [r for r in base_rows if lo <= r["ev"] <= hi]
            assert not inside, (
                f"{split}: {len(inside)} base records inside the split's "
                f"anchored window {lo}..{hi} — merging would double-emit")
            checked += 1
    finally:
        decode_bnr.JPGAME = None
    assert checked >= 20, f"only {checked} splits exercised"


def test_decode_statements_never_emits_an_unknown_confidence():
    # Only "high" and "hypothesis" exist; the player treats anything else as
    # ignorable. A caller bug (a typo'd sentinel, a fourth state) must fail
    # closed to "hypothesis" rather than write an unknown token into the
    # built JSON, where it would look like valid data to every reader.
    import decode_bnr
    payload = lscr_payload(stmt(pushes(1) + [4, 221]))
    for sentinel in ("bogus", "tail", "hypothesis", ""):
        rows = decode_bnr.decode_statements(
            payload, [0], 1, conf_for=lambda _i, s=sentinel: s)
        assert rows, sentinel
        assert {r["conf"] for r in rows} <= {"high", "hypothesis"}, rows
    # "high" still passes through untouched.
    rows = decode_bnr.decode_statements(
        payload, [0], 1, conf_for=lambda _i: "high")
    assert rows[0]["conf"] == "high"
