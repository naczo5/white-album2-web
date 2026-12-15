"""Extract .AMP color-grade LUTs (grp.pak) -> web LUT table JSON.

.AMP files contain one, three, or five 256-byte tables. Five-table
palettes compose each channel table (1..3) with the master table (0),
as in the native image colour conversion. The fifth table is retained.

Usage: python3 build_luts.py GAME_GRP_PAK OUT_JSON
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from extract_assets import decode_entry, scan_pak  # noqa: E402


def decode_lut(payload: bytes) -> dict:
    n = len(payload)
    if n not in (256, 768, 1280):
        raise ValueError("unsupported AMP size")
    ch = [list(payload[i:i + 256]) for i in range(0, n, 256)]
    if n == 256:
        rgb = [ch[0]] * 3
    elif n == 1280:
        rgb = [[ch[0][value] for value in channel] for channel in ch[1:4]]
    else:
        rgb = ch
    return {"r": rgb[0], "g": rgb[1], "b": rgb[2],
            "extra": ch[4:] if n == 1280 else []}


def main() -> None:
    pak, out_path = sys.argv[1], sys.argv[2]
    luts = {}
    for name, flag, stored in scan_pak(pak):
        if not name.lower().endswith(".amp"):
            continue
        _n, payload = decode_entry(name, flag, stored)
        n = len(payload)
        if n not in (256, 768, 1280):
            print(f"  skip {name}: {n} bytes (not 1x/3x/5x256)")
            continue
        luts[name.rsplit(".", 1)[0].lower()] = decode_lut(payload)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump({"version": 1, "luts": luts}, f)
    print(f"{len(luts)} LUTs -> {out_path}")


if __name__ == "__main__":
    main()
