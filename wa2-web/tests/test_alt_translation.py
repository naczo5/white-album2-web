"""Alternative-translation build tests.

Covers the manuscript-less tail-fragment rejoin (pure fold + anchor
scanning), the `--alt` spec parser, and the per-translation flow
derivation (base routing, alt option text/goto). Optional corpus tests use
`WA2_SCRIPT_PAK` for JP movies and `WA2_TD_EN_PAK` + `WA2_GAME` for TodokanaiTL.
"""

import json
import os
import struct
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "tools"))

import build as B  # noqa: E402
import build_ir as IR  # noqa: E402


class TestFoldFragments:
    def test_folds_direct_fragment(self):
        toks = ["hello", "wor", "ld"]
        warnings: list[str] = []
        out, folded, orphans = IR.fold_fragments(toks, {2: 1}, warnings)
        assert out[:2] == ["hello", "world"]
        assert out[2] == ""
        assert (folded, orphans) == (1, 0)
        assert warnings == []

    def test_folds_chain_in_reverse_order(self):
        # The line token is "The snow"; fragment 1 continues it and
        # fragment 2 continues fragment 1. The full line must come back
        # as one string (not "The snow" + a half-folded fragment).
        toks = ["The snow", " melts", " at dusk."]
        out, folded, _ = IR.fold_fragments(toks, {1: 0, 2: 1}, [])
        assert out[0] == "The snow melts at dusk."
        assert out[1] == out[2] == ""
        assert folded == 2

    def test_counts_unlabeled_orphans(self):
        toks = ["abcdefgh", "ij", "orphan"]
        warnings: list[str] = []
        out, folded, orphans = IR.fold_fragments(toks, {1: 0}, warnings)
        assert out[0] == "abcdefghij"
        assert orphans == 1
        assert "1 unlabeled tail fragments" in warnings[0]

    def test_shape_preserved(self):
        toks = ["a", "b", "c", "d"]
        out, _, _ = IR.fold_fragments(toks, {3: 2}, [])
        assert len(out) == len(toks)


class TestRejoinGuards:
    def test_none_bnr_is_passthrough(self):
        toks = ["a", "b"]
        out, folded, orphans = IR.rejoin_tail_fragments(toks, None, [])
        assert out is toks and folded == 0 and orphans == 0

    def test_empty_bnr_is_passthrough(self):
        toks = ["a", "b"]
        out, folded, _ = IR.rejoin_tail_fragments(toks, b"", [])
        assert out is toks and folded == 0

    def test_manuscript_pass_preserves_rejoined_stat(self):
        import struct
        bnr = b"\x00" * 28 + struct.pack("<10I", 3, 0, 4, 131, 3, 1, 4, 131, 6, 30)
        mao = [{"japanese": "日本語", "english": "Manuscript line."}]
        ir, stats = IR.build_script_ir("日本語".encode("cp932"), b"Manu,script line.", mao, en_bnr=bnr)
        assert stats["rejoined"] == 1
        assert stats["manuscript"] == 1
        assert ir["events"][0]["text"] == "Manuscript line."

        ir_en, stats_en = IR.build_script_ir(None, b"Manu,script line.", mao, en_bnr=bnr)
        assert stats_en["rejoined"] == 1
        assert stats_en["manuscript"] == 1
        assert ir_en["events"][0]["text"] == "Manuscript line."


