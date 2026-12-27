"""Unit tests for tools/check_translation.py (synthetic fixtures only)."""

import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))

import check_translation as CT  # noqa: E402


def _write_ir(dirpath, sid, events, warnings=None):
    os.makedirs(dirpath, exist_ok=True)
    with open(os.path.join(dirpath, f"{sid}.json"), "w", encoding="utf-8") as f:
        json.dump(
            {"script": sid, "tokens": len(events), "events": events, "warnings": warnings or []},
            f,
            ensure_ascii=False,
        )


def test_clean_english_build_passes(tmp_path):
    ir = tmp_path / "ir"
    _write_ir(ir, "2001", [
        {"t": "latch", "name": "Haruki", "tok": 0},
        {"t": "say", "speaker": "Haruki", "text": "Hello—world.", "tok": 1},
        {"t": "narrate", "text": "Snow fallsーsoftly.", "tok": 2},
    ])
    flow = tmp_path / "flow.json"
    flow.write_text(json.dumps({"nodes": [{"id": "2001-1", "options": [{"n": 1, "text": "Go"}]}]}))
    res = CT.check_translation(str(ir), flow_path=str(flow), lang="en", strict_speakers=True)
    assert res["errors"] == []
    assert res["warnings"] == []


def test_catches_mid_scene_japanese_run(tmp_path):
    ir = tmp_path / "ir"
    _write_ir(ir, "2402", [
        {"t": "narrate", "text": "English line.", "tok": 10},
        {"t": "say", "speaker": "Haruki", "text": "っ…ほら、終わった", "tok": 11},
        {"t": "narrate", "text": "日本語の本文が続く。", "tok": 12},
    ])
    res = CT.check_translation(str(ir), lang="en")
    assert len(res["errors"]) == 1
    assert "2402" in res["errors"][0] and "max contiguous run 2" in res["errors"][0]


def test_allows_single_isolated_kanji_explanation(tmp_path):
    ir = tmp_path / "ir"
    _write_ir(ir, "2013", [
        {"t": "narrate", "text": "English line one.", "tok": 0},
        {"t": "narrate", "text": 'Taking "wind" (風岡) from the name.', "tok": 1},
        {"t": "narrate", "text": "English line three.", "tok": 2},
    ])
    res = CT.check_translation(str(ir), lang="en")
    assert res["errors"] == []


def test_exempts_untranslated_digital_novel_stubs(tmp_path):
    ir = tmp_path / "ir"
    _write_ir(ir, "5001", [
        {"t": "narrate", "text": "See the Digital Novel folder.", "tok": 0},
        {"t": "narrate", "text": "日本語の小説本文その一。", "tok": 1},
        {"t": "narrate", "text": "日本語の小説本文その二。", "tok": 2},
        {"t": "narrate", "text": "日本語の小説本文その三。", "tok": 3},
        {"t": "narrate", "text": "日本語の小説本文その四。", "tok": 4},
    ])
    res = CT.check_translation(str(ir), lang="en")
    assert res["errors"] == []
    assert res["stats"]["untranslated_bonus"] == 1


def test_catches_untranslated_choice_in_ir_and_flow(tmp_path):
    ir = tmp_path / "ir"
    _write_ir(ir, "3904", [
        {"t": "choice", "tok": 5, "options": [
            {"n": 1, "goto": None, "text": "眼鏡を外す"},
            {"n": 2, "goto": None, "text": "Keep going"},
        ]},
    ])
    flow = tmp_path / "flow.json"
    flow.write_text(json.dumps({"nodes": [
        {"id": "3904-386", "options": [{"n": 1, "text": "眼鏡を外す"}]},
    ]}))
    res = CT.check_translation(str(ir), flow_path=str(flow), lang="en")
    assert len(res["errors"]) == 2
    assert any("3904[0]" in e for e in res["errors"])
    assert any("flow:3904-386" in e for e in res["errors"])


def test_catches_mojibake_and_drift_warnings(tmp_path):
    ir = tmp_path / "ir"
    _write_ir(
        ir,
        "1002",
        [{"t": "narrate", "text": "Broken \ufffd text.", "tok": 0}],
        warnings=["event drift: hybrid 1 vs jp 2; spine replay skipped"],
    )
    res = CT.check_translation(str(ir), lang="en")
    assert len(res["errors"]) == 2
    assert any("mojibake" in e for e in res["errors"])
    assert any("event drift" in e for e in res["errors"])


def test_ref_parity_catches_empty_drop_and_routing_drift(tmp_path):
    ref = tmp_path / "ref"
    alt = tmp_path / "alt"
    _write_ir(ref, "2003", [
        {"t": "narrate", "text": "Line one.", "tok": 0},
        {"t": "choice", "tok": 1, "options": [{"n": 1, "goto": "2401", "text": "A"}]},
    ])
    _write_ir(alt, "2003", [
        {"t": "narrate", "text": "", "tok": 0},
        {"t": "choice", "tok": 1, "options": [{"n": 1, "goto": None, "text": "A"}]},
    ])
    res = CT.check_translation(str(alt), ref_ir_dir=str(ref), lang="en")
    assert len(res["errors"]) == 2
    assert any("empty display text" in e for e in res["errors"])
    assert any("choice routing drift" in e for e in res["errors"])


def test_cjk_speakers_warn_by_default_and_fail_under_strict(tmp_path):
    ir = tmp_path / "ir"
    _write_ir(ir, "1005", [
        {"t": "latch", "name": "雪菜の母", "tok": 0},
        {"t": "say", "speaker": "雪菜の母", "text": "It's in the cupboard.", "tok": 1},
    ])
    res = CT.check_translation(str(ir), lang="en")
    assert res["errors"] == []
    assert len(res["warnings"]) == 1 and "雪菜の母" in res["warnings"][0]

    strict = CT.check_translation(str(ir), lang="en", strict_speakers=True)
    assert len(strict["errors"]) == 1 and "雪菜の母" in strict["errors"][0]


def test_jp_mode_skips_language_checks_but_keeps_mojibake_and_parity(tmp_path):
    ir = tmp_path / "ir"
    _write_ir(ir, "2402", [
        {"t": "say", "speaker": "春希", "text": "日本語のセリフ。", "tok": 0},
        {"t": "narrate", "text": "日本語の地の文。", "tok": 1},
    ])
    res = CT.check_translation(str(ir), lang="jp")
    assert res["errors"] == [] and res["warnings"] == []
    assert res["stats"]["untranslated_bonus"] == 0

    _write_ir(ir, "2403", [
        {"t": "choice", "tok": 2, "options": [
            {"n": 1, "goto": None, "text": "選択肢\ufffd"},
        ]},
    ])
    res2 = CT.check_translation(str(ir), lang="jp")
    assert len(res2["errors"]) == 1
    assert "2403[0] opt1" in res2["errors"][0] and "mojibake" in res2["errors"][0]


def test_jp_gate_rejects_lost_or_changed_verified_movie_progress(tmp_path):
    ref, alt = tmp_path / "ref", tmp_path / "alt"
    movie = {"t": "movie", "id": "mv14", "tok": 0}
    tracked = {**movie, "movieFlag": 213, "movieFlagConf": "high"}
    _write_ir(ref, "2516", [tracked])
    for event in (movie, {**tracked, "movieFlag": 214}, {**tracked, "movieFlagConf": "hypothesis"}):
        _write_ir(alt, "2516", [event])
        result = CT.check_translation(str(alt), ref_ir_dir=str(ref), lang="jp")
        assert result["errors"] == ["2516[0]: movie progress drift vs ref"]
