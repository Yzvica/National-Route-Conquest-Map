#!/usr/bin/env python3
"""地理院の道路中心線(fetch_gsi_roads.py の gsi_NN.json.gz)と、OSM から作った国道・高速道路・都道府県道のデータを突き合わせる。

- 地理院で国道・都道府県道・高速なのに、こちらのデータの近く(既定 25m)に同じ種類の道が無い所 → 抜けの候補
- 地理院では別の種類(国道なのにこちらは県道など) → 種別の誤りの候補
- こちらの都道府県道の近くの地理院の線が市区町村道ばかり → 市町村道の混入の候補

使い方:
  python3 scripts/compare_gsi.py --gsi gsi_14.json.gz --routes routes.json --expressways expressways.json \
      --prefroads prefroads/14.json [--json out.json]
標準ライブラリだけで動く。
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
from collections import defaultdict

CELL = 0.002  # 格子の大きさ(度)。約200m
STEP = 20.0   # 線の上で調べる間隔(m)


def to_xy(lat0: float):
    kx = 111320.0 * math.cos(math.radians(lat0))
    ky = 110540.0
    return kx, ky


def seg_dist(px, py, ax, ay, bx, by) -> float:
    dx, dy = bx - ax, by - ay
    L = dx * dx + dy * dy
    t = 0.0 if L == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


class Index:
    """線分の格子索引。近くの線(と付いている情報)を探す"""

    def __init__(self, kx: float, ky: float):
        self.kx, self.ky = kx, ky
        self.cells: dict[tuple[int, int], list[tuple]] = defaultdict(list)

    def add(self, coords, info) -> None:
        for (a, b) in zip(coords, coords[1:]):
            x0, x1 = sorted((a[0], b[0]))
            y0, y1 = sorted((a[1], b[1]))
            for cx in range(int(x0 // CELL), int(x1 // CELL) + 1):
                for cy in range(int(y0 // CELL), int(y1 // CELL) + 1):
                    self.cells[(cx, cy)].append((a, b, info))

    def near(self, p, radius: float):
        """半径内の線の (距離, info) を近い順に"""
        cx, cy = int(p[0] // CELL), int(p[1] // CELL)
        out = []
        seen = set()
        for i in (-1, 0, 1):
            for j in (-1, 0, 1):
                for a, b, info in self.cells.get((cx + i, cy + j), ()):
                    d = seg_dist(p[0] * self.kx, p[1] * self.ky, a[0] * self.kx, a[1] * self.ky,
                                 b[0] * self.kx, b[1] * self.ky)
                    if d <= radius and id(info) not in seen:
                        seen.add(id(info))
                        out.append((d, info))
        out.sort(key=lambda t: t[0])
        return out


def samples(coords, kx, ky, step=STEP):
    """線を step m ごとに区切った点と、その点が受け持つ長さ"""
    for a, b in zip(coords, coords[1:]):
        L = math.hypot((b[0] - a[0]) * kx, (b[1] - a[1]) * ky)
        if L == 0:
            continue
        n = max(1, int(L // step))
        for i in range(n):
            t = (i + 0.5) / n
            yield (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t), L / n


def gsi_kind(p: dict) -> str | None:
    c = str(p.get("rdCtg", ""))
    if "高速" in c:
        return "E"
    if c.startswith("国道") or c == "一般国道":
        return "K"
    if "都道府県道" in c:
        return "P"
    if "市区町村道" in c:
        return "M"
    return None


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--gsi", required=True)
    ap.add_argument("--routes", required=True)
    ap.add_argument("--expressways", required=True)
    ap.add_argument("--prefroads", required=True)
    ap.add_argument("--radius", type=float, default=25.0)
    ap.add_argument("--json", help="候補の線を GeoJSON で書き出す")
    ap.add_argument("--summary", help="数字のまとめを JSON で書き出す")
    args = ap.parse_args()

    g = json.load(gzip.open(args.gsi, "rt", encoding="utf-8"))
    pref = g["pref"]
    lat0 = 35.5
    for _, c in g["lines"][:1]:
        lat0 = c[0][1]
    kx, ky = to_xy(lat0)

    ours = Index(kx, ky)
    for path, kind in ((args.routes, "K"), (args.expressways, "E"), (args.prefroads, "P")):
        d = json.load(open(path, encoding="utf-8"))
        for s in d["segments"]:
            if kind != "P" and s.get("pref") not in (None, pref):
                # 隣の県の区間も境目では要るので、範囲で絞る代わりに県コードが違うものも入れる
                pass
            ours.add(s["coords"], {"kind": kind, "id": s["id"], "routes": s["routes"],
                                   "cats": s.get("cats", []), "len": s["len"]})

    gidx = Index(kx, ky)
    props = g["props"]
    kinds = [gsi_kind(p) for p in props]
    for pi, c in g["lines"]:
        gidx.add(c, {"kind": kinds[pi] or "O", "p": pi})

    # 1) 地理院 → こちら
    stat = defaultdict(float)  # (地理院の種類, こちらの種類 or "-") → m
    missing = []  # 抜けの候補の線(地理院の種類ごと)
    for pi, c in g["lines"]:
        gk = kinds[pi]
        if gk not in ("K", "P", "E"):
            continue
        run = []
        for pt, L in samples(c, kx, ky):
            near = ours.near(pt, args.radius)
            ks = {info["kind"] for _, info in near}
            if gk in ks:
                got = gk
            elif ks:
                got = "K" if "K" in ks else ("E" if "E" in ks else "P")
            else:
                got = "-"
            stat[(gk, got)] += L
            if got == "-":
                run.append(pt)
            else:
                if len(run) >= 2:
                    missing.append((gk, pi, run))
                run = []
        if len(run) >= 2:
            missing.append((gk, pi, run))

    names = {"K": "国道", "P": "都道府県道", "E": "高速", "M": "市区町村道", "O": "その他", "-": "なし"}
    print(f"== 都道府県 {pref}: 地理院の道 → こちらのデータ(半径 {args.radius:.0f}m)")
    for gk in ("E", "K", "P"):
        tot = sum(v for (a, _), v in stat.items() if a == gk)
        if not tot:
            continue
        parts = ", ".join(f"{names[b]} {stat[(gk, b)] / 1000:.1f}km"
                          for b in ("E", "K", "P", "-") if stat[(gk, b)])
        print(f"  地理院の{names[gk]} {tot / 1000:.1f}km → {parts}")

    # 2) こちら → 地理院
    stat2 = defaultdict(float)
    bad_routes = defaultdict(lambda: defaultdict(float))
    d = json.load(open(args.prefroads, encoding="utf-8"))
    rnames = {k: v.get("name", k) for k, v in d["routes"].items()}
    for s in d["segments"]:
        w = 0.5 if "pair" in s else 1.0
        for pt, L in samples(s["coords"], kx, ky):
            near = gidx.near(pt, args.radius)
            ks = [info["kind"] for _, info in near]
            if "P" in ks:
                got = "P"
            elif "K" in ks or "E" in ks:
                got = "K" if "K" in ks else "E"
            elif "M" in ks:
                got = "M"
            elif ks:
                got = "O"
            else:
                got = "-"
            stat2[got] += L * w
            for r in s["routes"]:
                bad_routes[r][got] += L * w
    tot = sum(stat2.values())
    print(f"== こちらの都道府県道 {tot / 1000:.1f}km → 地理院では " +
          ", ".join(f"{names[k]} {v / 1000:.1f}km" for k, v in sorted(stat2.items(), key=lambda t: -t[1])))
    print("  地理院で県道でない割合が高い路線(5割以上・0.3km以上):")
    rows = []
    for r, m in bad_routes.items():
        t = sum(m.values())
        notp = t - m["P"]
        if t >= 300 and notp / t >= 0.5:
            rows.append((notp, r, t, m))
    for notp, r, t, m in sorted(rows, reverse=True)[:60]:
        print(f"    {r} {rnames.get(r, '')}: {t / 1000:.1f}km のうち県道以外 {notp / 1000:.1f}km "
              f"(市町村道 {m['M'] / 1000:.1f} / 国道・高速 {(m['K'] + m['E']) / 1000:.1f} / 線なし {m['-'] / 1000:.1f})")

    # 3) こちらの国道 → 地理院(この都道府県の区間だけ)
    nat_stat = defaultdict(float)
    nat_bad = defaultdict(lambda: defaultdict(float))
    rd = json.load(open(args.routes, encoding="utf-8"))
    for s in rd["segments"]:
        if s.get("pref") != pref or set(s.get("cats", [])) & {"dotted", "ferry", "old"}:
            continue
        w = 0.5 if "pair" in s else 1.0
        for pt, L in samples(s["coords"], kx, ky):
            ks = [info["kind"] for _, info in gidx.near(pt, args.radius)]
            got = "K" if "K" in ks else "E" if "E" in ks else "P" if "P" in ks else "M" if "M" in ks else "O" if ks else "-"
            nat_stat[got] += L * w
            for r in s["routes"]:
                nat_bad[r][got] += L * w
    tot_n = sum(nat_stat.values())
    print(f"== こちらの国道 {tot_n / 1000:.1f}km → 地理院では " +
          ", ".join(f"{names[k]} {v / 1000:.1f}km" for k, v in sorted(nat_stat.items(), key=lambda t: -t[1])))
    for r, m in sorted(nat_bad.items(), key=lambda t: -(sum(t[1].values()) - t[1]["K"] - t[1]["E"])):
        t = sum(m.values())
        bad = t - m["K"] - m["E"]
        if bad >= 500:
            print(f"    国道{r}: {t / 1000:.1f}km のうち地理院で国道・高速でない {bad / 1000:.1f}km"
                  f"(県道 {m['P'] / 1000:.1f} / 市町村道 {m['M'] / 1000:.1f} / 線なし {m['-'] / 1000:.1f})")
    if args.summary:
        json.dump({"pref": pref,
                   "gsi_to_ours": {f"{a}>{b}": round(v / 1000, 2) for (a, b), v in stat.items()},
                   "ourpref_to_gsi": {k: round(v / 1000, 2) for k, v in stat2.items()},
                   "ournat_to_gsi": {k: round(v / 1000, 2) for k, v in nat_stat.items()},
                   "nat_routes_bad": {r: {k: round(v / 1000, 2) for k, v in m.items()} for r, m in nat_bad.items()
                                      if sum(m.values()) - m["K"] - m["E"] >= 500}},
                  open(args.summary, "w", encoding="utf-8"), ensure_ascii=False)

    # 抜けの候補を長い順に
    def run_len(run):
        return sum(math.hypot((b[0] - a[0]) * kx, (b[1] - a[1]) * ky) for a, b in zip(run, run[1:]))

    missing.sort(key=lambda t: -run_len(t[2]))
    print("  抜けの候補(長い順・上位40):")
    for gk, pi, run in missing[:40]:
        p = props[pi]
        print(f"    {names[gk]} {run_len(run):.0f}m @ {run[0][1]:.5f},{run[0][0]:.5f} "
              f"{p.get('name') or ''} {p.get('rnkWidth') or ''} {p.get('motorway') or ''}")
    if args.json:
        feats = [{"type": "Feature", "properties": {"kind": names[gk], "len": round(run_len(run)), **props[pi]},
                  "geometry": {"type": "LineString", "coordinates": run}} for gk, pi, run in missing]
        json.dump({"type": "FeatureCollection", "features": feats}, open(args.json, "w", encoding="utf-8"),
                  ensure_ascii=False)


if __name__ == "__main__":
    main()