class TestMergeSplitTokens:
    def test_en_only_split_fills_untranslated_range_only(self):
        jp = ["前文。", "春希", "「あ」", "本文。", "結び。"]
        base = ["Intro.", "春希", "「あ」", "Body (base).", "結び。"]
        split = ["前文。", "Haruki", '"Ah."', "Body (split).", "Ending."]
        merged, filled = IR.merge_split_tokens(jp, base, [(split, None)])
        assert merged == ["Intro.", "Haruki", '"Ah."', "Body (base).", "Ending."]
        assert filled == 3

    def test_jp_suffix_split_aligns_to_tail(self):
        # Mirrors 1012_030 / 1012_030_2: split JP [1:] == base JP tail.
        tail_jp = [f"文{i}。" for i in range(12)]
        jp = ["", "冒頭。", "続き。"] + tail_jp
        base = ["", "Start.", "Next."] + tail_jp
        split_jp = [""] + tail_jp
        split_en = [""] + [f"Line {i}." for i in range(12)]
        merged, filled = IR.merge_split_tokens(jp, base, [(split_en, split_jp)])
        assert filled == 12
        assert merged[:3] == ["", "Start.", "Next."]
        assert merged[3:] == [f"Line {i}." for i in range(12)]

    def test_unrelated_jp_script_is_ignored(self):
        jp = [f"文{i}。" for i in range(15)]
        base = list(jp)
        other_jp = [""] + [f"別{i}。" for i in range(12)]
        other_en = [""] + [f"Other {i}." for i in range(12)]
        merged, filled = IR.merge_split_tokens(jp, base, [(other_en, other_jp)])
        assert filled == 0
        assert merged == base

    def test_hybrid_rejoins_split_tail_fragments_before_merging(self):
        import struct
        jp = "前文。,後文。".encode("cp932")
        base_en = "Intro.,後文。".encode("cp932")
        # Split translates tok 1 with a tail fragment at tok 2 anchored to tok 1.
        split_en = "前文。,Second ,part.".encode("cp932")
        split_bnr = b"\x00" * 28 + struct.pack("<10I", 3, 1, 4, 131, 3, 2, 4, 131, 6, 30)
        ir, stats = IR.build_script_ir(
            jp, base_en, None, en_splits=[(split_en, split_bnr, None)]
        )
        assert stats["split_merged"] == 1
        assert stats["rejoined"] == 1
        assert [e["text"] for e in ir["events"]] == ["Intro.", "Second part."]


class TestBuildPakSpeakerMap:
    def test_recovers_apostrophe_names_and_untranslated_singletons(self):
        jp1 = "雪菜の母,「ん？」,春希,「はい」".encode("cp932")
        en1 = "Setsuna's Mother,\"Hmm?\",Haruki,\"Yes.\"".encode("cp932")
        jp2 = "春希,「ただいま」".encode("cp932")
        en2 = "春希,\"I'm home.\"".encode("cp932")

        spk = IR.build_pak_speaker_map([(jp1, en1), (jp2, en2)])
        assert spk == {"雪菜の母": "Setsuna's Mother", "春希": "Haruki"}

        ir1, _ = IR.build_script_ir(jp1, en1, None, speaker_map=spk)
        assert ir1["events"][0] == {"t": "latch", "name": "Setsuna's Mother", "tok": 0}
        assert ir1["events"][1]["speaker"] == "Setsuna's Mother"

        ir2, _ = IR.build_script_ir(jp2, en2, None, speaker_map=spk)
        assert ir2["events"][0] == {"t": "latch", "name": "Haruki", "tok": 0}
        assert ir2["events"][1]["speaker"] == "Haruki"

    def test_skips_ambiguous_names(self):
        jp1 = "店員,「いらっしゃい」".encode("cp932")
        en1 = 'Clerk,"Welcome."'.encode("cp932")
        jp2 = "店員,「ご注文は」".encode("cp932")
        en2 = 'Waiter,"Your order?"'.encode("cp932")
        assert IR.build_pak_speaker_map([(jp1, en1), (jp2, en2)]) == {}

    def test_ignores_mojibake_and_structural_tokens(self):
        jp1 = "春希,「はい」,雪菜,「うん」".encode("cp932")
        en1 = b"B0101.tga,\"Yes.\",\x81,\"Yeah.\""
        assert IR.build_pak_speaker_map([(jp1, en1)]) == {}


class TestParseAlt:
    def test_parses_id_and_paks(self):
        assert B.parse_alt("todokanai=/a/en.pak,/b/sc.pak") == (
            "todokanai", ["/a/en.pak", "/b/sc.pak"])
        assert B.parse_alt("td=/a/en.pak") == ("td", ["/a/en.pak"])

    def test_rejects_bad_specs(self):
        with pytest.raises(SystemExit):
            B.parse_alt("nopaks")
        with pytest.raises(SystemExit):
            B.parse_alt("bad id=/a/en.pak")
        with pytest.raises(SystemExit):
            B.parse_alt("id=/a/en.txt")


