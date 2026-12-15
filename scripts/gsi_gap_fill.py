#!/usr/bin/env python3
"""都道府県道の路線の途中の切れ目を、地理院の県道の線に沿った OSM の道でつなぐ。

路線ごとに、つながっている区間のまとまり(成分)を作り、近い成分どうしの間(40m〜2km)を
OSM の道の上の最短経路で結ぶ。経路の重みは、地理院で県道・国道・高速の線か、今のデータの上なら 1、
それ以外は 4(地理院の県道の線を通りやすくする)。経路の8割以上が地理院の線か今のデータの上で、
遠回りしすぎていなければ、今のデータに無い部分をその路線の区間として足す候補にする。

正しさは、今のデータの区間をわざと抜いて(600m ほど)作り直させ、元の区間とどれだけ重なるかで測る。

  python3 scripts/gsi_gap_fill.py --pref 14 --gsi gsi_14.json.gz --osm hw14.osm.pbf \
      --prefroads-dir prefroads --routes routes.json --expressways expressways.json --out gap_14.json
"""
from __future__ import annotations

import argparse
import gzip
import heapq
import json
import random
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_routes import dist  # noqa: E402
from compare_gsi import Index, gsi_kind, to_xy  # noqa: E402

CAR = {"trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street",
       "trunk_link", "primary_link", "secondary_link", "tertiary_link"}
OFF_COST = 4.0
NEAR_LINE = 15.0
NEAR_OURS = 20.0
GAP_MIN, GAP_MAX = 40.0, 2000.0


