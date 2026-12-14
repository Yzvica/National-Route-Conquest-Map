#!/usr/bin/env python3
"""(試し)地理院で都道府県道なのに番号がわからない道を、Wikipedia の路線記事から当てられるか確かめる。

道のまわりの手がかり(市区町村・交差点や駅・通りや橋の名前・つながる国道や県道の番号)が、
どの路線の記事に書かれているかを点数にし、いちばん点の高い路線を候補にする。
当て方の正しさは、番号がわかっている今のデータの区間を「わからないことにして」当てさせて測る。

  python3 scripts/wiki_match_gsi.py --pref 14 --prefroads-dir prefroads --routes routes.json \
      --fill fill_14.json --munis muni.osm.pbf --names names.osm.pbf --hw hw.osm.pbf --out match_14.json
"""
from __future__ import annotations

import argparse
import json
import math
import random
import re
import sys
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_routes import dist  # noqa: E402
from fetch_wiki_prefroads import PREFS, fetch_many, page_titles, parse, strip_markup  # noqa: E402

CELL = 0.005
GENERIC = re.compile(r"^(交差点|入口|出口|北|南|東|西|上|下|中央|本町|駅前|.)$")


def nfkc(s: str) -> str:
    return unicodedata.normalize("NFKC", s)


class Grid:
    def __init__(self):
        self.c = defaultdict(list)

    def add(self, p, v):
        self.c[(int(p[0] / CELL), int(p[1] / CELL))].append((p, v))

    def near(self, p, r):
        cx, cy = int(p[0] / CELL), int(p[1] / CELL)
        k = int(r / 400) + 1
        for i in range(-k, k + 1):
            for j in range(-k, k + 1):
                for q, v in self.c.get((cx + i, cy + j), ()):
                    if dist(p, q) <= r:
                        yield v