class TestAltFlowFromBase:
    @staticmethod
    def _write(tmp_path, flow, alt_events):
        ir_dir = tmp_path / "ir"
        ir_dir.mkdir()
        (ir_dir / "2003.json").write_text(json.dumps({"events": alt_events}))
        base = tmp_path / "flow.json"
        base.write_text(json.dumps(flow))
        out = tmp_path / "alt-flow.json"
        B.alt_flow_from_base(str(base), str(ir_dir), str(out))
        return json.loads(out.read_text())

    def test_swaps_text_and_goto_keeps_hand_fields(self, tmp_path):
        flow = {
            "version": 1,
            "nodes": [{
                "id": "2003-242",
                "engine": {"script": "2003", "event": 0},
                "options": [
                    {"n": 1, "text": "base one", "goto": None},
                    {"n": 2, "text": "base two", "goto": "2401"},
                ],
                "date": "12/1",
                "status": "EXPERT_SOURCED",
            }],
        }
        alt_events = [{"t": "choice", "options": [
            {"n": 1, "text": "alt one", "goto": None},
            {"n": 2, "text": "alt two", "goto": "2401"},
        ]}]
        out = self._write(tmp_path, flow, alt_events)
        node = out["nodes"][0]
        assert [o["text"] for o in node["options"]] == ["alt one", "alt two"]
        assert [o["goto"] for o in node["options"]] == [None, "2401"]
        assert node["date"] == "12/1"
        assert node["status"] == "EXPERT_SOURCED"

    def test_adopts_engine_goto_association(self, tmp_path):
        # The two nodes where the alt IR's association is the cfg-verified
        # one: opt1 carries the goto, the last option falls through.
        flow = {
            "version": 1,
            "nodes": [{
                "id": "2019-1484",
                "engine": {"script": "2003", "event": 0},
                "options": [
                    {"n": 1, "text": "base one", "goto": None},
                    {"n": 2, "text": "base two", "goto": "2401"},
                    {"n": 3, "text": "base three", "goto": "2501"},
                ],
                "date": "12/24 ROUTER",
                "status": "EXPERT_SOURCED",
            }],
        }
        alt_events = [{"t": "choice", "options": [
            {"n": 1, "text": "alt one", "goto": "2401"},
            {"n": 2, "text": "alt two", "goto": "2501"},
            {"n": 3, "text": "alt three", "goto": None},
        ]}]
        out = self._write(tmp_path, flow, alt_events)
        assert [o["goto"] for o in out["nodes"][0]["options"]] == [
            "2401", "2501", None]

    def test_keeps_base_node_when_alt_event_is_not_a_choice(self, tmp_path):
        flow = {
            "version": 1,
            "nodes": [{
                "id": "2003-242",
                "engine": {"script": "2003", "event": 0},
                "options": [{"n": 1, "text": "base one", "goto": None}],
                "date": "12/1",
            }],
        }
        out = self._write(tmp_path, flow, [{"t": "narrate", "text": "drift"}])
        assert out["nodes"][0]["options"][0]["text"] == "base one"


class TestFilterVoicemap:
    @staticmethod
    def _irs(tmp_path, base_events, alt_events):
        base, alt = tmp_path / "ir", tmp_path / "ir_alt"
        base.mkdir()
        alt.mkdir()
        (base / "2001.json").write_text(json.dumps({"events": [{}] * base_events}))
        (alt / "2001.json").write_text(json.dumps({"events": [{}] * alt_events}))
        (base / "1002.json").write_text(json.dumps({"events": [{}] * 3}))
        (alt / "1002.json").write_text(json.dumps({"events": [{}] * 3}))
        return str(base), str(alt)

    def test_drops_misaligned_scripts_only(self, tmp_path):
        base, alt = self._irs(tmp_path, 5, 4)
        vm = {"version": 2,
              "map": {"2001": {"1": "k"}, "1002": {"2": "k"}},
              "chars": {"2001": {"1": 3}, "1002": {"2": 4}},
              "vols": {"2001": {"1": 128}, "1002": {"2": 192}}}
        out, dropped = B.filter_voicemap(vm, alt, base, ["2001", "1002"])
        assert dropped == ["2001"]
        assert "2001" not in out["map"] and "2001" not in out["chars"]
        assert "2001" not in out["vols"]
        assert out["map"]["1002"] == {"2": "k"}
        assert out["vols"]["1002"] == {"2": 192}

    def test_missing_ir_keeps_script(self, tmp_path):
        base, alt = self._irs(tmp_path, 5, 5)
        os.unlink(os.path.join(alt, "1002.json"))
        vm = {"version": 2, "map": {"1002": {"2": "k"}}, "chars": {}}
        out, dropped = B.filter_voicemap(vm, alt, base, ["1002"])
        assert dropped == [] and out["map"]["1002"] == {"2": "k"}


