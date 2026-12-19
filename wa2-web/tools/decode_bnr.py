r"""Decode .bnr presentation records to per-event data (static, no game run).

Complements tools/build_bgm.py (which owns the proven (4,158) BGM opcode).
This module decodes the remaining LSCR idioms identified by static analysis
(see docs/PARSING.md):

- image show anchors: token indices matching .txt grp/bak cues (verified)
- historical standalone fade heuristics are not emitted (6,16 is arithmetic).
- camera/zoom: `6,27 ... 5,4,FLOAT ... 6,18` (floats are seconds/magnitudes;
  medium confidence)

SE trigger shape notes: the ascending-integer-run shape
(1008_030.bnr body offsets 5029-5485, X in 447..817, each 1x, all < 1132
yet > token count) is documented in docs/PARSING.md, but a corpus-wide
filter catches JP token counters just as easily (false positives verified
during development), so value-range SE candidates are never emitted.
The true SE opcode is (4,164): statement [SE,255]+(4,164) (LSCR thunk
0x455720 -> SE channel allocator 0x406450; 12/12 corpus occurrences
address real SE.PAK numbers) and IS emitted below with conf="high".
Ambient channel playback is (4,165) [ch, se, fade_frames, loop, vol, mode]
(0x40f400; 99% of ids are SE.PAK numbers). (4,166) [ch,V] ends the
channel: V>0 fades it to silence over V frames, V<=0 stops immediately;
both emitted with conf="high" (see docs/PARSING.md).
Standing sprites are (4,154)/(4,155) [prefix_id, number, position, ...] ->
char\{prefix}{number:06d}.tga. The number is usually a folded sum of
pose and expression pushes. Dedicated (4,156)/(4,157) calls hide slots.
See docs/PARSING.md for the static evidence and confidence gates.

Presentation ops (peer cross-validated against galhack/WhiteAlbum2_iOS,
Apache-2.0; see docs/PARSING.md):
- (4,173) SetWeather [mode,sx,sy,count,flag2,index] -> weather
- (4,174) ChangeWeather [sx,sy,count,ignored,index], -1000 = unchanged ->
  partial `weather` rec (fields omitted when unchanged; renderer merges)
- (4,175) ResetWeather (no pushes) -> weatherStop
- (4,150) SetShake [type,strength,frames,...], emitted for proven types 1/9
- (4,203) Calender [year,month,day,dow,display], dow -1 computed -> cal
- (4,176/180/185/188/190/191) BMP load/release/alpha/move/rect/zoom; the
  image path is the first `(3,X)` string token -> bmp/bmpRelease/bmpAlpha/
  bmpMove/bmpRect/bmpScale
- (4,194) Wait [frames,0,0] -> wait (BMP clock only)
- (4,220/221) NovelMode/EroMode [flag] -> novel/ero

Output: {version: 2, recs: {script: [{ev, se?, amb?, ambStop?, cam?,
fadeMs?, weather?, weatherStop?, shake?, cal?, bmp?, bmpRelease?,
bmpAlpha?, bmpMove?, bmpRect?, bmpScale?, bgTransform?, wait?, novel?, ero?, conf}]}}
Only conf="high" records drive playback (fades + SE); anything weaker is
reference data the player ignores.
Usage:
  python3 decode_bnr.py MAIN_EN_PAK [SPECIAL_EN_PAK] OUT_JSON
"""

from __future__ import annotations

import json
import math
import os
import struct
import sys
from collections.abc import Callable, Iterator

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import kcap  # noqa: E402
import lzss  # noqa: E402
import parse_txt  # noqa: E402
import bnr_anchor  # noqa: E402
from proto_bgm import (  # noqa: E402
    code_off,
    find_se,
    frames_to_ms,
    iter_statements,
    load_bnr,
    load_txt,
    s32,
)

JPGAME: bytes | None = None

# (4,174) sentinel meaning "leave this field unchanged".
WEATHER_UNCHANGED = -1000
# Screen-shake types verified against WA2.exe (0x40c740..0x40d3f9) and
# upstream SceneShake::validate (types 0,1,2,9,12,13,15; scopes 0/0x100/0x200).
SHAKE_TYPES = (0, 1, 2, 9, 12, 13, 15)
SHAKE_SCOPES = (0, 0x100, 0x200)
CAM_EASE_MAX = 4


def _extract_img_args(
    s: list[int], ops: list[tuple[int, int]],
) -> tuple[int | None, int | None, int | None]:
    """X/Y/fade for (4,146)/(4,147)/(4,148) from multi-op LSCR statements.

    Trailing (4,132) or (6,0) appends one extra push (drop it). Variants
    per exe handlers 0x454f30 / 0x454fc0 / 0x455050 -> primitive 0x4167e0.
    """
    args = list(s)
    if any(o == 4 and a == 132 for o, a in ops) or (6, 0) in ops:
        if args:
            args = args[:-1]
    if ops == [(4, 147)] and len(args) == 8:
        return args[1], args[2], args[3]
    if (len(args) == 9 and args[-2:] == [1280, 720]
            and (6, 23) in ops and (6, 18) in ops):
        return args[1], args[2], args[3]
    if ((6, 27) in ops and len(args) >= 7
            and args[-3:] == [0, 0, 0]):
        return args[-7], args[-6], args[-4]
    if len(args) >= 6:
        return args[-6], args[-5], args[-4]
    if len(args) >= 4:
        return args[1], args[2], args[3]
    return None, None, None


def _update_tod(
    s: list[int], ops: list[tuple[int, int]], tod: int,
) -> int:
    """Apply opcode (4,170) (handler 0x455800 -> ds:0x5218ac time-of-day)."""
    if not any(o == 4 and a == 170 for o, a in ops):
        return tod
    if s:
        return s[-1]
    for i in range(len(ops) - 2):
        o0, a0 = ops[i]
        o1, a1 = ops[i + 1]
        o2, a2 = ops[i + 2]
        if o0 == 4 and a0 == 5 and o1 == 3 and o2 == 4 and a2 == 170:
            return a1
    return tod


def _stmt_bodies(payload: bytes) -> list[list[int]]:
    """Raw u32 bodies of each statement (words before the (6,30) split).

    `iter_statements` exposes pushes and ops separately, which loses their
    interleaving. Weather arguments use `(6,22)` (bitwise OR) and `(6,23)`
    (unary minus) between pushes, so the presentation decoders need the
    original word order.
    """
    base = code_off(payload)
    code = payload[base:]
    n = len(code) // 4
    if n == 0:
        return []
    vals = struct.unpack_from(f"<{n}I", code, 0)
    bodies: list[list[int]] = []
    cur: list[int] = []
    for v in vals:
        cur.append(v)
        if len(cur) >= 2 and cur[-2] == 6 and cur[-1] == 30:
            bodies.append(cur[:-2])
            cur = []
    return bodies


def _eval_stmt_body(body: list[int]) -> tuple[list, list[tuple[int, int]], bool]:
    """Evaluate a statement body's int stack down to the opcode calls.

    Returns (stack, ops, tainted). Only the numeric `(6,N)` operators and
    the target presentation calls used by these statements are modelled;
    local/global variable reads (1/2), other engine calls that may return a
    value, and unknown numeric operators set `tainted=True`, so the caller
    must not trust the stack.
    """
    stack: list = []
    ops: list[tuple[int, int]] = []
    tainted = False

    def pop() -> int:
        nonlocal tainted
        value = stack.pop() if stack else None
        if isinstance(value, int):
            return value
        tainted = True
        return 0

    i = 0
    while i < len(body):
        w = body[i]
        if w == 0 and i + 1 < len(body):
            # OP0 control-flow headers (IF/ELSEIF/ELSE/FOR/WHILE/SWITCH/
            # GOTO). These carry extra operand words; consuming only one
            # word misaligns the following push, e.g. the `0,4` ELSE
            # before a five-push (4,203) calendar statement.
            sub = body[i + 1]
            ops.append((0, sub))
            if sub == 2:
                width = 4
            elif sub == 5:
                width = 6
            elif sub == 7 and i + 2 < len(body):
                width = 4 + 2 * body[i + 2]
            elif sub in (3, 6, 12):
                width = 3
            else:
                width = 2
            i += width
            continue
        if w == 5 and i + 2 < len(body) and body[i + 1] == 3:
            stack.append(s32(body[i + 2]))
            i += 3
        elif w == 5 and i + 2 < len(body) and body[i + 1] == 4:
            stack.append(struct.unpack(
                "<f", struct.pack("<I", body[i + 2]))[0])
            i += 3
        elif w in (1, 2, 3, 4, 6) and i + 1 < len(body):
            op, arg = w, body[i + 1]
            ops.append((op, arg))
            i += 2
            if op == 6:
                if arg == 16:
                    b, a = pop(), pop()
                    stack.append(a + b)
                elif arg == 17:
                    b, a = pop(), pop()
                    stack.append(a - b)
                elif arg == 18:
                    b, a = pop(), pop()
                    stack.append(a * b)
                elif arg == 19:
                    b, a = pop(), pop()
                    stack.append(int(a / b) if b else 0)
                elif arg == 20:
                    b, a = pop(), pop()
                    stack.append(a % b if b else 0)
                elif arg == 21:
                    b, a = pop(), pop()
                    stack.append(a & b)
                elif arg == 22:
                    b, a = pop(), pop()
                    stack.append(a | b)
                elif arg == 23:
                    stack.append(-pop())
                elif arg == 24:
                    stack.append(0 if pop() else 1)
                elif arg == 25:
                    stack.append(pop() + 1)
                elif arg == 26:
                    stack.append(pop() - 1)
                elif arg in (0, 28, 29, 30):
                    pass
                else:
                    tainted = True
            elif op in (1, 2):
                # Local/global variable reads push a value.
                tainted = True
            elif op == 4:
                # Void side-effect calls that push nothing onto the LSCR stack;
                # value-returning calls (GetTimer, GetSkip, GetClick, Rand,
                # IsBmpLoading, IsBmpReleased, WaitTimer, ...) must still taint.
                if arg not in (5, 131, 135, 136, 139, 140, 141, 144, 146, 147,
                               148, 150, 151, 152, 153, 154, 155, 156, 157,
                               158, 159, 161, 165, 166, 167, 168, 170, 171,
                               172, 173, 174, 175, 176, 177, 180, 185, 188,
                               190, 191, 194, 195, 203, 210, 211, 212, 213,
                               214, 220, 221, 225, 226, 227, 229, 230, 231,
                               233, 234, 235, 236):
                    tainted = True
        else:
            i += 1
    return stack, ops, tainted


