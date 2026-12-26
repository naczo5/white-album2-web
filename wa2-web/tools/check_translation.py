"""General translation-integrity and completeness gate for built scenario IR.

Catches build, overlay and encoding defects across translations. Japanese
builds run the structural and encoding checks and skip checks 4–6.

  1. Mojibake (`U+FFFD` replacement characters) in any text/speaker/choice.
  2. Spine / display drift warnings in scenario IR.
  3. Structural parity vs a reference IR (event count, `t`, `tok`, choice
     `(n, goto)` routing, verified movie flags, and silent empty-text drops).
  4. Mid-scene untranslated JP runs (`>= 2` contiguous JP display lines) or
     untranslated main-story (`1xxx`-`3xxx`) scripts.
  5. Untranslated CJK choice option labels in IR or `flow.json`.
  6. Untranslated CJK speaker names (`say.speaker` / `latch.name`) in
     translated scripts (reported as warnings by default, or errors under
     `--strict-speakers`).

Usage:
  python3 tools/check_translation.py IR_DIR [--flow FLOW_JSON] [--ref REF_IR_DIR]
                                     [--lang en|jp] [--strict-speakers]
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys

# CJK characters excluding lone katakana prolonged sound mark ー (U+30FC),
# which some English patches use as an em-dash.
CJK_RE = re.compile(r"[\u3040-\u309f\u30a1-\u30fa\u30fd-\u30ff\u3400-\u4dbf\u4e00-\u9fff]")
JP_LINE_RE = re.compile(
    r"[\u3040-\u309f\u30a1-\u30fa\u30fd-\u30ff\u3400-\u4dbf\u4e00-\u9fff]{3,}"
)
_DN_PREFIXES = ("50", "51", "52", "53", "54", "70", "71", "72", "73")


def _is_untranslated_dn(sid: str, jp_count: int, total_disp: int) -> bool:
    """Digital Novels (5000..5499, 7000..7399) may be intentionally left in JP."""
    if not sid.startswith(_DN_PREFIXES) or total_disp == 0:
        return False
    return (jp_count / total_disp) >= 0.80


def check_translation(
    ir_dir: str,
    *,
    flow_path: str | None = None,
    ref_ir_dir: str | None = None,
    lang: str = "en",
    strict_speakers: bool = False,
) -> dict:
    """Audit all script IR files in `ir_dir` (and optional `flow_path`).

    Returns `{"errors": [...], "warnings": [...], "stats": {...}}`. Pure
    (reads files only, no side effects).
    """
    errors: list[str] = []
    warnings: list[str] = []
    check_lang = lang.lower() != "jp"

    scripts_checked = 0
    untranslated_bonus: list[str] = []
    cjk_speakers: dict[str, set[str]] = {}
    cjk_speaker_events = 0

    script_files = sorted(
        p for p in glob.glob(os.path.join(ir_dir, "*.json"))
        if os.path.basename(p) != "index.json"
    )

    for path in script_files:
        sid = os.path.basename(path)[:-5]
        scripts_checked += 1
        with open(path, encoding="utf-8") as f:
            ir = json.load(f)
        events = ir.get("events") or []

        # 1. Spine / display drift warnings emitted during build
        for w in ir.get("warnings") or []:
            if "event drift" in w or "display drift" in w:
                errors.append(f"{sid}: build drift warning: {w}")

        # 2. Structural parity + empty-drop check against reference IR
        ref_events = None
        if ref_ir_dir:
            ref_path = os.path.join(ref_ir_dir, sid + ".json")
            if os.path.exists(ref_path):
                with open(ref_path, encoding="utf-8") as f:
                    ref_events = json.load(f).get("events") or []
                if len(events) != len(ref_events):
                    errors.append(
                        f"{sid}: event count drift ({len(events)} vs ref {len(ref_events)})"
                    )
                    ref_events = None

        # Per-event checks
        disp = [e for e in events if e.get("t") in ("say", "narrate")]
        jp_flags = [bool(JP_LINE_RE.search(e.get("text") or "")) for e in disp]
        jp_count = sum(jp_flags)
        dn_untranslated = check_lang and _is_untranslated_dn(sid, jp_count, len(disp))
        if dn_untranslated:
            untranslated_bonus.append(sid)
        disp_type_diffs = 0

        for i, ev in enumerate(events):
            t = ev.get("t")
            txt = ev.get("text") or ""

            # Mojibake check
            if "\ufffd" in txt:
                errors.append(f"{sid}[{i}] ({t}): mojibake U+FFFD in text")
            for field in ("speaker", "name"):
                val = ev.get(field) or ""
                if "\ufffd" in val:
                    errors.append(f"{sid}[{i}] ({t}): mojibake U+FFFD in {field}")
            if t == "choice":
                for o in ev.get("options") or []:
                    if "\ufffd" in (o.get("text") or ""):
                        errors.append(f"{sid}[{i}] opt{o.get('n')}: mojibake U+FFFD")

            # Structural parity & silent empty-text drop vs ref
            if ref_events is not None:
                rev = ref_events[i]
                rt = rev.get("t")
                if ev.get("tok") != rev.get("tok"):
                    errors.append(
                        f"{sid}[{i}]: tok drift ({t}@{ev.get('tok')} "
                        f"vs ref {rt}@{rev.get('tok')})"
                    )
                elif t != rt:
                    if t in ("say", "narrate", "latch") and rt in ("say", "narrate", "latch"):
                        disp_type_diffs += 1
                    else:
                        errors.append(
                            f"{sid}[{i}]: structural spine mismatch ({t}@{ev.get('tok')} "
                            f"vs ref {rt}@{rev.get('tok')})"
                        )
                elif t == "movie" and rev.get("movieFlagConf") == "high":
                    if any(ev.get(k) != rev.get(k) for k in ("id", "movieFlag", "movieFlagConf")):
                        errors.append(f"{sid}[{i}]: movie progress drift vs ref")
                elif t == "choice":
                    cur_r = [(o.get("n"), o.get("goto")) for o in ev.get("options") or []]
                    ref_r = [(o.get("n"), o.get("goto")) for o in rev.get("options") or []]
                    if cur_r != ref_r:
                        errors.append(
                            f"{sid}[{i}]: choice routing drift ({cur_r} vs ref {ref_r})"
                        )
                elif t in ("say", "narrate"):
                    if not txt.strip() and (rev.get("text") or "").strip():
                        errors.append(
                            f"{sid}[{i}] ({t}): empty display text where ref is non-empty"
                        )

            # Language checks (non-JP builds, outside intentionally untranslated DNs)
            if check_lang and not dn_untranslated:
                if t == "choice":
                    for o in ev.get("options") or []:
                        ot = o.get("text") or ""
                        if CJK_RE.search(ot):
                            errors.append(
                                f"{sid}[{i}] opt{o.get('n')}: untranslated CJK choice {ot!r}"
                            )
                elif t == "say":
                    sp = ev.get("speaker") or ""
                    if CJK_RE.search(sp):
                        cjk_speakers.setdefault(sp, set()).add(sid)
                        cjk_speaker_events += 1
                elif t == "latch":
                    nm = ev.get("name") or ""
                    if CJK_RE.search(nm):
                        cjk_speakers.setdefault(nm, set()).add(sid)
                        cjk_speaker_events += 1

        if disp_type_diffs:
            warnings.append(
                f"{sid}: {disp_type_diffs} display-class diffs (say/narrate/latch) vs ref"
            )

        # Contiguous JP display-line run & untranslated main-story check
        if check_lang and not dn_untranslated and jp_count > 0:
            max_run = cur_run = 0
            first_run_tok = None
            cur_start_tok = None
            for ev, is_jp in zip(disp, jp_flags):
                if is_jp:
                    if cur_run == 0:
                        cur_start_tok = ev.get("tok")
                    cur_run += 1
                    if cur_run > max_run:
                        max_run = cur_run
                        first_run_tok = cur_start_tok
                else:
                    cur_run = 0
            if max_run >= 2:
                errors.append(
                    f"{sid}: {jp_count}/{len(disp)} untranslated JP lines "
                    f"(max contiguous run {max_run}, starting at tok {first_run_tok})"
                )
            elif sid[:1] in ("1", "2", "3") and disp and (jp_count / len(disp)) >= 0.50:
                errors.append(
                    f"{sid}: main-story script is untranslated ({jp_count}/{len(disp)} JP)"
                )

    # Choice option check in flow.json
    if flow_path and os.path.exists(flow_path):
        with open(flow_path, encoding="utf-8") as f:
            flow = json.load(f)
        for node in flow.get("nodes") or []:
            nid = node.get("id", "?")
            for o in node.get("options") or []:
                ot = o.get("text") or ""
                if "\ufffd" in ot:
                    errors.append(f"flow:{nid} opt{o.get('n')}: mojibake U+FFFD")
                if check_lang and CJK_RE.search(ot):
                    errors.append(
                        f"flow:{nid} opt{o.get('n')}: untranslated CJK choice {ot!r}"
                    )

    if cjk_speakers:
        summary = ", ".join(
            f"{sp!r} ({len(sids)} scripts)"
            for sp, sids in sorted(cjk_speakers.items(), key=lambda kv: -len(kv[1]))[:8]
        )
        msg = (
            f"untranslated CJK speaker/latch names in {cjk_speaker_events} events "
            f"({len(cjk_speakers)} distinct): {summary}"
        )
        if strict_speakers:
            errors.append(msg)
        else:
            warnings.append(msg)

    return {
        "errors": errors,
        "warnings": warnings,
        "stats": {
            "scripts": scripts_checked,
            "untranslated_bonus": len(untranslated_bonus),
            "cjk_speaker_events": cjk_speaker_events,
            "cjk_speakers_distinct": len(cjk_speakers),
        },
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("ir_dir", help="Directory containing built <script>.json IR files")
    ap.add_argument("--flow", dest="flow_path", default=None, help="Optional flow.json to audit")
    ap.add_argument("--ref", dest="ref_ir_dir", default=None, help="Optional reference IR dir for spine parity")
    ap.add_argument("--lang", default="en", help="Target language code ('jp' skips JP-text checks)")
    ap.add_argument(
        "--strict-speakers",
        action="store_true",
        help="Treat untranslated CJK speaker/latch names as errors instead of warnings",
    )
    args = ap.parse_args(argv)

    res = check_translation(
        args.ir_dir,
        flow_path=args.flow_path,
        ref_ir_dir=args.ref_ir_dir,
        lang=args.lang,
        strict_speakers=args.strict_speakers,
    )
    st = res["stats"]
    errs, warns = res["errors"], res["warnings"]
    bonus_note = f", {st['untranslated_bonus']} untranslated DN" if st["untranslated_bonus"] else ""
    print(
        f"translation check ({args.lang}): {st['scripts']} scripts, "
        f"{len(errs)} errors, {len(warns)} warnings{bonus_note}"
    )
    for w in warns[:20]:
        print(f"  WARN: {w}")
    for e in errs[:25]:
        print(f"  ERR:  {e}")
    if len(errs) > 25:
        print(f"  ... and {len(errs) - 25} more errors")
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main())