class TestWriteTranslationsIndex:
    def test_publishes_default_then_alt_metadata(self, tmp_path):
        data_dir = tmp_path / "data"
        (data_dir / "translations").mkdir(parents=True)
        B.write_translations_index(str(data_dir), ["todokanai"])
        idx = json.loads((data_dir / "translations" / "index.json").read_text())
        ids = [t["id"] for t in idx["translations"]]
        assert ids[0] == "mao"  # catalog default always first
        assert "todokanai" in ids
        alt = next(t for t in idx["translations"] if t["id"] == "todokanai")
        assert alt["repo"].endswith("WA2EnglishPatch")
        assert "default" not in idx["translations"][0]

    def test_publishes_jp_metadata(self, tmp_path):
        data_dir = tmp_path / "data"
        (data_dir / "translations").mkdir(parents=True)
        B.write_translations_index(str(data_dir), ["jp", "todokanai"])
        idx = json.loads((data_dir / "translations" / "index.json").read_text())
        ids = [t["id"] for t in idx["translations"]]
        assert ids == ["mao", "jp", "todokanai"]
        jp = next(t for t in idx["translations"] if t["id"] == "jp")
        assert jp["label"] == "Original Japanese"


class TestJpBuildOptions:
    def test_jp_without_game_preserves_translation_index(self, tmp_path, monkeypatch, capsys):
        index = tmp_path / "data" / "translations" / "index.json"
        index.parent.mkdir(parents=True)
        previous = b'{"translations":[{"id":"jp"}]}'
        index.write_bytes(previous)
        (tmp_path / "ir").mkdir()
        (tmp_path / "ir" / "index.json").write_text("[]")
        # Exercise main's publication decision without running the corpus tools.
        monkeypatch.setattr(B.subprocess, "run", lambda cmd, **kw: B.subprocess.CompletedProcess(cmd, 0))
        monkeypatch.setattr(sys, "argv", ["build.py", str(tmp_path), "--jp"])
        B.main()
        assert "--alt/--jp need --game" in capsys.readouterr().out
        assert index.read_bytes() == previous

        monkeypatch.setattr(sys, "argv", ["build.py", str(tmp_path)])
        B.main()
        assert not index.exists()

    def test_jp_special_requires_argument(self, monkeypatch):
        monkeypatch.setattr(sys, "argv", ["build.py", "--jp-special"])
        with pytest.raises(SystemExit, match="requires a path"):
            B.main()

    def test_jp_rebuild_checks_fresh_index_and_preserves_previous_pack(self, tmp_path):
        def pak(path, files):
            blob = bytearray(struct.pack("<4sIII", b"KCAP", 0, 0, len(files)))
            offset = 16 + 44 * len(files)
            for name, payload in files.items():
                blob.extend(struct.pack("<I24sIIII", 0, name.encode(), 0, 0, offset, len(payload)))
                offset += len(payload)
            path.write_bytes(blob + b"".join(files.values()))
            return str(path)

        movie = {"t": "movie", "tok": 0, "id": "mv14", "movieFlag": 213, "movieFlagConf": "high"}
        bnr = bytes(28) + struct.pack("<9I", 5, 3, 213, 3, 0, 4, 193, 6, 30)
        main = pak(tmp_path / "main.pak", {"1001.txt": b"mv14", "1001.bnr": bnr})
        special = tmp_path / "special.pak"
        base, data = tmp_path / "ir", tmp_path / "data"
        base.mkdir()
        data.mkdir()
        (data / "flow.json").write_text(json.dumps({"nodes": []}))
        (base / "index.json").write_text(json.dumps(["1001", "6001"]))
        (base / "1001.json").write_text(json.dumps({"script": "1001", "events": [movie]}))
        (base / "6001.json").write_text(json.dumps({
            "script": "6001", "events": [{"t": "narrate", "tok": 0, "text": "Fallback."}],
        }))
        scripts = data / "translations" / "jp" / "scripts"
        B.build_translation("jp", [], main, str(tmp_path), str(data))
        assert json.loads((scripts / "index.json").read_text()) == ["1001", "6001"]
        assert (scripts / "6001.json").read_bytes() == (base / "6001.json").read_bytes()
        assert json.loads((scripts / "1001.json").read_text())["events"] == [movie]

        # A supplied pack must provide its own special scripts. A stale
        # backfill from the previous invocation must never satisfy the gate.
        pak(special, {"notes.bin": b"x"})
        with pytest.raises(SystemExit, match="missing.*6001"):
            B.build_translation("jp", [str(special)], main, str(tmp_path), str(data))
        assert json.loads((scripts / "index.json").read_text()) == ["1001", "6001"]
        assert (scripts / "6001.json").read_bytes() == (base / "6001.json").read_bytes()

        pak(special, {"6001.txt": "テスト。".encode("cp932")})
        B.build_translation("jp", [str(special)], main, str(tmp_path), str(data))
        special_ir = json.loads((scripts / "6001.json").read_text(encoding="utf-8"))
        assert special_ir["events"][0]["text"] == "テスト。"

        # A special-only script has no JP spine. Its own exact anchor must
        # supply movie metadata for the translation parity gate.
        (base / "6001.json").write_text(json.dumps({"script": "6001", "events": [movie]}))
        pak(special, {"6001.txt": b"mv14", "6001.bnr": bnr})
        B.build_translation("jp", [str(special)], main, str(tmp_path), str(data))
        assert json.loads((scripts / "6001.json").read_text())["events"] == [movie]

    def test_standalone_movie_requires_exact_token(self):
        bnr = bytes(28) + struct.pack("<9I", 5, 3, 213, 3, 1, 4, 193, 6, 30)
        ir, _ = IR.build_script_ir(None, b"mv14", None, en_bnr=bnr)
        assert ir["events"] == [{"t": "movie", "tok": 0, "id": "mv14"}]