BMP_TARGETS = {176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187,
               188, 189, 190, 191}


def _eval_bmp_args(
    body: list[int], tokens: list[str] | None,
) -> tuple[list, int | None, bool]:
    """Evaluate one BMP statement, preserving the mixed int/float/string
    argument order the VM pushes.

    The generic `iter_statements` split separates pushes from `(3,X)` string
    tokens; BMP handlers need the original order (e.g. LoadBmp is
    `[id, file, z, type, "", alpha, folder, flag]`). Returns
    (args, target_call_id, tainted).
    """
    stack: list = []
    target: int | None = None
    tainted = False
    i = 0
    while i < len(body):
        w = body[i]
        if w == 0 and i + 1 < len(body):
            sub = body[i + 1]
            if sub == 2:
                width = 4
            elif sub == 5:
                width = 6
            elif sub == 7 and i + 2 < len(body):
                width = 4 + 2 * body[i + 2]
            elif sub in (3, 6, 12):
                width = 3
            else:
                width = 2
            i += width
            continue
        if w == 5 and i + 2 < len(body) and body[i + 1] == 3:
            stack.append(s32(body[i + 2]))
            i += 3
        elif w == 5 and i + 2 < len(body) and body[i + 1] == 4:
            stack.append(struct.unpack("<f", struct.pack("<I", body[i + 2]))[0])
            i += 3
        elif w == 3 and i + 1 < len(body):
            idx = body[i + 1]
            if tokens is None or not 0 <= idx < len(tokens):
                tainted = True
                stack.append("")
            else:
                stack.append(tokens[idx])
            i += 2
        elif w in (2, 4, 6) and i + 1 < len(body):
            op, arg = w, body[i + 1]
            i += 2
            if op == 4:
                target = arg
                # The call terminates the statement's arguments.
                break
            if op == 2:
                tainted = True
                continue
            if arg == 30 or arg in (0, 28, 29):
                continue
            if arg in (23, 24, 25, 26):
                # Unary: pop one, push one (the shared `_eval_stmt_body` has
                # the same distinction; popping two shifts later args).
                b = stack.pop() if stack else 0
                if not isinstance(b, int):
                    tainted = True
                    stack.append(0)
                    continue
                stack.append(-b if arg == 23 else
                              0 if (arg == 24 and b) else
                              1 if arg == 24 else
                              b + 1 if arg == 25 else b - 1)
                continue
            b = stack.pop() if stack else 0
            a = stack.pop() if stack else 0
            if not isinstance(a, int) or not isinstance(b, int):
                tainted = True
                stack.append(0)
                continue
            try:
                if arg == 16:
                    stack.append(a + b)
                elif arg == 17:
                    stack.append(a - b)
                elif arg == 18:
                    stack.append(a * b)
                elif arg == 19:
                    stack.append(int(a / b) if b else 0)
                elif arg == 20:
                    stack.append(a % b if b else 0)
                elif arg == 21:
                    stack.append(a & b)
                elif arg == 22:
                    stack.append(a | b)
                else:
                    tainted = True
            except (TypeError, ValueError):
                tainted = True
        elif w == 1:
            tainted = True
            i += 2
        else:
            i += 1
    return stack, target, tainted


def bmp_records(body: list[int], tokens: list[str] | None,
                ev: int) -> list[dict]:
    """Decode the BMP overlay family (0xb0..0xbf) used by the corpus.

    LoadBmp is `[id, file, z, type, "", alpha, folder, independent]`; SetBmpParam
    `[id, mode, alpha, frames]`; SetBmpMove `[id, x, y]`; SetBmpZoom
    `[id, x, y, w, h]`; SetBmpZoom2 `[id, x, y, scale]`. Anime/AVI and the
    peer's no-op parameter handlers are not emitted. Only the proven
    identity/alpha/geometry records drive the renderer.
    """
    args, target, tainted = _eval_bmp_args(body, tokens)
    if tainted or target not in BMP_TARGETS or not args:
        return []
    ints = [x for x in args if isinstance(x, int)]
    if target == 176:  # LoadBmp
        # Preserve the VM's positional argument order. In particular, arg 7
        # selects the independent draw group; deriving it from the image name
        # or folder changes both z ordering and background lifetime.
        if (len(args) != 8 or not isinstance(args[0], int)
                or not isinstance(args[1], str)
                or not isinstance(args[2], int)
                or not isinstance(args[3], int)
                or args[4] != ""
                or not isinstance(args[5], int)
                or not isinstance(args[6], str)
                or not isinstance(args[7], int)):
            return []
        fid, file, z, image_type, _palette, alpha, folder, independent = args
        if (not file.lower().endswith((".tga", ".bmp", ".png", ".webp"))
                or image_type not in (0, 1, 2)
                or alpha != 256
                or independent not in (0, 1)):
            return []
        if not 0 <= fid < 32 or not 0 <= z <= 255:
            return []
        rec = {"id": fid, "file": file, "z": z,
               "independent": bool(independent)}
        if folder:
            rec["folder"] = folder
        return [{"ev": ev, "bmp": rec, "conf": "high"}]
    if target == 177:  # LoadBmpAnime [id, file, z, pal, alpha, folder, independent]
        if (len(args) != 7 or not isinstance(args[0], int)
                or not isinstance(args[1], str)
                or not isinstance(args[2], int)
                or args[3] != ""
                or args[4] != 256
                or not isinstance(args[5], str)
                or not isinstance(args[6], int)):
            return []
        fid, file, z, _pal, _alpha, folder, independent = args
        if (not file.lower().endswith(".ani")
                or not 0 <= fid < 32
                or not 0 <= z <= 255
                or independent not in (0, 1)):
            return []
        rec = {"id": fid, "file": file, "z": z,
               "independent": bool(independent)}
        if folder:
            rec["folder"] = folder
        return [{"ev": ev, "bmpAnime": rec, "conf": "high"}]
    if target == 180:  # ReleaseBmp
        if ints and 0 <= ints[0] < 32:
            return [{"ev": ev, "bmpRelease": ints[0], "conf": "high"}]
        return []
    if target == 185:  # SetBmpParam [id, mode, alpha, frames]
        if len(ints) >= 4 and 0 <= ints[0] < 32 and 0 <= ints[2] <= 255:
            return [{"ev": ev,
                     "bmpAlpha": {"id": ints[0], "mode": ints[1],
                                  "alpha": ints[2],
                                  "frames": max(0, ints[3])},
                     "conf": "high"}]
        return []
    if target == 188:  # SetBmpMove [id, x, y]
        if len(ints) >= 3 and 0 <= ints[0] < 32 and all(
                0 <= v <= 8192 for v in ints[1:3]):
            return [{"ev": ev,
                     "bmpMove": {"id": ints[0], "x": ints[1], "y": ints[2]},
                     "conf": "high"}]
        return []
    if target == 190:  # SetBmpZoom [id, x, y, w, h]
        if len(ints) >= 5 and 0 <= ints[0] < 32 and all(
                0 <= v <= 8192 for v in ints[1:5]) and ints[3] > 0 and ints[4] > 0:
            return [{"ev": ev,
                     "bmpRect": {"id": ints[0], "x": ints[1], "y": ints[2],
                                 "w": ints[3], "h": ints[4]},
                     "conf": "high"}]
        return []
    if target == 191:  # SetBmpZoom2 [id, x, y, scale]
        if (len(args) == 4 and all(isinstance(v, int) for v in args[:3])
                and isinstance(args[3], (int, float)) and 0 <= args[0] < 32
                and all(0 <= v <= 8192 for v in args[1:3])
                and 0 <= args[3] <= 100):
            return [{"ev": ev,
                     "bmpScale": {"id": args[0], "x": args[1], "y": args[2],
                                  "scale": args[3]},
                     "conf": "high"}]
        return []
    return []