def read_graph(path):
    import osmium

    class H(osmium.SimpleHandler):
        def __init__(self):
            super().__init__()
            self.loc = {}
            self.edges = []  # (a, b)

        def way(self, w):
            if w.tags.get("highway") not in CAR or w.tags.get("area") == "yes":
                return
            ids = []
            for n in w.nodes:
                if n.location.valid():
                    self.loc[n.ref] = (n.lon, n.lat)
                    ids.append(n.ref)
            for a, b in zip(ids, ids[1:]):
                self.edges.append((a, b))

    h = H()
    h.apply_file(path, locations=True, idx="flex_mem")
    return h.loc, h.edges


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pref", type=int, required=True)
    ap.add_argument("--gsi", required=True)
    ap.add_argument("--osm", required=True)
    ap.add_argument("--prefroads-dir", type=Path, required=True)
    ap.add_argument("--routes", required=True)
    ap.add_argument("--expressways", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--tests", type=int, default=150, help="区間を抜いて作り直す試しの数(0 で試さない)")
    ap.add_argument("--write", action="store_true", help="採用した切れ目の区間を prefroads/NN.json に足す")
    args = ap.parse_args()
    code = args.pref

    g = json.load(gzip.open(args.gsi, "rt", encoding="utf-8"))
    kx, ky = to_xy(g["lines"][0][1][0][1])
    gl = Index(kx, ky)
    for pi, c in g["lines"]:
        if gsi_kind(g["props"][pi]) in ("P", "K", "E"):
            gl.add(c, 1)
    pdata = json.load(open(args.prefroads_dir / f"{code:02d}.json", encoding="utf-8"))
    lat0 = pdata["segments"][0]["coords"][0][1]
    other = Index(kx, ky)  # 国道・高速
    for path in (args.routes, args.expressways):
        for s in json.load(open(path, encoding="utf-8"))["segments"]:
            if abs(s["coords"][0][1] - lat0) < 1.0:
                other.add(s["coords"], 1)

    loc, edges = read_graph(args.osm)
    print(f"道の点 {len(loc)}・辺 {len(edges)}", file=sys.stderr)
    node_grid = defaultdict(list)
    for nid, p in loc.items():
        node_grid[(int(p[0] / 0.002), int(p[1] / 0.002))].append(nid)

    def nearest_node(p, r=40.0):
        best, bd = None, r
        cx, cy = int(p[0] / 0.002), int(p[1] / 0.002)
        for i in (-1, 0, 1):
            for j in (-1, 0, 1):
                for n in node_grid.get((cx + i, cy + j), ()):
                    d = dist(p, loc[n])
                    if d < bd:
                        best, bd = n, d
        return best

    adj = defaultdict(list)
    on_line = {}
    for a, b in edges:
        pa, pb = loc[a], loc[b]
        L = dist(pa, pb)
        m = ((pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2)
        line = bool(gl.near(m, NEAR_LINE)) or bool(other.near(m, NEAR_OURS))
        adj[a].append((b, L, line))
        adj[b].append((a, L, line))
        on_line[(a, b)] = on_line[(b, a)] = line

    def shortest(s, t, limit, ours: Index):
        """s→t の最短経路(点の列)。重みは線の上なら長さ、外なら4倍。ours の上も線の上とみなす"""
        goal = loc[t]
        dist_ = {s: 0.0}
        prev = {}
        pq = [(dist(loc[s], goal), 0.0, s)]
        while pq:
            f, d, u = heapq.heappop(pq)
            if u == t:
                break
            if d > dist_.get(u, 1e18) or d > limit * OFF_COST:
                continue
            for v, L, line in adj[u]:
                if not line:
                    pm = ((loc[u][0] + loc[v][0]) / 2, (loc[u][1] + loc[v][1]) / 2)
                    line = bool(ours.near(pm, NEAR_OURS))
                nd = d + L * (1.0 if line else OFF_COST)
                if nd < dist_.get(v, 1e18):
                    dist_[v] = nd
                    prev[v] = u
                    heapq.heappush(pq, (nd + dist(loc[v], goal), nd, v))
        if t not in prev and s != t:
            return None
        path = [t]
        while path[-1] != s:
            path.append(prev[path[-1]])
        return path[::-1]

    def judge(path, straight, ours: Index):
        """経路のうち地理院の線か今のデータの上の割合と、今のデータに無い部分の線"""
        tot = on = 0.0
        new, run = [], []
        for a, b in zip(path, path[1:]):
            pa, pb = loc[a], loc[b]
            L = dist(pa, pb)
            m = ((pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2)
            in_ours = bool(ours.near(m, NEAR_OURS)) or bool(other.near(m, NEAR_OURS))
            tot += L
            if in_ours or gl.near(m, NEAR_LINE):
                on += L
            if not in_ours:
                run = run or [pa]
                run.append(pb)
            elif run:
                new.append(run)
                run = []
        if run:
            new.append(run)
        ok = tot > 0 and on / tot >= 0.8 and tot <= straight * 1.5 + 200
        return ok, tot, on / tot if tot else 0, new

    # 路線ごとの成分
    by = defaultdict(list)
    for s in pdata["segments"]:
        for k in s["routes"]:
            by[k].append(s)

    def components(ss):
        par = list(range(len(ss)))

        def f(i):
            while par[i] != i:
                par[i] = par[par[i]]
                i = par[i]
            return i
        grid = defaultdict(list)
        for i, s in enumerate(ss):
            for p in s["coords"]:
                grid[(int(p[0] / 0.0005), int(p[1] / 0.0005))].append((p, i))
        for (cx, cy), items in list(grid.items()):
            for p, i in items:
                for dx in (-1, 0, 1):
                    for dy in (-1, 0, 1):
                        for q, j in grid.get((cx + dx, cy + dy), ()):
                            if f(i) != f(j) and dist(p, q) < 40:
                                par[f(i)] = f(j)
        comps = defaultdict(list)
        for i in range(len(ss)):
            comps[f(i)].append(ss[i])
        return list(comps.values())

    def ours_index(skip_ids=()):
        ix = Index(kx, ky)
        for s in pdata["segments"]:
            if s["id"] not in skip_ids:
                ix.add(s["coords"], 1)
        return ix

    # 1) 試し: 今の区間を抜いて作り直す
    random.seed(2)
    cand = [s for s in pdata["segments"] if len(s["routes"]) == 1 and "pair" not in s and s["len"] >= 150]
    tests = random.sample(cand, min(args.tests, len(cand)))
    res_t = []
    for s in tests:
        k = s["routes"][0]
        # 同じ路線の続きの区間を足して 600m ほどの抜けにする
        chunk = [s]
        L = s["len"]
        ends = [s["coords"][0], s["coords"][-1]]
        used = {s["id"]}
        grew = True
        while L < 600 and grew:
            grew = False
            for t in by[k]:
                if t["id"] in used or "pair" in t:
                    continue
                for ei, e in enumerate(ends):
                    for a, b in ((t["coords"][0], t["coords"][-1]), (t["coords"][-1], t["coords"][0])):
                        if dist(a, e) < 30:
                            chunk.append(t)
                            used.add(t["id"])
                            ends[ei] = b
                            L += t["len"]
                            grew = True
                            break
                    if grew:
                        break
                if grew or L >= 600:
                    break
        ours = ours_index(used)
        a, b = nearest_node(ends[0]), nearest_node(ends[1])
        if not a or not b:
            continue
        straight = dist(ends[0], ends[1])
        path = shortest(a, b, straight * 3 + 1000, ours)
        if not path:
            res_t.append((False, 0, 0, L))
            continue
        ok, tot, frac, new = judge(path, straight, ours)
        ci = Index(kx, ky)
        for c in chunk:
            ci.add(c["coords"], 1)
        # 作った経路のうち元の区間の上の割合(合っている割合)と、元の区間のうち経路の上の割合
        pi = Index(kx, ky)
        pi.add([loc[n] for n in path], 1)
        prec_on = sum(dist(loc[x], loc[y]) for x, y in zip(path, path[1:])
                      if ci.near(((loc[x][0] + loc[y][0]) / 2, (loc[x][1] + loc[y][1]) / 2), 20))
        rec_on = 0.0
        for c in chunk:
            cc = c["coords"]
            for p, q in zip(cc, cc[1:]):
                if pi.near(((p[0] + q[0]) / 2, (p[1] + q[1]) / 2), 20):
                    rec_on += dist(p, q)
        res_t.append((ok, prec_on / tot if tot else 0, rec_on / L if L else 0, L))
    acc = [r for r in res_t if r[0]]
    good = [r for r in acc if r[1] >= 0.9 and r[2] >= 0.9]
    if res_t:
        print(f"== {code}: 試し {len(res_t)} か所(約600mを抜いて作り直す)。採用 {len(acc)}・うち元とほぼ同じ(重なり9割以上) {len(good)}"
              f"・採用したものの平均の重なり {sum(r[1] for r in acc) / max(1, len(acc)):.0%}/{sum(r[2] for r in acc) / max(1, len(acc)):.0%}",
              file=sys.stderr)

    # 2) 本番: 今のデータの切れ目
    ours = ours_index()
    out = []
    for k, ss in by.items():
        cs = components(ss)
        if len(cs) < 2:
            continue
        pts = [[p for s in c for p in (s["coords"][0], s["coords"][-1])] for c in cs]
        done = set()
        for i in range(len(cs)):
            best = None
            for j in range(len(cs)):
                if i == j:
                    continue
                for p in pts[i]:
                    for q in pts[j]:
                        d = dist(p, q)
                        if best is None or d < best[0]:
                            best = (d, j, p, q)
            if not best or not (GAP_MIN <= best[0] <= GAP_MAX):
                continue
            d, j, p, q = best
            if (min(i, j), max(i, j)) in done:
                continue
            done.add((min(i, j), max(i, j)))
            a, b = nearest_node(p), nearest_node(q)
            if not a or not b:
                continue
            path = shortest(a, b, d * 3 + 1000, ours)
            if not path:
                continue
            ok, tot, frac, new = judge(path, d, ours)
            new_len = sum(dist(x, y) for r in new for x, y in zip(r, r[1:]))
            out.append({"key": k, "gap": round(d), "path": round(tot), "on": round(frac, 2), "ok": ok,
                        "new": round(new_len), "at": [round(p[1], 5), round(p[0], 5)],
                        "coords": [[[round(x, 5), round(y, 5)] for x, y in r] for r in new]})
    ok = [o for o in out if o["ok"]]
    print(f"  切れ目 {len(out)} か所(40m〜2km)。採用 {len(ok)} か所・足す長さ {sum(o['new'] for o in ok) / 1000:.1f}km"
          f"(採用しない {len(out) - len(ok)} か所)", file=sys.stderr)
    for o in sorted(ok, key=lambda o: -o["new"])[:40]:
        print(f"    {o['key']:7s} 切れ目{o['gap']:5d}m 経路{o['path']:5d}m 線上{o['on']:.0%} 足す{o['new']:5d}m @ {o['at'][0]},{o['at'][1]}",
              file=sys.stderr)
    json.dump(out, open(args.out, "w", encoding="utf-8"), ensure_ascii=False)
    if args.write:
        add_segments(args.prefroads_dir, pdata, code, [(o["key"], r) for o in ok for r in o["coords"]])


def stable_id(key: str, coords) -> int:
    """作り直しても変わらない区間の番号(記録は区間 id で持つので、同じ線なら同じ id にする)"""
    import zlib
    a, b = coords[0], coords[-1]
    return zlib.crc32(f"{key}:{a[0]:.5f},{a[1]:.5f}:{b[0]:.5f},{b[1]:.5f}".encode())


def add_segments(prefroads_dir: Path, pdata: dict, code: int, pieces: list, cats: list[str] | None = None,
                 prefix: str = "q") -> None:
    """(路線, 線) を区間にして足す。区間 id は "<prefix><番号>-<n>"、"src": "gsi"。cats を渡すとその種別(旧道 ["old"] など)"""
    from build_routes import SEGMENT_LENGTH, SIMPLIFY_METERS, rnd, simplify, split_line
    from collections import Counter
    from build_pref_roads import cells_of

    cat_of = defaultdict(Counter)
    for s in pdata["segments"]:
        for k in s["routes"]:
            cat_of[k][s["cats"][0]] += s["len"]
    n = 0
    for i, (k, coords) in enumerate(pieces):
        if sum(dist(a, b) for a, b in zip(coords, coords[1:])) < 30:
            continue
        for j, piece in enumerate(split_line([tuple(c) for c in coords], SEGMENT_LENGTH)):
            length = round(sum(dist(piece[x - 1], piece[x]) for x in range(1, len(piece))), 1)
            cat = cat_of[k].most_common(1)[0][0] if cat_of[k] else "general"
            pdata["segments"].append({"id": f"{prefix}{stable_id(k, coords)}-{j}", "routes": [k], "len": length, "cats": cats or [cat], "pref": code,
                                      "coords": [rnd(p) for p in simplify(piece, SIMPLIFY_METERS)], "src": "gsi"})
            n += 1
    path = prefroads_dir / f"{code:02d}.json"
    body = json.dumps(pdata, ensure_ascii=False, separators=(",", ":"))
    path.write_text(body)
    idx_path = prefroads_dir / "index.json"
    idx = json.load(open(idx_path, encoding="utf-8"))
    e = idx["prefs"][str(code)]
    e["km"] = round(sum(s["len"] * (0.5 if "pair" in s else 1) for s in pdata["segments"] if "old" not in s["cats"]) / 1000, 1)
    e["bytes"] = len(body.encode())
    e["cells"] = cells_of(pdata["segments"])
    idx_path.write_text(json.dumps(idx, ensure_ascii=False, separators=(",", ":")))
    print(f"  {'旧道' if cats else '切れ目'}の区間 {n} を足しました → {path}(計 {e['km']}km)", file=sys.stderr)


if __name__ == "__main__":
    main()