def densify(coords, step=50.0):
    out = []
    for a, b in zip(coords, coords[1:]):
        n = max(1, int(dist(a, b) // step))
        for i in range(n):
            t = i / n
            out.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
    out.append(tuple(coords[-1]))
    return out


def read_osm(munis_path, names_path, hw_path):
    import osmium
    import shapely
    from build_pref_roads import Municipalities

    mh = Municipalities()
    mh.apply_file(munis_path, locations=True, idx="flex_mem")
    munis = [(name, g) for name, gs in mh.shapes.items() for g in gs]
    tree = shapely.STRtree([g for _, g in munis])

    pts = Grid()

    class N(osmium.SimpleHandler):
        def node(self, n):
            nm = n.tags.get("name")
            if nm and n.location.valid():
                pts.add((n.location.lon, n.location.lat), nfkc(nm))

    N().apply_file(names_path)
    ways = Grid()

    class W(osmium.SimpleHandler):
        def way(self, w):
            nm = w.tags.get("name")
            if not nm:
                return
            c = [(n.lon, n.lat) for n in w.nodes if n.location.valid()]
            if len(c) < 2:
                return
            for p in densify(c, 40):
                ways.add(p, nfkc(nm))

    W().apply_file(hw_path, locations=True, idx="flex_mem")

    def muni_of(p):
        idx = tree.query(shapely.Point(p), predicate="within")
        return [munis[i][0] for i in idx]

    return muni_of, pts, ways


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pref", type=int, required=True)
    ap.add_argument("--prefroads-dir", type=Path, required=True)
    ap.add_argument("--routes", required=True)
    ap.add_argument("--fill", required=True)
    ap.add_argument("--munis", required=True)
    ap.add_argument("--names", required=True)
    ap.add_argument("--hw", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--samples", type=int, default=400)
    args = ap.parse_args()
    code = args.pref
    pref = PREFS[code - 1]
    kind = "道道" if pref == "北海道" else pref[-1] + "道"

    # Wikipedia: 一覧と、記事のある路線は記事の本文
    lists = fetch_many(page_titles(pref))
    title, text = next(lists[t] for t in page_titles(pref) if t in lists)
    wiki = parse(pref, text)
    arts = fetch_many(sorted({r["title"] for r in wiki.values() if "title" in r}))
    docs = {}
    for ref, r in wiki.items():
        body = r["name"]
        if r.get("title") in arts:
            body += "\n" + strip_markup(arts[r["title"]][1])
        docs[f"{code}-{ref}"] = nfkc(body)
    print(f"{pref}: 一覧 {len(wiki)} 路線・記事あり {sum(1 for r in wiki.values() if r.get('title') in arts)}", file=sys.stderr)

    pdata = json.load(open(args.prefroads_dir / f"{code:02d}.json", encoding="utf-8"))
    ourp = Grid()
    route_pts = defaultdict(list)
    for s in pdata["segments"]:
        for p in densify(s["coords"], 100):
            for k in s["routes"]:
                ourp.add(p, (k, s["id"]))
            for k in s["routes"]:
                route_pts[k].append(p)
    nat = Grid()
    for s in json.load(open(args.routes, encoding="utf-8"))["segments"]:
        c = s["coords"]
        if abs(c[0][1] - pdata["segments"][0]["coords"][0][1]) > 1.5:
            continue
        for p in densify(c, 100):
            for k in s["routes"]:
                nat.add(p, k)
    missing = [k for k in docs if k not in pdata["routes"]]
    print(f"  一覧にあってデータに無い路線 {len(missing)}: {missing[:80]}", file=sys.stderr)

    muni_of, pts, ways = read_osm(args.munis, args.names, args.hw)

    def context(coords, own: str | None = None):
        dense = densify(coords, 50)
        munis = Counter()
        for p in dense[:: max(1, len(dense) // 8)]:
            for m in muni_of(p):
                munis[m] += 1
        names = set()
        for p in dense:
            names.update(pts.near(p, 80))
            names.update(ways.near(p, 25))
        names = {re.sub(r"(交差点|\(.*\)|（.*）)$", "", n) for n in names}
        names = {n for n in names if len(n) >= 2 and not GENERIC.match(n)}
        touch_p, touch_n = set(), set()
        for e in (dense[0], dense[-1]):
            for k, _ in ourp.near(e, 40):
                if k != own:
                    touch_p.add(k)
            touch_n.update(nat.near(e, 40))
        return munis, names, touch_p, touch_n

    def score(ctx, coords, exclude_near: tuple | None = None):
        munis, names, touch_p, touch_n = ctx
        mid = coords[len(coords) // 2]
        res = []
        for k, doc in docs.items():
            sc, why = 0.0, []
            for m in munis:
                if m in doc:
                    sc += 2
                    why.append(m)
            for n in names:
                if n in doc:
                    sc += 3
                    why.append(n)
            for t in touch_n:
                if re.search(rf"国道{t}号", doc):
                    sc += 1.5
                    why.append(f"国道{t}号")
            for t in touch_p:
                ref = t.split("-")[1]
                if re.search(rf"{kind}{ref}号", doc) or re.search(rf"{pref}道{ref}号", doc):
                    sc += 1.5
                    why.append(f"{kind}{ref}号")
            # 今のデータでの路線の場所
            ps = route_pts.get(k)
            if ps:
                if exclude_near:
                    ps = [p for p in ps if dist(p, exclude_near) > 1500]
                if ps:
                    d = min(dist(mid, p) for p in ps[:: max(1, len(ps) // 300)])
                    if d < 2000:
                        sc += 4
                        why.append(f"近く{d:.0f}m")
                    elif d < 5000:
                        sc += 2
                    elif d > 15000:
                        sc -= 4
            if sc > 0:
                res.append((sc, k, why))
        res.sort(key=lambda t: -t[0])
        return res

    # 1) 当て方の正しさ: 番号がわかっている区間で試す
    random.seed(1)
    segs = [s for s in pdata["segments"] if len(s["routes"]) == 1 and s["id"].startswith("p")
            and f"{code}-{s['routes'][0].split('-')[1]}" in docs]
    test = random.sample(segs, min(args.samples, len(segs)))
    ok = conf = conf_ok = 0
    for s in test:
        own = s["routes"][0]
        res = score(context(s["coords"], own), s["coords"], exclude_near=tuple(s["coords"][len(s["coords"]) // 2]))
        top = res[0] if res else (0, None, [])
        margin = top[0] - (res[1][0] if len(res) > 1 else 0)
        ok += top[1] == own
        if margin >= 3:
            conf += 1
            conf_ok += top[1] == own
    print(f"  試し(番号がわかっている区間 {len(test)} 本、まわり1.5kmの同じ路線は隠す): 1位が正解 {ok / len(test):.0%}"
          f" / 差が3点以上 {conf} 本でその正解率 {conf_ok / max(1, conf):.0%}", file=sys.stderr)

    # 2) 番号不明の道
    out = []
    for r in json.load(open(args.fill, encoding="utf-8")):
        if r.get("key") or r.get("why") != "番号の手がかりなし":
            continue
        coords = max(r["coords"], key=len)
        res = score(context(coords), coords)
        top3 = [{"key": k, "name": docs[k].split("\n")[0], "score": sc, "why": why[:8]} for sc, k, why in res[:3]]
        out.append({"len": r["len"], "at": r["at"], "osm": r["osm"], "cands": top3,
                    "margin": (res[0][0] - (res[1][0] if len(res) > 1 else 0)) if res else 0})
    out.sort(key=lambda t: -t["len"])
    for o in out[:50]:
        c = o["cands"]
        print(f"    {o['len']:5d}m @ {o['at'][0]},{o['at'][1]} 差{o['margin']:.1f} → "
              + " / ".join(f"{x['name'][:20]}({x['score']:.1f}: {','.join(x['why'][:5])})" for x in c[:2]), file=sys.stderr)
    conf_km = sum(o["len"] for o in out if o["margin"] >= 3) / 1000
    print(f"  番号不明 {len(out)} か所 {sum(o['len'] for o in out) / 1000:.1f}km のうち、差が3点以上 {conf_km:.1f}km", file=sys.stderr)
    json.dump(out, open(args.out, "w", encoding="utf-8"), ensure_ascii=False, indent=0)


if __name__ == "__main__":
    main()