def mode_records(body: list[int], ev: int,
                 include_wait: bool = True) -> list[dict]:
    """NovelMode (220), EroMode (221), NB/NBR (233/234), Demo (136), K (135), Wait/Wait2 (194/236)."""
    args, target, tainted = _eval_bmp_args(body, None)
    if tainted or target is None:
        return []
    if target == 135:
        if not args:
            return [{"ev": ev, "waitKey": True, "conf": "high"}]
        return []
    if target == 136:
        if len(args) == 2 and all(isinstance(v, int) for v in args):
            return [{"ev": ev, "demoMode": {"mode": args[0], "ticks": args[1]}, "conf": "high"}]
        return []
    if target in (194, 236):
        if not include_wait:
            return []
        if not args or (target == 194 and len(args) >= 2 and args[1] != 0):
            return []
        if target == 236 and (len(args) != 4 or not all(isinstance(v, int) for v in args)):
            return []
        frames = args[0]
        if isinstance(frames, int) and 0 <= frames <= 60_000:
            row: dict = {"ev": ev, "wait": frames, "conf": "high"}
            if target == 236 and args[1] != 0:
                row["waitRelative"] = True
            if len(args) >= 3 and isinstance(args[2], int) and args[2] != 0:
                row["waitUninterruptible"] = True
            if target == 236 and args[3] == 1:
                row["waitReadable"] = True
            return [row]
        return []
    if target in (233, 234):
        if len(args) == 2 and all(isinstance(v, int) for v in args):
            frames, wait = args
            if -2 <= frames <= 60_000:
                row = {"ev": ev, "novelHide": {"hide": target == 233, "frames": frames}, "conf": "high"}
                if wait != 0:
                    row["novelHide"]["wait"] = True
                return [row]
        return []
    if not args or target not in (220, 221):
        return []
    flag = args[0]
    if not isinstance(flag, int):
        return []
    if target == 220:
        return [{"ev": ev, "novel": flag != 0, "conf": "high"}]
    return [{"ev": ev, "ero": flag == 1, "conf": "high"}]


