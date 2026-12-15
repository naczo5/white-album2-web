"""Full-game simulation: walk every script event-by-event (parity smoke test).

Mirrors web/src/engine/router.ts exactly (links, detour-once, terminals,
spine). Reports coverage + stalls. See docs/QA.md.

    python3 simulate.py IR_DIR FLOW_JSON LINKS_JSON TERMINALS_JSON [strategy]

Strategies: first | routers (prefer untaken engine gotos, then fall-through) |
chiaki (2019 opt1 -> 2401) | mari (2019 opt2 -> 2501) |
koharu (2019 opt3 -> 2019-1512 opt1 -> 2301) | special.
"""

from __future__ import annotations

import glob
import json
import os
import sys


def load_ir(ir_dir: str) -> dict:
    out = {}
    for fn in sorted(glob.glob(os.path.join(ir_dir, "*.json"))):
        if fn.endswith("index.json"):
            continue
        with open(fn, encoding="utf-8") as f:
            d = json.load(f)
        out[d["script"]] = d["events"]
    return out


def chapter(s: str) -> str:
    b = int(s.split("_")[0])
    if 1001 <= b <= 1013:
        return "intro"
    if 2001 <= b <= 2517:
        return "closing"
    if 3001 <= b <= 3999 or 5000 <= b <= 5104:
        return "coda"
    return "special"


def main() -> int:
    ir_dir, flow_path, links_path, term_path = sys.argv[1:5]
    strategy = sys.argv[5] if len(sys.argv) > 5 else "routers"
    scripts = load_ir(ir_dir)
    flow = json.load(open(flow_path, encoding="utf-8"))
    links = json.load(open(links_path, encoding="utf-8"))
    terms = json.load(open(term_path, encoding="utf-8"))["terminals"]
    nodes = {(n["engine"]["script"], n["engine"]["event"]): n for n in flow["nodes"]}
    link_by_ev = {}
    for l in links["links"]:
        for e in l["engine"]["events"]:
            link_by_ev[(l["engine"]["script"], e)] = l

    order = sorted(scripts)
    bases = [s for s in order if "_" not in s]

    def spine_next(s: str):
        # Mirrors web/src/engine/router.ts buildSpine: a base continues only
        # to the next base in the SAME chapter; a variant resumes at its
        # base's successor (including stopping at a chapter seam). The old
        # variant branch walked into the next chapter's first base.
        base = s.split("_")[0]
        if base not in bases:
            return None
        i = bases.index(base)
        for nxt in bases[i + 1:]:
            return nxt if chapter(nxt) == chapter(base) else None
        return None

    ROUTER_TARGETS = {"2401", "2501", "3901", "2301"}

    def walk(start: str, script_picks: dict, state: dict):
        pos = [start, 0]
        flags = set()
        steps = 0
        while steps < 500000:
            steps += 1
            evs = scripts.get(pos[0])
            if evs is None:
                state["stalls"].append(f"missing script {pos[0]}")
                return
            state["visited"].add(pos[0])
            if pos[1] >= len(evs):
                if pos[0] in terms:
                    t = terms[pos[0]]
                    if t["action"] == "chain":
                        target = next((branch["to"] for branch in t.get("branches", [])
                                       if branch.get("fallbackFlag") and int(branch["fallbackFlag"] in flags)
                                       == branch["eq"]), t.get("to"))
                        if target in scripts:
                            pos = [target, 0]
                            continue
                    state["ends"].add(pos[0])
                    return
                nxt = spine_next(pos[0])
                if not nxt:
                    state["ends"].add(pos[0])
                    return
                pos = [nxt, 0]
                continue
            ev = evs[pos[1]]
            if ev["t"] == "choice":
                node = nodes.get((pos[0], pos[1]))
                if node is None:
                    state["stalls"].append(f"{pos[0]}:{pos[1]} no flow node")
                    pos[1] += 1
                    continue
                state["choices"].add((pos[0], pos[1]))
                n = pick_n(node, pos, script_picks, state)
                opt = next(o for o in node["options"] if o["n"] == n)
                effects = node.get("effects", {}).get(str(n), opt.get("effects", {}))
                if effects.get("flag"):
                    flags.add(effects["flag"])
                flags.discard(effects.get("flag_off"))
                flags.discard(effects.get("clear"))
                dest = opt.get("play") or opt.get("goto")
                if dest and not dest.startswith("END:"):
                    if dest not in scripts:
                        state["stalls"].append(f"{pos[0]}:{pos[1]}->{dest} missing")
                        pos[1] += 1
                    else:
                        state["visited"].add(dest)
                        state["gotos"].add(dest)
                        pos = [dest, 0]
                else:
                    pos[1] += 1
            elif ev["t"] == "jump":
                # Preload/voice sync points; never move flow (see
                # docs/FLOW_GRAPH.md). Cross-line 2033->3001 resolves at
                # end-of-script via terminals.json.
                pos[1] += 1
            else:
                pos[1] += 1
        state["stalls"].append(f"walk from {start} exceeded budget (loop?)")

    def pick_n(node, pos, script_picks, state):
        key = (pos[0], pos[1])
        if strategy in ("mari", "koharu", "chiaki", "routers"):
            taken = script_picks.get(key, set())
            want = {"chiaki": {"2401"}, "mari": {"2501"},
                    "koharu": {"2301"}}.get(strategy, ROUTER_TARGETS)
            for o in node["options"]:
                dest = o.get("play") or o.get("goto")
                if dest in want and dest not in taken:
                    taken.add(dest)
                    script_picks[key] = taken
                    return o["n"]
            # If no wanted/untaken branch exists here, pick the fall-through
            # option (no jump) when present so downstream routers (e.g.
            # 2019:1512, 3016:859) remain reachable.
            for o in node["options"]:
                if (o.get("play") or o.get("goto")) is None:
                    return o["n"]
        return 1

    starts = {"first": ["1001"],
              "routers": ["1001", "2019", "2019", "2019", "2019", "3001",
                          "3016", "3016"],
              "chiaki": ["1001", "2019"], "mari": ["1001", "2019"],
              "koharu": ["1001", "2019"],
              "special": ["4000", "5000", "5001", "5101", "5200", "5201",
                          "5301", "5401", "6001", "6101", "7000",
                          "7100", "7200", "7300"]}[strategy]
    state: dict = {"visited": set(), "gotos": set(), "choices": set(),
                   "ends": set(), "stalls": []}
    script_picks: dict = {}
    for s in starts:
        walk(s, script_picks, state)

    print(f"strategy: {strategy}")
    print(f"scripts visited: {len(state['visited'])}/{len(scripts)}")
    missing_scripts = sorted(set(scripts) - state["visited"])
    print(f"unvisited ({len(missing_scripts)}): {missing_scripts[:30]}")
    print(f"route/file ends reached: {sorted(state['ends'])}")
    print(f"gotos taken: {sorted(state['gotos'])}")
    print(f"choices covered: {len(state['choices'])}")
    if state["stalls"]:
        print(f"{len(state['stalls'])} STALLS:")
        for s in state["stalls"][:20]:
            print(" -", s)
        return 1
    print("clean walk, no stalls")
    return 0


if __name__ == "__main__":
    sys.exit(main())