@pytest.mark.skipif(not os.environ.get("WA2_SCRIPT_PAK"), reason="set WA2_SCRIPT_PAK")
def test_jp_movie_flags_from_native_archive(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "argv", ["build_ir.py", os.environ["WA2_SCRIPT_PAK"], "", str(tmp_path)])
    IR.main()
    movies = [
        e for sid in json.loads((tmp_path / "index.json").read_text())
        for e in json.loads((tmp_path / f"{sid}.json").read_text(encoding="utf-8"))["events"]
        if e["t"] == "movie"
    ]
    assert len(movies) == 15
    assert all(e.get("movieFlagConf") == "high" and e["movieFlag"] >= 200 for e in movies)
    assert {e["id"] for e in movies if e["movieFlag"] == 213} == {"mv12", "mv13", "mv14"}


TD_EN = os.environ.get("WA2_TD_EN_PAK")
GAME = os.environ.get("WA2_GAME")


@pytest.mark.skipif(not (TD_EN and GAME), reason="set WA2_TD_EN_PAK + WA2_GAME")
def test_corpus_rejoin_2411(tmp_path):
    """One real script: previously truncated lines come back complete."""
    import subprocess
    jp_pak = os.path.join(GAME, "script.pak")
    out = tmp_path / "ir"
    subprocess.run([sys.executable, os.path.join(
        os.path.dirname(__file__), "..", "tools", "build_ir.py"),
        jp_pak, TD_EN, "", str(out)], check=True, capture_output=True)
    events = json.loads((out / "2411.json").read_text())["events"]
    texts = [e.get("text") or "" for e in events if e.get("t") in ("say", "narrate")]
    joined = [t for t in texts if "edge of collapsing" in t]
    assert joined, "2411 narrative line missing"
    assert "made an impression" in joined[0]

    # The JP dialogue brackets must leave the entire Todokanai style
    # wrapper intact for the reader, without changing token/voice anchors.
    scene = json.loads((out / "2033.json").read_text())["events"]
    line = scene[147]
    assert (line["t"], line["tok"]) == ("say", 150)
    assert line["text"].lower().startswith('<s0"') and line["text"].endswith('">')