def _weekday(year: int, month: int, day: int) -> int:
    """Day-of-week for (4,203) dow == -1 (Sunday = 0).

    Same Zeller-style reduction the engine/peer port applies after moving
    January/February into the previous year.
    """
    y, m = year, month
    if m in (1, 2):
        y -= 1
        m += 12
    v = (day + y + y // 400 + (13 * m + 8) // 5
         - y // 100 + y // 4)
    return v % 7


def _fade_frames_to_ms(frames: int) -> int | None:
    """Convert positive frame counts (and -1=15f, -2=30f sentinels) to ms."""
    return frames_to_ms({-1: 15, -2: 30}.get(frames, frames))


def presentation_records(
    body: list[int],
    ev: int,
    tokens: list[str] | None = None,
    base_script: str | None = None,
) -> list[dict]:
    """Decode colour/chroma/effct/weather/shake/camera/voice/calendar statements.

    Every target statement carries its numeric/string arguments in the
    same body after `_eval_stmt_body` / `_eval_bmp_args` consumes OP0 headers.
    """
    stack, ops, tainted = _eval_stmt_body(body)
    out: list[dict] = []
    calls_all = [a for o, a in ops if o == 4 and a != 5]

    # SetEffctMode (4,172) [fileTok, selector] uses a (3,X) string token.
    if calls_all == [172]:
        bargs, target, btainted = _eval_bmp_args(body, tokens)
        if (not btainted and target == 172 and len(bargs) == 2
                and isinstance(bargs[0], str) and isinstance(bargs[1], int)
                and bargs[1] in (0, 1, 2)):
            raw_file = bargs[0].strip()
            stem = raw_file.rsplit(".", 1)[0].lower() if raw_file else ""
            if not raw_file or raw_file.lower().endswith(".amp"):
                out.append({"ev": ev, "effct": {"file": stem, "selector": bargs[1]}, "conf": "high"})
        return out

    if tainted:
        return []

    # Dynamic background camera S(210), Z(211), R(212), WSZ(213), StopSZR(214)
    # where Z/R may pass float scale/angle operands.
    if calls_all == [210] and len(stack) == 5 and all(isinstance(v, int) for v in stack):
        x, y, frames, easing, _pad = (int(v) for v in stack)
        if 0 <= easing <= CAM_EASE_MAX and -2 <= frames <= 60_000:
            out.append({"ev": ev,
                        "bgCam": {"kind": "pan", "x": x, "y": y,
                                  "frames": frames, "easing": easing},
                        "conf": "high"})
        return out
    if (calls_all == [211] and len(stack) == 7
            and isinstance(stack[0], (int, float))
            and isinstance(stack[1], (int, float))
            and all(isinstance(v, int) for v in stack[2:7])):
        sx, sy = float(stack[0]), float(stack[1])
        frames, easing, px, py, _pad = (int(v) for v in stack[2:7])
        if (0 < sx <= 10000 and 0 < sy <= 10000
                and 0 <= easing <= CAM_EASE_MAX and -2 <= frames <= 60_000):
            out.append({"ev": ev,
                        "bgCam": {"kind": "zoom", "scaleX": sx, "scaleY": sy,
                                  "frames": frames, "easing": easing,
                                  "px": px, "py": py},
                        "conf": "high"})
        return out
    if (calls_all == [212] and len(stack) == 6
            and isinstance(stack[0], (int, float))
            and all(isinstance(v, int) for v in stack[1:6])):
        angle = float(stack[0])
        frames, easing, px, py, _pad = (int(v) for v in stack[1:6])
        if 0 <= easing <= CAM_EASE_MAX and -2 <= frames <= 60_000:
            out.append({"ev": ev,
                        "bgCam": {"kind": "rot", "angle": angle,
                                  "frames": frames, "easing": easing,
                                  "px": px, "py": py},
                        "conf": "high"})
        return out
    if calls_all == [213] and not stack:
        return [{"ev": ev, "bgCamWait": True, "conf": "high"}]
    if calls_all == [214] and len(stack) == 2 and all(isinstance(v, int) for v in stack):
        return [{"ev": ev,
                 "bgCamStop": {"paused": stack[0] != 0, "frames": max(0, int(stack[1]))},
                 "conf": "high"}]

    if any(not isinstance(v, int) for v in stack):
        return []
    vals = [int(v) for v in stack]

    # Only standalone, fully evaluated calls are safe: other calls can
    # consume stack values and cannot be associated with these arguments.
    calls = calls_all
    if len(calls) == 1 and calls[0] in (152, 153):
        op = calls[0]
        if len(vals) == (5 if op == 152 else 4):
            duration = vals[0]
            returning = op == 152
            rgb = vals[2:] if returning else vals[1:]
            out.append({"ev": ev, "colour": {
                "frames": duration,
                "returnFrames": vals[1] if returning else None,
                "rgb": [max(0, min(255, v)) for v in rgb],
            }, "conf": "high"})

    if calls == [170] and len(vals) == 1 and 0 <= vals[0] <= 3:
        out.append({"ev": ev, "tod": vals[0], "conf": "high"})

    if calls == [171] and len(vals) == 2:
        value, selector = vals
        if 0 <= value <= 256 and selector in (0, 1, 2):
            out.append({"ev": ev, "chroma": {"value": value,
                                                "selector": selector},
                        "conf": "high"})

    # Extended voice channels: VX (139), VW (140), VS (141), VXV (235)
    if calls == [139] and len(vals) == 6:
        sp, line, chp, vol, loop, ch = vals
        if (0 <= ch <= 3 and 0 <= sp <= 99 and 0 <= line <= 9999
                and (chp == -1 or 0 <= chp <= 9999)):
            pfx = f"{chp:04d}" if chp != -1 else (base_script or "")
            if pfx:
                vx: dict = {
                    "ch": ch, "sp": sp, "key": f"{pfx}_{line:04d}",
                    "vol": max(0, min(255, vol)), "loop": loop != 0,
                }
                out.append({"ev": ev, "vx": vx, "conf": "high"})
    if calls in ([140], [165, 140], [166, 140]) and len(vals) >= 2:
        vw_ch, vw_int = vals[-2:]
        if 0 <= vw_ch <= 3:
            out.append({"ev": ev, "vw": {"ch": vw_ch, "interruptible": vw_int != 0}, "conf": "high"})
    if calls == [141] and len(vals) == 2 and 0 <= vals[1] <= 3:
        vs: dict = {"ch": vals[1]}
        if (fade_ms := _fade_frames_to_ms(vals[0])) is not None:
            vs["fadeMs"] = fade_ms
        out.append({"ev": ev, "vs": vs, "conf": "high"})
    if calls == [235] and len(vals) == 3 and 0 <= vals[2] <= 3:
        vol, fade, ch = vals
        vxv: dict = {"ch": ch, "vol": max(0, min(255, vol))}
        if (fade_ms := _fade_frames_to_ms(fade)) is not None:
            vxv["fadeMs"] = fade_ms
        out.append({"ev": ev, "vxv": vxv, "conf": "high"})

    if any(o == 4 and a == 173 for o, a in ops):
        # SetWeather [mode, speedX, speedY, count, flag2, index]; the engine
        # wrapper passes turbulence=0 (peer-verified Wa2Func.SetWeather).
        # Turbulence is arg 3 only in the separate SetWeather2 (0xe5); a
        # 7-value stack does not occur for (4,173) in any corpus pak, so the
        # last six values are the proven shape.
        if len(vals) >= 6:
            mode, sx, sy, count, flag2, index = vals[-6:]
            out.append({"ev": ev,
                        "weather": {"mode": mode, "sx": sx, "sy": sy,
                                    "count": count, "flag2": flag2,
                                    "index": index, "turb": 0},
                        "conf": "high"})

    if any(o == 4 and a == 174 for o, a in ops):
        # ChangeWeather [speedX, speedY, count, priority(flag2), scope(index)]; -1000
        # means unchanged. Emit only changed fields, so the renderer merges
        # them into the active weather state. All -1000 is a no-op.
        if len(vals) >= 5:
            sx, sy, count, flag2, index = vals[-5:]
            changed: dict[str, int] = {}
            if sx != WEATHER_UNCHANGED:
                changed["sx"] = sx
            if sy != WEATHER_UNCHANGED:
                changed["sy"] = sy
            if count != WEATHER_UNCHANGED:
                changed["count"] = count
            if flag2 != WEATHER_UNCHANGED:
                changed["flag2"] = flag2
            if index != WEATHER_UNCHANGED:
                changed["index"] = index
            if changed:
                out.append({"ev": ev, "weather": changed, "conf": "high"})

    if any(o == 4 and a == 175 for o, a in ops):
        out.append({"ev": ev, "weatherStop": True, "conf": "high"})

    if any(o == 4 and a == 229 for o, a in ops):
        # SetWeather2 (WA2.exe 0x4564b0 -> 0x40fe50): 7-arg extended SetWeather
        # [mode, speedX, speedY, count, flag2, index, turb].
        if len(vals) >= 7:
            mode, sx, sy, count, flag2, index, turb = vals[-7:]
            out.append({"ev": ev,
                        "weather": {"mode": mode, "sx": sx, "sy": sy,
                                    "count": count, "flag2": flag2,
                                    "index": index, "turb": turb},
                        "conf": "high"})

    if any(o == 4 and a == 230 for o, a in ops):
        # ChangeWeather2 (WA2.exe 0x4564e0): 6-arg extended ChangeWeather
        # [speedX, speedY, count, priority(flag2), scope(index), turb]; -1000 = unchanged.
        if len(vals) >= 6:
            sx, sy, count, flag2, index, turb = vals[-6:]
            changed2: dict[str, int] = {}
            if sx != WEATHER_UNCHANGED:
                changed2["sx"] = sx
            if sy != WEATHER_UNCHANGED:
                changed2["sy"] = sy
            if count != WEATHER_UNCHANGED:
                changed2["count"] = count
            if flag2 != WEATHER_UNCHANGED:
                changed2["flag2"] = flag2
            if index != WEATHER_UNCHANGED:
                changed2["index"] = index
            if turb != WEATHER_UNCHANGED:
                changed2["turb"] = turb
            if changed2:
                out.append({"ev": ev, "weather": changed2, "conf": "high"})

    if calls == [151] and not vals:
        out.append({"ev": ev, "shakeStop": True, "conf": "high"})

    if calls == [150] and len(vals) >= 3:
        raw_mode, strength, frames = vals[:3]
        typ, scope = raw_mode & 0xFF, raw_mode & ~0xFF
        if typ in SHAKE_TYPES and scope in SHAKE_SCOPES and frames >= -2:
            direction = vals[3] if len(vals) >= 4 else 0
            speed = vals[4] if len(vals) >= 5 else 0
            if 0 <= direction <= 7 and 0 <= speed <= 65535 and 0 <= strength <= 46340:
                shk: dict = {"type": typ, "strength": strength, "frames": frames}
                if len(vals) >= 4:
                    shk["direction"] = direction
                if len(vals) >= 5 and typ in (0, 12, 13, 15):
                    shk["speed"] = speed
                if scope:
                    shk["scope"] = scope
                out.append({"ev": ev, "shake": shk, "conf": "high"})

    if calls == [231] and len(vals) == 6:
        raw_mode, strength, frames, direction, speed, wait = vals
        typ, scope = raw_mode & 0xFF, raw_mode & ~0xFF
        if (typ in SHAKE_TYPES and scope in SHAKE_SCOPES and frames >= -2
                and 0 <= direction <= 7 and 0 <= speed <= 65535
                and 0 <= strength <= 46340):
            shk2: dict = {
                "type": typ, "strength": strength, "frames": frames,
                "direction": direction, "speed": speed,
            }
            if scope:
                shk2["scope"] = scope
            shk2["wait"] = wait != 0
            out.append({"ev": ev, "shake": shk2, "conf": "high"})

    if any(o == 4 and a == 203 for o, a in ops):
        # Calender [year, month, day, dow, display]. A false display cancels
        # the current stamp; -1 weekday means compute.
        if len(vals) >= 5:
            year, month, day, dow, display = vals[:5]
            if (1 <= year <= 9999 and 1 <= month <= 12
                    and 1 <= day <= 31 and -1 <= dow <= 7):
                if dow == -1:
                    dow = _weekday(year, month, day)
                # Unsupported display dates remain gated; cancellations do
                # not require a renderable date or weekday.
                if not display or (year in (201, 2010, 2011, 2012, 2013) and dow <= 6):
                    out.append({"ev": ev,
                                "cal": {"year": year, "month": month,
                                        "day": day, "dow": dow, "display": bool(display)},
                                "conf": "high"})

    return out


def bak_stem(x: int, y: int, tod: int) -> str:
    """Backdrop stem for primitive 0x4167e0 mode 0: B%04d%1d%1d.tga."""
    return f"{x:04d}{y}{tod}"


def _extract_ext_img_args(
    s: list[int], body: list[int] | None,
) -> tuple[int | None, int | None, int | None]:
    """X/Y/fade for extended (4,225)/(4,226)/(4,227) (WA2.exe 0x456130..0x456250).

    Args 0..3 are always integer [effect, X, Y, fade]; trailing pan/zoom/angle/wait
    expressions may carry floats or arithmetic folded by `_eval_stmt_body`.
    Bails when `body` is tainted (unmodelled variable reads / value-returning
    calls) rather than falling back to unfolded pushes.
    """
    if body is not None:
        stack, _bops, tainted = _eval_stmt_body(body)
        if (not tainted and len(stack) >= 4
                and all(isinstance(v, int) for v in stack[1:4])):
            return int(stack[1]), int(stack[2]), int(stack[3])
        return None, None, None
    if len(s) >= 4:
        return s[1], s[2], s[3]
    return None, None, None


def _extract_ext_bg_transform(body: list[int] | None) -> dict | None:
    """Return the proven static transform from an extended image command.

    Extended image calls use 11 arguments. Positions 5..9 are integer source
    pan X/Y, real scale X/Y, and a real angle in degrees. The native camera
    treats 10000 in any of those positions as "retain the other camera bank's
    value"; that state is not represented in this stateless cue, so retain
    sentinels and any non-canonical/tainted argument shapes stay gated.
    """
    if body is None:
        return None
    values, _ops, tainted = _eval_stmt_body(body)
    if tainted or len(values) != 11:
        return None
    if (not all(isinstance(v, int) for v in values[:7])
            or not all(isinstance(v, (int, float)) for v in values[7:10])
            or not isinstance(values[10], int)):
        return None
    x, y, scale_x, scale_y, angle = values[5:10]
    if any(v == 10000 for v in (x, y, scale_x, scale_y, angle)):
        return None
    if (abs(x) > 1_000_000_000 or abs(y) > 1_000_000_000
            or not all(math.isfinite(float(v)) for v in (scale_x, scale_y, angle))
            or not (0 < scale_x <= 10000)
            or not (0 < scale_y <= 10000)
            or abs(angle) > 1_000_000_000):
        return None
    return {"x": x, "y": y, "scaleX": scale_x,
            "scaleY": scale_y, "angle": angle}


def image_records(s: list[int], ops: list[tuple[int, int]], ev: int,
                  tod: int, body: list[int] | None = None) -> list[dict]:
    """Decode (4,146..148) and extended (4,225..227) image records for one statement.

    Shared by the base script decoder and the MAO `_N` split merger so the
    two paths cannot diverge.

    WA2.exe filename behavior verified against 0x454f30/0x454fc0/0x455050
    and 0x456130/0x4561c0/0x456250. Sprite-clear semantics stay at the
    existing player mapping; 0x4167e0's 0x402680 call is gated by
    0x437db0(), and the 146/147 distinction remains under review:
    - X == 0, Y == 0 on bak loads B00000{tod}.tga (1280x720 solid black) ->
      emitted as clear:True on layer:"bak" (plus fadeMs and the current
      sprClear mapping).
    - X == -2, Y == 0 (param0 == -20 = 0xffffffec at 0x4168f1) copies the
      previous BG texture slot (0x4495a0 -> 0x440010) and NEVER clears to
      black -> emitted as bgReuse:True (keeps backdrop; the current mapping
      still applies sprClear and ordinary bak weather-clearing).
    - X > 0 loads B%04d%1d%1d.tga (bak) or v%06d.tga (grp).
    - Extended statements carry `bgTransform` only for the exact 11-value
      shape and non-sentinel positions; 10000 retains prior native camera
      state and remains un-emitted.
    """
    out: list[dict] = []
    has146 = any(o == 4 and a == 146 for o, a in ops)
    has147 = any(o == 4 and a == 147 for o, a in ops)
    has148 = any(o == 4 and a == 148 for o, a in ops)
    has225 = any(o == 4 and a == 225 for o, a in ops)
    has226 = any(o == 4 and a == 226 for o, a in ops)
    has227 = any(o == 4 and a == 227 for o, a in ops)
    is_ext = has225 or has226 or has227
    if not (has146 or has147 or has148 or is_ext):
        return out
    x, y, fade = (_extract_ext_img_args(s, body) if is_ext
                  else _extract_img_args(s, ops))
    if x is None:
        return out
    bg_transform = (_extract_ext_bg_transform(body) if is_ext else None)
    transform_fields = ({"bgTransform": bg_transform}
                        if bg_transform is not None else {})
    # The script uses 60 Hz ticks; generated timing fields are milliseconds.
    # Only use the effect where the argument position is unambiguous.
    effect = None
    mask_mode = None
    async_fields: dict = {}
    if body is not None:
        stack, bops, tainted = _eval_stmt_body(body)
        bcalls = [a for o, a in bops if o == 4 and a != 5]
        clean_single = not tainted and len(bcalls) == 1 and stack
        if is_ext:
            if not tainted and stack and isinstance(stack[0], int):
                effect = stack[0]
            if clean_single and len(stack) >= 5 and isinstance(stack[4], int):
                mask_mode = stack[4]
            # Extended (4,225..227) arg 10 == 0 runs asynchronously (only yields
            # until the image finishes loading; SceneBackground::dispatch).
            if not tainted and len(stack) == 11 and isinstance(stack[10], int) and stack[10] == 0:
                async_fields["bgAsync"] = True
        elif clean_single and isinstance(stack[0], int):
            effect = stack[0]
            if len(stack) >= 5 and isinstance(stack[4], int):
                mask_mode = stack[4]
    if effect is None and len(ops) == 1 and len(s) in (7, 9, 11):
        effect = s[0]
        if len(s) >= 5:
            mask_mode = s[4]
    effect_fields: dict = {}
    if isinstance(effect, int) and (
        11 <= effect <= 14
        or 16 <= effect <= 19
        or (effect >= 128 and (effect & ~0x19FF) == 0)
    ):
        effect_fields["effect"] = effect
        if effect >= 128 and isinstance(mask_mode, int) and 0 <= mask_mode <= 3 and mask_mode != 0:
            effect_fields["maskMode"] = mask_mode
    fade = 0 if effect == -1 else round(max(0, fade or 0) * 1000 / 60)
    is_grp = has148 or has227
    layer = "grp" if is_grp else "bak"
    spr_clear = has146 or has148 or has225 or has227
    if x == 0:
        # On bak with Y==0, 0x41696c formats B00000{tod}.tga (solid black).
        # Existing player mapping marks 146/148/225/227 as sprite clears;
        # the WA2 global gate and 146/147 distinction remain unresolved.
        if not is_grp and (y == 0 or y is None):
            out.append({"ev": ev, "layer": "bak", "clear": True,
                        "fadeMs": fade or 0, "sprClear": spr_clear,
                        **effect_fields, **transform_fields, **async_fields,
                        "conf": "high"})
        elif fade or spr_clear:
            out.append({"ev": ev, "fadeMs": fade or 0,
                        "sprClear": spr_clear, **effect_fields,
                        **transform_fields, **async_fields, "conf": "high"})
    elif x == -2 and (y == 0 or y is None):
        # 0x4168f1 (cmp ebx, 0xffffffec) copies the previous BG texture slot
        # into the active slot — backdrop is reused, never cleared to black.
        out.append({"ev": ev, "layer": layer, "bgReuse": True,
                    "fadeMs": fade or 0, "sprClear": spr_clear,
                    **effect_fields, **transform_fields, **async_fields,
                    "conf": "high"})
    elif x > 0:
        stems = (stem_candidates(x, y) if is_grp
                 else [bak_stem(x, y, tod)])
        out.append({"ev": ev,
                    "layer": layer,
                    "stems": stems,
                    "fadeMs": fade or 0,
                    "sprClear": spr_clear,
                    **effect_fields, **transform_fields, **async_fields,
                    "conf": "high"})
    return out


def dedupe_recs(recs: list[dict]) -> list[dict]:
    """Collapse consecutive identical rows while preserving A -> B -> A transitions."""
    prev_key: str | None = None
    out: list[dict] = []
    for r in recs:
        # Waits and synchronous barrier ops are a clock / ordering boundary, not
        # idempotent state: consecutive identical barriers must not be collapsed.
        if any(k in r for k in ("wait", "ambWait", "vw", "bgCamWait", "waitKey")):
            out.append(r)
            prev_key = None
            continue
        k = json.dumps(r, sort_keys=True)
        if k != prev_key:
            prev_key = k
            out.append(r)
    return out


def split_records(
    payload: bytes,
    base_events: list[dict],
    base_script: str | None = None,
    *,
    base_payload: bytes | None = None,
    native_payload: bytes | None = None,
) -> list[dict]:
    """Decode fragment presentation on the base script's event timeline."""
    return _decode_split(payload, base_events, base_script, base_payload, native_payload)[0]


def _initial_tod_before(
    state_payload: bytes | None, next_ev: list[int], target_ev: int,
) -> int:
    """Return the last proven `(4,170)` time mode strictly before `target_ev`."""
    initial_tod = 0
    if state_payload is not None and bnr_anchor.has_sync(state_payload):
        # Take only statements strictly before the first anchored event, since
        # their relative order within a shared event cannot be inferred.
        base_anchors = bnr_anchor.anchor_stmts(state_payload, next_ev)
        for ev, (_idx, _off, pushes, ops, _raw, _fl) in zip(
            base_anchors, iter_statements(state_payload),
        ):
            if ev >= target_ev:
                break
            if (4, 170) in ops:
                tod = _update_tod([s32(x) for x in pushes], ops, initial_tod)
                if 0 <= tod <= 3:
                    initial_tod = tod
    return initial_tod


def _base_entry_prelude_stmts(
    base_payload: bytes,
    base_txt: bytes,
    split: str,
    split_payload: bytes,
    native_payload: bytes,
    next_ev: list[int],
    entry_ev: int,
) -> range:
    """Find an EN split-call prelude at `entry_ev` when `_base_split_call_stmts` misses.

    Covers splits without a `(4,132)/(4,143)` dialogue-cleanup prelude match
    (such as terminal `3904_2` without a `proven_resume`, and opening `3015_2`
    at the start of its script) by anchoring the unique `SCall(split, 0)`
    against the unique start of the split inside native `script.pak` at
    `entry_ev`, then walking backward while statement bodies match verbatim
    within `entry_ev`.
    """
    tokens = base_txt.split(b",")
    targets = {i for i, tok in enumerate(tokens) if tok.strip() == split.encode("ascii")}
    base_bodies = _stmt_bodies(base_payload)
    calls = [
        i for i, body in enumerate(base_bodies)
        if len(body) == 7 and body[0] == 3 and body[1] in targets
        and body[2:] == [5, 3, 0, 4, 1]
    ]
    if len(calls) != 1:
        return range(0)
    call_idx = calls[0]

    split_bodies = _stmt_bodies(split_payload)
    split_start = 1 if split_bodies and not split_bodies[0] else 0
    if split_start >= len(split_bodies):
        return range(0)
    head = split_bodies[split_start:split_start + 2]
    native_bodies = _stmt_bodies(native_payload)
    native_anchors = bnr_anchor.anchor_stmts(native_payload, next_ev)
    nat_starts = [
        i for i in range(len(native_bodies) - len(head) + 1)
        if native_bodies[i:i + len(head)] == head and native_anchors[i] == entry_ev
    ]
    if len(nat_starts) != 1:
        return range(0)

    b = call_idx - 1
    n = nat_starts[0] - 1
    while b >= 0 and n >= 0 and native_anchors[n] == entry_ev and base_bodies[b] == native_bodies[n]:
        b -= 1
        n -= 1
    start = b + 1
    return range(start, call_idx) if start < call_idx else range(0)


def _decode_split_prelude(
    base_payload: bytes,
    base_txt: bytes,
    split_payload: bytes,
    replaced: range,
    entry_ev: int,
    native_payload: bytes,
    next_ev: list[int],
    n_events: int,
    base_script: str | None,
    initial_tod: int,
) -> list[dict]:
    """Re-anchor a verified EN split-call prelude onto the split's entry event.

    In the EN patch, statements moved immediately before `SCall(split, 0)`
    (for example `2031_2`'s `effct ""` / `chroma 255` sepia exit, or
    `3906_2`'s `bgm 8`) have no sync token before the call, so forward
    anchoring pins them to the post-split resume event instead of the split's
    opening event. When the replaced range uniquely matches the exact native
    statement sequence at `entry_ev` and is followed directly by the split's
    first statement, decode it at `entry_ev` via the shared `decode_statements`
    path so it runs immediately before the split's opening records.
    """
    if not replaced:
        return []
    base_bodies = _stmt_bodies(base_payload)
    prelude_bodies = base_bodies[replaced.start:replaced.stop]
    native_bodies = _stmt_bodies(native_payload)
    native_anchors = bnr_anchor.anchor_stmts(native_payload, next_ev)
    split_bodies = _stmt_bodies(split_payload)
    split_start = 1 if split_bodies and not split_bodies[0] else 0
    split_first = split_bodies[split_start] if split_start < len(split_bodies) else None
    span = len(prelude_bodies)
    matches = [
        i for i in range(len(native_bodies) - span + 1)
        if native_bodies[i:i + span] == prelude_bodies
        and all(native_anchors[j] == entry_ev for j in range(i, i + span))
        and (
            split_first is None
            or (i + span < len(native_bodies) and native_bodies[i + span] == split_first)
        )
    ]
    if len(matches) != 1:
        return []
    base_tokens = [t.decode("cp932", "replace") for t in base_txt.split(b",")]
    skip = set(range(len(base_bodies))) - set(replaced)
    return decode_statements(
        base_payload,
        [entry_ev] * len(base_bodies),
        n_events,
        base_tokens,
        base_script=base_script,
        initial_tod=initial_tod,
        skip_stmts=skip,
    )


def _decode_split(
    payload: bytes,
    base_events: list[dict],
    base_script: str | None,
    base_payload: bytes | None,
    native_payload: bytes | None,
) -> tuple[list[dict], int | None, list[list[int]]]:
    """Records from a MAO `_N` split, anchored onto the base IR.

    The English patch toolchain splits long scripts into
    `base.bnr` + `base_2.bnr`, `base_3.bnr`, ... and the split is NOT a
    continuation file the player ever opens: the split's `.txt` is absent
    from `script.pak`, so `build_ir` folds its tokens into the base and
    `scripts/index.json` never lists it. Its statement stream therefore
    has to be decoded INTO the base script, or everything it carries is
    lost for the whole segment it covers.

    A split .bnr still labels statements with `(3,X)` JP-token
    coordinates, and X maps through the base JP spine's
    `next_event_map`, so 2504_2's grp CGs land on 2504's ev 730/886/973.
    Voice clips are resolved separately (`build_voice.py`, which reads
    every `_N` split), but BGM/SE/ambience, BMP overlays, sprites, waits,
    mode toggles and VFX only exist here — merging images alone left every
    split-owned segment silent (no BGM cue, no ambient bed) and
    unstaged.

    The native stream can place statements after the final split sync at the
    following event. Tails without that evidence stay reference-only because
    the generic clamp would execute them before the split's last line.
    """
    next_ev = bnr_anchor.next_event_map(base_events)
    anchors = bnr_anchor.anchor_stmts(payload, next_ev)
    statements = list(iter_statements(payload))
    labels = [(idx, bnr_anchor.sync_token(ops))
              for idx, _off, _pushes, ops, _raw, _fl in statements]
    last_label, token = next(((i, tok) for i, tok in reversed(labels) if tok is not None),
                             (-1, None))
    tail_start = last_label + 1
    proven_end = tail_start
    proven_resume = None
    before_call = None
    if native_payload is not None and token is not None and tail_start < len(statements):
        resume, matched, native_gap = _match_split_tail(payload, tail_start, token, native_payload, next_ev)
        if matched and resume is not None and resume > anchors[last_label]:
            proven_end += matched
            last_ev = anchors[last_label]
            anchors[tail_start:proven_end] = [resume] * matched
            proven_resume = resume
            call_ev = last_ev + 1
            call = base_events[call_ev]
            if call_ev < resume and call["t"] == "jump" and call.get("kind") == "bare":
                # This JP SCall precedes the next display sync. A timed
                # barrier must finish before the reader enters the callee.
                call_body = [3, call["tok"], 5, 3, 0, 4, 1]
                if call_body in native_gap[matched:]:
                    before_call = call_ev
    state_payload = native_payload if native_payload is not None else base_payload
    initial_tod = _initial_tod_before(state_payload, next_ev, anchors[0]) if anchors else 0
    rows = decode_statements(
        payload, anchors, len(base_events),
        conf_for=lambda idx: "high" if idx < proven_end else "hypothesis",
        base_script=base_script,
        initial_tod=initial_tod,
    )
    if before_call is not None:
        tail_rows = [r for r in rows if r["ev"] == proven_resume and r["conf"] == "high"]
        waits = [r for r in tail_rows if r.keys() == {"ev", "conf", "wait"} and r["wait"] > 0]
        # A plain wait can cross the call boundary without pulling along
        # state changes or other presentation commands.
        if tail_rows[:len(waits)] == waits and all(r.get("ero") is False for r in tail_rows[len(waits):]):
            for row in waits:
                row["ev"] = before_call
                row["beforeCall"] = True
            rows.sort(key=lambda r: r["ev"])
    prefix = _stmt_bodies(payload)[tail_start:proven_end] if proven_resume is not None else []
    return rows, proven_resume, prefix


def _match_split_tail(
    payload: bytes, tail_start: int, token: int, native_payload: bytes, next_ev: list[int],
) -> tuple[int | None, int, list[list[int]]]:
    """Match consecutive tail statement bodies to the same native sync gap."""
    native_labels = [(i, tok) for i, _off, _pushes, ops, _raw, _fl in iter_statements(native_payload)
                     if (tok := bnr_anchor.sync_token(ops)) is not None]
    matches = [i for i, (_stmt, tok) in enumerate(native_labels) if tok == token]
    if len(matches) != 1 or matches[0] + 1 >= len(native_labels):
        return None, 0, []
    match = matches[0]
    native_start = native_labels[match][0] + 1
    native_end, resume_token = native_labels[match + 1]
    if not 0 <= resume_token < len(next_ev):
        return None, 0, []

    native_gap = _stmt_bodies(native_payload)[native_start:native_end]
    matched = 0
    for split_body, native_body in zip(_stmt_bodies(payload)[tail_start:], native_gap):
        if split_body != native_body:
            break
        matched += 1
    return next_ev[resume_token], matched, native_gap


def _base_split_call_stmts(
    payload: bytes, txt: bytes, split: str, next_ev: list[int], resume: int,
    native_prefix: list[list[int]],
) -> range:
    """Find the EN prelude to SCall(split, 0) at a proven resume event.

    The web IR visits the fragment directly on the native timeline. An EN
    call prelude can repeat its ending or add waits before invoking it.
    Match the native gap's opening statements and the exact call target
    before omitting the prelude. Post-call commands may repeat waits too.
    """
    tokens = txt.split(b",")
    bodies = _stmt_bodies(payload)
    anchors = bnr_anchor.anchor_stmts(payload, next_ev)
    # The patch preserves the native (4,132)/(4,143) dialogue cleanup at
    # the start of the replaced gap, even when it changes the timing.
    opening = [[5, 3, 1, 4, 132], [5, 3, 0xffffffff, 5, 3, 0, 4, 143]]
    if native_prefix[:2] != opening:
        return range(0)
    starts = [i for i in range(len(bodies) - 1)
              if anchors[i] == resume and bodies[i:i + 2] == opening]
    targets = {i for i, tok in enumerate(tokens) if tok.strip() == split.encode("ascii")}
    calls = [i for i, body in enumerate(bodies)
             if anchors[i] == resume and len(body) == 7
             and body[0] == 3 and body[1] in targets and body[2:] == [5, 3, 0, 4, 1]]
    if len(starts) == len(calls) == 1 and starts[0] + 2 <= calls[0]:
        return range(starts[0], calls[0])
    return range(0)


def inline_bgm_records(body: list[int], ev: int) -> list[dict]:
    """Decode untainted (4,158)/(4,159)/(4,161) statements for inline sequencing.

    Evaluates the statement stack through `_eval_stmt_body` so unary minus
    (e.g. `1003` `-2`) folds cleanly and variable/compound operands
    (e.g. `3008:66` track from a local variable) stay gated instead of
    promoting unresolved literals to high-confidence stops or plays.
    """
    args, fn_ops, tainted = _eval_stmt_body(body)
    if tainted or not all(isinstance(a, int) for a in args):
        return []
    calls = [arg for op, arg in fn_ops if op == 4]
    if calls == [159] and len(args) == 1:
        cue: dict = {"stop": True, "fade": args[0]}
        if (fade_ms := frames_to_ms(args[0])) is not None:
            cue["fadeMs"] = fade_ms
        return [{"ev": ev, "bgm": cue, "conf": "high"}]
    if calls == [161] and len(args) == 2:
        vol = max(0, min(255, args[0]))
        cue = {"vol": vol, "fade": args[1]}
        if (fade_ms := frames_to_ms(args[1])) is not None:
            cue["fadeMs"] = fade_ms
        return [{"ev": ev, "bgm": cue, "conf": "high"}]
    if calls == [5, 158] and len(fn_ops) == 3 and fn_ops[1][0] == 3 and len(args) == 3:
        cue = {"stop": True, "fade": args[0]}
        if (fade_ms := frames_to_ms(args[0])) is not None:
            cue["fadeMs"] = fade_ms
        return [{"ev": ev, "bgm": cue, "conf": "high"}]
    if calls == [158] and len(args) == 4:
        track, fade, _mode, vol = args
        cue = {"fade": fade}
        if (fade_ms := frames_to_ms(fade)) is not None:
            cue["fadeMs"] = fade_ms
        if track == 0 or track < 0 or track > 199:
            cue["stop"] = True
        else:
            cue["track"] = track
            clamped_vol = max(0, min(255, vol))
            if clamped_vol != 255:
                cue["vol"] = clamped_vol
        return [{"ev": ev, "bgm": cue, "conf": "high"}]
    return []


def _same_txt(
    src: dict[str, bytes], base: str, split: str,
) -> bool:
    """True when the split's own `.txt` is byte-identical to its base's.

    `3901_2` ships a verbatim copy of `3901.txt` (same 490 tokens). Real
    continuation splits are re-cuts of comparable size (92-100% of the
    base's token count: 1006_2 is 2788 vs 2776, 2401_2 908 vs 900), never
    byte-identical, so equality is the discriminator. A duplicate split's
    records are already in the base stream, so merging it would double
    every wait and re-emit the base's own rows.
    """
    split_txt = load_txt(src.get(split, b""), split)
    base_txt = load_txt(src.get(base, b""), base)
    if split_txt is None or base_txt is None:
        return False
    return split_txt == base_txt


def iter_decoded_splits(
    src: dict[str, bytes], jp_data: bytes,
) -> Iterator[tuple[str, str, list[dict], range]]:
    """Yield split records and any replaced EN base statement indices."""
    jp_names = {e.name for e in kcap.read_index(jp_data) if not e.is_folder}
    for split in sorted(src):
        base, sep, _suffix = split.rpartition("_")
        # A standalone JP script owns its own timeline. A byte-identical EN
        # text copy, such as 3901_2, contributes no new records to its base.
        if not sep or base not in src or split + ".txt" in jp_names:
            continue
        txt = load_txt(jp_data, base)
        if txt is None or _same_txt(src, base, split):
            continue
        payload, _ = load_bnr(src[split], split)
        events = bnr_anchor.jp_spine_events(txt)
        if events and bnr_anchor.has_sync(payload):
            # The unsplit JP stream includes time-mode changes from any
            # earlier fragments. Some inputs provide only the JP text spine.
            try:
                native_payload, _ = load_bnr(jp_data, base)
            except KeyError:
                native_payload = None
            base_payload, _ = load_bnr(src[base], base)
            rows, resume, prefix = _decode_split(payload, events, base, base_payload, native_payload)
            if rows:
                replaced = range(0)
                base_txt = load_txt(src[base], base)
                if base_txt is not None:
                    next_ev = bnr_anchor.next_event_map(events)
                    if resume is not None:
                        replaced = _base_split_call_stmts(
                            base_payload, base_txt, split, next_ev, resume, prefix)
                    split_anchors = bnr_anchor.anchor_stmts(payload, next_ev)
                    fallback = False
                    if not replaced and native_payload is not None and split_anchors:
                        replaced = _base_entry_prelude_stmts(
                            base_payload, base_txt, split, payload,
                            native_payload, next_ev, split_anchors[0])
                        fallback = bool(replaced)
                    if replaced and native_payload is not None and split_anchors:
                        entry_ev = split_anchors[0]
                        entry_tod = _initial_tod_before(native_payload, next_ev, entry_ev)
                        prelude = _decode_split_prelude(
                            base_payload, base_txt, payload, replaced, entry_ev,
                            native_payload, next_ev, len(events), base, entry_tod,
                        )
                        if prelude:
                            rows = prelude + rows
                        elif fallback:
                            replaced = range(0)
                yield split, base, rows, replaced


def decode_statements(
    payload: bytes,
    anchors: list[int] | None,
    n_events: int,
    txt_tokens: list[str] | None = None,
    conf_for: Callable[[int], str] | None = None,
    base_script: str | None = None,
    *,
    initial_tod: int = 0,
    skip_stmts: set[int] | None = None,
) -> list[dict]:
    """Decode one .bnr statement stream into per-event records.

    Shared by `decode_script` (a script's own `.bnr`) and the MAO `_N` split
    merger (`split_records`), so a split contributes exactly the same record
    families as a base file. `anchors[i]` is the event index statement `i`
    belongs to; without anchors the fractional `stmt/n * events` guess is
    used. `conf_for(i)` may return a confidence for statement `i`; the split
    merger downgrades tail statements without a proven native anchor.
    `base_script` feeds the (4,139) VX voice-key prefix when the record
    carries no chapter id (upstream `presentation_records` contract).
    """
    bodies = _stmt_bodies(payload)
    m = n_events
    recs: list[dict] = []
    tod = initial_tod
    last_ev = 0
    # SE plays (opcode (4,164), conf high) mapped by statement index.
    se_by_stmt = {r["stmt"]: r["se"] for r in find_se(payload)}
    stmts = list(iter_statements(payload))
    n = len(stmts)
    for idx, off, pushes, ops, _raw, fl in stmts:
        if skip_stmts and idx in skip_stmts:
            continue
        op_set = set(ops)
        if anchors is not None:
            ev = anchors[idx]
        else:
            frac = idx / max(1, n)
            ev = min(m - 1, int(frac * m)) if m else 0
        # Stream order => event order (engine invariant: statements execute
        # sequentially and event numbers are assigned in order). Clamp so a
        # mis-anchored statement can never retroactively wipe sprites or
        # swap the backdrop at an earlier event.
        if ev < last_ev:
            ev = last_ev
        last_ev = ev
        s = [s32(x) for x in pushes]
        tod = _update_tod(s, ops, tod)
        body = bodies[idx] if idx < len(bodies) else []
        n_before = len(recs)
        recs.extend(presentation_records(body, ev, txt_tokens, base_script))
        recs.extend(bmp_records(body, txt_tokens, ev))
        recs.extend(mode_records(body, ev, True))
        if any(o == 4 and a in (158, 159, 161) for o, a in ops):
            recs.extend(inline_bgm_records(body, ev))
        if idx in se_by_stmt:
            recs.append({"ev": ev, "se": [se_by_stmt[idx]],
                         "conf": "high"})
        # Ambient/channel SE (opcode (4,165)): [ch, se_id, fade_frames, loop,
        # volume, mode] -> thunk chain 0x40f400 (6 args); 645/646 distinct
        # ids exist as SE_%04d in SE.PAK (99%, conf high). Volume is the
        # raw 0-255 push. The engine keeps 16 channel records at 0x5e7360;
        # the channel update/free loop is 0x40f8f0 -> 0x40fa54 (ends at
        # 0x5e76ac). Valid 6-push shapes use channels 0-6. Require the
        # op-first shape: statements like [(4,5),(3,1),(4,165)] carry only
        # 5 pushes, so their values belong to another op, not this handler.
        #
        # (4,166) [ch, V] is a channel END, not a volume set: 0x40f590 ->
        # 0x4067a0(ch, target_volume=0, duration=V), i.e. V>0 fades the
        # channel to silence over V frames and V<=0 stops it immediately.
        # The player treats both as a stop (fade is presentation-only).
        has165 = any(o == 4 and a == 165 for o, a in ops)
        has166 = any(o == 4 and a == 166 for o, a in ops)
        has167 = any(o == 4 and a == 167 for o, a in ops)
        has168 = any(o == 4 and a == 168 for o, a in ops)
        # Mode 1 prepares silently; mode 2 starts the prepared handle.
        # Out-of-range channels are rejected.
        #
        # (4,167) [ch, vol, fade] is SEV (SetSEVolume): handler 0x455790 ->
        # ramps channel ch volume to clamp(vol, 0, 255) over fade frames
        # (162 uses across 50 scripts; e.g. 1002 ev 181 fades in Kazusa's
        # piano on ch 2 from vol 0 to 150).
        #
        # (4,168) [ch, uninterruptible] is SEW (WaitSE): blocks until SE
        # channel ch finishes (or stops it on skip when uninterruptible==0;
        # verified via whitealbum2-Android SceneEffects::dispatch).
        if has165 or has166 or has167 or has168:
            args, fn_ops, tainted = _eval_stmt_body(body)
            calls = [arg for op, arg in fn_ops if op == 4]
            if not tainted and args and all(isinstance(arg, int) for arg in args) and 0 <= args[0] <= 15:
                ch = args[0]
                if calls == [165] and len(args) == 6:
                    _, se, frames, loop, vol, mode = args
                    fade_ms = frames_to_ms({-1: 15, -2: 30}.get(frames, frames))
                    cue = {"ch": ch, "vol": max(0, min(255, vol)), "loop": bool(loop)}
                    if mode == 1:
                        recs.append({"ev": ev, "ambPrepare": {"se": se, **cue}, "conf": "high"})
                    elif mode in (0, 2):
                        if fade_ms is not None:
                            cue["fadeMs"] = fade_ms
                        key = "ambStart" if mode == 2 else "amb"
                        if mode == 0:
                            cue["se"] = se
                        recs.append({"ev": ev, key: cue, "conf": "high"})
                elif calls == [166] and len(args) == 2:
                    row = {"ev": ev, "ambStop": ch, "conf": "high"}
                    if (fade_ms := frames_to_ms(args[1])) is not None:
                        row["ambStopFadeMs"] = fade_ms
                    recs.append(row)
                elif calls == [167] and len(args) == 3:
                    vol, frames = args[1:]
                    cue = {"ch": ch, "vol": max(0, min(255, vol))}
                    if (fade_ms := frames_to_ms({-1: 15, -2: 30}.get(frames, frames))) is not None:
                        cue["fadeMs"] = fade_ms
                    recs.append({"ev": ev, "ambVol": cue, "conf": "high"})
                elif calls == [168] and len(args) == 2:
                    row = {"ev": ev, "ambWait": ch, "conf": "high"}
                    if args[1] != 0:
                        row["ambWaitUninterruptible"] = True
                    recs.append(row)
        # Standing sprites (4,154)/(4,155): [pid, number, pos, ...].
        # WA2.exe: handlers 0x4553f0/0x455590 -> 0x4160e0 -> filename
        # sprintf("%s%06d.tga", table[prefix_id], file) under char\ ;
        # The script normally computes number as face+base. Fold the full
        # expression before reading the number and position. Slot records are keyed
        # by character id (0x402220 scans the 8 slot records comparing the
        # id), so a new show of the same char moves/changes it and the
        # previous pose is replaced. arg2 is the screen position index:
        # stored to record+8 (dedupe-compared at 0x416189) and resolved to
        # an x-offset via exe table 0x4be0bc: [-288, 0, 288, -384, 384,
        # -480, 480, -480, -160, 160, 480] px on the 1280-wide stage.
        # The 38-entry prefix table below is the exe's stack table
        # (0x4a2904..0x4a2980, built at 0x415bf8); ids 6-9 are dud entries
        # ('a'/uninit) and never occur in the corpus. Numbers < 100 only
        # occur in the LF3 digital novel (3 statements) and are ignored as
        # malformed.
        if (4, 154) in op_set or (4, 155) in op_set:
            sprite_args, _, sprite_tainted = _eval_stmt_body(body)
            argc = 8 if (4, 154) in op_set else 6
            if (not sprite_tainted and len(sprite_args) == argc
                    and all(isinstance(v, int) for v in sprite_args[:2])):
                pid, number, position = sprite_args[:3]
                prefix = SPRITE_PREFIXES.get(pid)
                if prefix and 100 <= number <= 999999:
                    pos = (position if isinstance(position, int)
                           and 0 <= position <= 10 else None)
                    rec = {"ev": ev,
                           "spr": {"id": pid, "stem": f"{prefix}{number:06d}",
                                   "pos": pos}, "conf": "high"}
                    layer = sprite_args[3]
                    alpha = sprite_args[6 if argc == 8 else 4]
                    effect = sprite_args[4] if argc == 8 else 3
                    duration_frames = sprite_args[5] if argc == 8 else 0
                    if (isinstance(layer, int) and 0 <= layer <= 255
                            and isinstance(alpha, int)):
                        alpha = ((alpha + 32768) & 0xFFFF) - 32768
                        rec["sprStyle"] = {"layer": layer,
                                           "alpha": max(0, min(alpha, 255))}
                    if isinstance(effect, int) and isinstance(duration_frames, int):
                        duration_frames = ((duration_frames + 32768) & 0xFFFF) - 32768
                        rec["sprTransition"] = {
                            "effect": effect,
                            "durationMs": (round(duration_frames * 1000 / 60)
                                           if effect >= 0 and duration_frames > 0 else 0),
                        }
                    recs.append(rec)
        # Sprite hides: (4,156) [pid, mode, duration] and (4,157) [pid] both
        # call 0x402610(pid, mode, duration) (handlers 0x4555e0/0x455640;
        # 0x402220 finds the char slot). Keep the old numeric sprHide field
        # stable; timing is an optional additive field for newer builds.
        has156 = any(o == 4 and a == 156 for o, a in ops)
        has157 = any(o == 4 and a == 157 for o, a in ops)
        if has156 or has157:
            hide_args, _, hide_tainted = _eval_stmt_body(body)
            hide_argc = 3 if has156 else 1
            if (not hide_tainted and len(hide_args) == hide_argc
                    and all(isinstance(v, int) for v in hide_args)):
                rec = {"ev": ev, "sprHide": hide_args[0], "conf": "high"}
                if has156:
                    frames = ((hide_args[2] + 32768) & 0xFFFF) - 32768
                    rec["sprHideTransition"] = {
                        "effect": hide_args[1],
                        "durationMs": round(frames * 1000 / 60) if frames > 0 else 0,
                    }
                recs.append(rec)
        # Backdrops / event art: (4,146..148) & extended (4,225..227) -> 0x4167e0.
        # Current player sprite-clear mapping: 146/148/225/227 clear, 147/226
        # retain. WA2.exe's global gate and the differing handler arguments
        # are documented as unresolved in PARSING.md (SPR-4).
        # arg3 (layer/mode): 0 on 146/147/225/226 -> "B%04d%1d%1d.tga" (bak, 0x4a2a00);
        # 1 on 148/227 -> "v%06d.tga" (grp, 0x4a2a1c). Time-of-day digit comes
        # from ds:0x5218ac via (4,170) (0x455800); bak stems use (x, y, tod).
        recs.extend(image_records(s, ops, ev, tod, body))
        # camera/zoom: CMD(6,27)..CMD(6,18) with float args
        if (6, 27) in op_set and (6, 18) in op_set and fl:
            zoom = next((f for f in fl if 0.5 <= f <= 4.0), None)
            dur = next((f for f in fl if 10.0 <= f <= 120.0), None)
            if zoom is not None:
                recs.append({"ev": ev,
                             "cam": {"zoom": round(zoom, 2),
                                     "dur": round(dur, 1) if dur else 1.0},
                             "conf": "hypothesis"})
        if conf_for is not None and conf_for(idx) != "high":
            for r in recs[n_before:]:
                r["conf"] = "hypothesis"
    return dedupe_recs(recs)


def decode_script(data: bytes, script: str, *, skip_stmts: set[int] | None = None) -> list[dict]:
    """Decode one script's own `.bnr` into per-event records."""
    payload, _ = load_bnr(data, script)
    # Exact anchors via the JP token spine (bnr_anchor): the stream's
    # (4,131)/(4,144) line labels carry JP token coordinates; a record
    # belongs to the next label at-or-after it. Falls back to fractional
    # placement when no --jp spine is available.
    events: list[dict] = []
    anchors: list[int] | None = None
    txt_tokens: list[str] | None = None
    if JPGAME is not None:
        try:
            e = {x.name: x for x in kcap.read_index(JPGAME)
                 if not x.is_folder}[script + ".txt"]
            txt = JPGAME[e.offset:e.offset + e.length]
            if e.is_compressed:
                orig, lz = lzss.split_datahdr(txt)
                txt = lzss.decompress(lz, orig)
            txt_tokens = [t.decode("cp932", "replace") for t in txt.split(b",")]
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
            txt_tokens = [t.decode("cp932", "replace") for t in txt.split(b",")]
            toks = parse_txt.split_tokens(txt)
            events, _ = parse_txt.parse_tokens(toks)
        except KeyError:
            events = []
    return decode_statements(payload, anchors, len(events), txt_tokens,
                             base_script=script.split("_")[0], skip_stmts=skip_stmts)


# Standing-sprite prefix table, proven from WA2.exe .rdata strings
# (0x4a2904..0x4a2980) + the stack array built at 0x415bf8 (slot i holds
# string ptr 0x4a2980-4*i; ids 6-9 are 'a'/uninitialized dud slots and
# never appear as (4,154)/(4,155) push values corpus-wide).
SPRITE_PREFIXES = {
    0: "har", 1: "kaz", 2: "set", 3: "koh", 4: "izu", 5: "mar",
    10: "tak", 11: "ioo", 12: "chi", 13: "pap", 14: "mam", 15: "oto",
    16: "you", 17: "tan", 18: "shi", 19: "tom", 20: "sat", 21: "hon",
    22: "nak", 23: "say", 24: "aco", 25: "mih", 26: "mhh", 27: "ueh",
    28: "yos", 29: "tan", 30: "ham", 31: "mat", 32: "kiz", 33: "suz",
    34: "saw", 35: "miy", 36: "yan",
}


def stem_candidates(x: int, y: int) -> list[str]:
    """Grp-layer stems for op (4,148) / v%06d.tga (primitive 0x4167e0 arg3=1).

    Verified against manifest hits: 6-digit zero-padded base from X+Y
    (1004,0 -> 100400; 1008,2 -> 100820; 10130,0 -> 101300; 20050,1 ->
    200501; 9900,0 -> 990000) plus the Y:02d form (1008,2 -> 100802).
    Bak-layer (4,146)/(4,147) use bak_stem(x,y,tod) instead — B%04d%1d%1d.
    """
    base = (str(x) + str(y)).ljust(6, "0")[:6]
    alt = str(x) + "%02d" % y
    stems = [base]
    if alt != base:
        stems.append(alt)
    return stems


def main() -> None:
    argv = sys.argv[1:]
    jp_path = None
    i = 0
    while i < len(argv):
        if argv[i] == "--jp":
            jp_path = argv[i + 1]
            del argv[i:i + 2]
        else:
            i += 1
    *paks, out_path = argv
    global JPGAME
    if jp_path:
        with open(jp_path, "rb") as f:
            JPGAME = f.read()
        print(f"bnr: exact anchors via {jp_path}")
    src: dict[str, bytes] = {}
    for pak_path in paks:
        with open(pak_path, "rb") as f:
            data = f.read()
        for e in kcap.read_index(data):
            if e.is_folder or not e.name.endswith(".bnr"):
                continue
            src[e.name[:-4]] = data
    splits = list(iter_decoded_splits(src, JPGAME)) if JPGAME is not None else []
    replaced_stmts: dict[str, set[int]] = {}
    for _, base, _, replaced in splits:
        replaced_stmts.setdefault(base, set()).update(replaced)
    recs = {}
    for script in sorted(src):
        rows = decode_script(src[script], script, skip_stmts=replaced_stmts.get(script))
        if rows:
            recs[script] = rows
    for split, base, extra, _ in splits:
        # At the resume event, finish the verified tail before running
        # the base's continuation at the same event.
        merged = sorted(extra + recs.get(base, []), key=lambda r: r["ev"])
        recs[base] = dedupe_recs(merged)
        print(f"bnr: merged {len(extra)} recs from {split} into {base}")
    n_high = sum(1 for v in recs.values() for r in v if r["conf"] == "high")
    n_hyp = sum(1 for v in recs.values() for r in v if r["conf"] != "high")
    flat = [r for v in recs.values() for r in v]
    n_wset = sum(1 for r in flat
                 if "weather" in r and "mode" in r["weather"])
    n_wchg = sum(1 for r in flat
                 if "weather" in r and "mode" not in r["weather"])
    n_wstop = sum(1 for r in flat if "weatherStop" in r)
    n_shake = sum(1 for r in flat if "shake" in r)
    n_cal = sum(1 for r in flat if "cal" in r)
    n_bmp = sum(1 for r in flat if "bmp" in r)
    n_bmprel = sum(1 for r in flat if "bmpRelease" in r)
    n_bmpa = sum(1 for r in flat if "bmpAlpha" in r)
    n_bmpp = sum(1 for r in flat
                 if any(k in r for k in ("bmpMove", "bmpRect", "bmpScale")))
    n_novel = sum(1 for r in flat if "novel" in r)
    n_ero = sum(1 for r in flat if "ero" in r)
    print(f"bnr: {len(recs)} scripts, {n_high} high + {n_hyp} hypothesis recs")
    print(f"bnr: presentation ops: weather={n_wset} weatherChange={n_wchg} "
          f"weatherStop={n_wstop} shake={n_shake} cal={n_cal}")
    print(f"bnr: overlays: bmp={n_bmp} release={n_bmprel} alpha={n_bmpa} "
          f"geometry={n_bmpp}; novel={n_novel} ero={n_ero}")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump({"version": 2, "recs": recs}, f)
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
