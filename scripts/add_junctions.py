#!/usr/bin/env python3
"""国道・都道府県道のデータに、道どうしが本当につながっている所を書き込む(ナビの道筋を作るのに使う)。

OSM では、交差点で交わる道は点(ノード)を共有し、立体交差ではただ重なって描かれるだけで点を共有しない。
build_routes.py / build_pref_roads.py は道を 200m ほどに切って点を間引くので、交差点の点が消えることがあり、
ナビ(src/navi.ts)は「近くの別の道」をつないで道筋を作っていた。そのため立体交差でも曲がる案内が出た
(2026-11-29 函南: 伊豆縦貫道(国道1号)の下をくぐる県道142号へ「右折」)。

ここでは次のことをする:
  1. 別の道と共有している点(交差点)が区間の途中で間引かれていたら、区間の点に戻す。
     → 交わる道どうしは同じ座標の点を持つので、ナビはその点でだけ曲がれる。
  2. ランプ(highway=*_link)だけを通って別の道に行ける所を links に書く(立体交差の IC など)。
     要素は [出る点の経度, 緯度, 入る点の経度, 緯度, ランプの長さ m]。ランプの向き(oneway)に従う。
  3. データの先頭に "topology": 1 を付ける(この処理をしたデータの印。ナビは印のあるデータだけ新しい方法でつなぐ)。

  python3 scripts/add_junctions.py --routes routes.json --prefroads prefroads \\
      --ways kokudo.osm.pbf expressway.osm.pbf prefroad.osm.pbf --links links.osm.pbf

links.osm.pbf は osmium tags-filter japan.osm.pbf w/highway=motorway_link,trunk_link,primary_link,secondary_link,tertiary_link で作る。
点線国道・海上区間・旧道(ナビで通らない道)は対象にしない。
"""
from __future__ import annotations

import argparse
import heapq
import json
import math
import sys
from collections import defaultdict
from pathlib import Path

import osmium

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_routes import dist, rnd  # noqa: E402

# ナビで通らない区間の種類
SKIP_CATS = {"dotted", "ferry", "old"}
# 間引かれた点を区間に戻すとき、区間の線からこの距離(m)以内なら戻す(間引きの誤差 3m + 座標の丸め)
INSERT_DIST = 5.0
# ランプとしてたどる長さの上限(m)
LINK_MAX = 2500.0
LINK_HIGHWAYS = {"motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link"}
# 同じ2つの道が、ランプの端からこの距離(m)以内の交差点でつながっていれば、そのランプは書かない(交差点の右左折レーンなど)
REDUNDANT = 300.0


def way_of(sid: str) -> int:
    return int(sid[1:].split("-")[0])


def key_of(lon: float, lat: float) -> tuple[int, int]:
    return round(lon * 1e7), round(lat * 1e7)


class WayNodes(osmium.SimpleHandler):
    """欲しい道の点の並び(ノード番号と座標)"""

    def __init__(self, wanted: set[int]) -> None:
        super().__init__()
        self.wanted = wanted
        self.nodes: dict[int, list[tuple[int, float, float]]] = {}

    def way(self, w: osmium.osm.Way) -> None:
        if w.id not in self.wanted or w.id in self.nodes:
            return
        self.nodes[w.id] = [(n.ref, n.lon, n.lat) for n in w.nodes if n.location.valid()]


class LinkWays(osmium.SimpleHandler):
    """ランプの道。点の並びと向き(1: 並びの向きだけ / -1: 逆向きだけ / 0: 両方)"""

    def __init__(self) -> None:
        super().__init__()
        self.ways: list[tuple[list[tuple[int, float, float]], int]] = []

    def way(self, w: osmium.osm.Way) -> None:
        hw = w.tags.get("highway")
        if hw not in LINK_HIGHWAYS or w.tags.get("area") == "yes":
            return
        ow = w.tags.get("oneway")
        if ow in ("yes", "true", "1"):
            d = 1
        elif ow == "-1":
            d = -1
        elif ow == "no":
            d = 0
        else:
            # 高速道路のランプは書いてなくても一方通行
            d = 1 if hw == "motorway_link" else 0
        nodes = [(n.ref, n.lon, n.lat) for n in w.nodes if n.location.valid()]
        if len(nodes) >= 2:
            self.ways.append((nodes, d))


def point_edge(p: tuple[float, float], a: list[float], b: list[float]) -> tuple[float, float]:
    """点 p から線分 a-b までの距離(m)と、線分の上の位置(0〜1)"""
    kx = 111_320 * math.cos(math.radians(p[1]))
    ky = 110_540
    ax, ay = (a[0] - p[0]) * kx, (a[1] - p[1]) * ky
    bx, by = (b[0] - p[0]) * kx, (b[1] - p[1]) * ky
    dx, dy = bx - ax, by - ay
    length = dx * dx + dy * dy
    t = 0.0 if length == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / length))
    return math.hypot(ax + t * dx, ay + t * dy), t


def insert_point(segs: list[dict], p: tuple[float, float]) -> int:
    """道の区間(同じ道を切ったもの)のうち、点 p のすぐそばを通るものに p を点として入れる。入れた区間の数を返す"""
    q = rnd(p)
    done = 0
    for s in segs:
        c = s["coords"]
        if q in c:
            continue
        best, at = INSERT_DIST, -1
        for i in range(1, len(c)):
            d, _ = point_edge(p, c[i - 1], c[i])
            if d <= best:
                best, at = d, i
        if at > 0:
            c.insert(at, q)
            done += 1
    return done


class Grid:
    def __init__(self, cell: float = 0.005) -> None:
        self.cell = cell
        self.g: dict[tuple[int, int], list[int]] = defaultdict(list)

    def add(self, i: int, lon: float, lat: float) -> None:
        self.g[(int(lon // self.cell), int(lat // self.cell))].append(i)

    def near(self, lon: float, lat: float):
        gx, gy = int(lon // self.cell), int(lat // self.cell)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                yield from self.g.get((gx + dx, gy + dy), ())


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--routes", type=Path, required=True, help="国道のデータ routes.json(書き換える)")
    ap.add_argument("--prefroads", type=Path, help="都道府県道のフォルダ(NN.json を書き換える)")
    ap.add_argument("--ways", nargs="+", required=True, help="道の形を読む .osm.pbf(国道・自動車専用道路・都道府県道)")
    ap.add_argument("--links", help="ランプ(highway=*_link)の .osm.pbf")
    args = ap.parse_args()

    paths = [args.routes]
    if args.prefroads:
        paths += sorted(p for p in args.prefroads.glob("[0-9][0-9].json"))
    files = {p: json.loads(p.read_text()) for p in paths}

    # 道(OSM の way)→ 路線
    way_keys: dict[int, set[str]] = defaultdict(set)
    file_ways: dict[Path, set[int]] = {}
    for p, d in files.items():
        ws = set()
        for s in d["segments"]:
            if SKIP_CATS.intersection(s.get("cats", ())):
                continue
            w = way_of(s["id"])
            way_keys[w].update(s["routes"])
            ws.add(w)
        file_ways[p] = ws
    wanted = set(way_keys)

    h = WayNodes(wanted)
    for f in args.ways:
        h.apply_file(f, locations=True, idx="flex_mem")
    missing = len(wanted - set(h.nodes))
    print(f"道 {len(wanted)} 本のうち、形が読めたもの {len(h.nodes)} 本(読めないもの {missing} 本)", file=sys.stderr)

    node_ways: dict[int, list[int]] = defaultdict(list)
    pos: dict[int, tuple[float, float]] = {}
    interior: dict[int, list[int]] = defaultdict(list)  # 点 → その点が途中(端でない)にある道
    for w, nodes in h.nodes.items():
        last = len(nodes) - 1
        for i, (n, lon, lat) in enumerate(nodes):
            if w in node_ways[n]:
                continue  # 輪になった道の始点と終点
            node_ways[n].append(w)
            pos[n] = (lon, lat)
            if 0 < i < last:
                interior[n].append(w)

    def keys_at(n: int) -> set[str]:
        out: set[str] = set()
        for w in node_ways[n]:
            out |= way_keys[w]
        return out

    # 戻す点: 2本以上の道が共有し、どれかの道では途中にある点
    to_insert: dict[int, set[int]] = defaultdict(set)  # 点 → 点を戻す道
    meets: list[int] = []  # 別の路線どうしが出会う点(ランプの要不要を決めるのに使う)
    for n, ws in node_ways.items():
        if len(ws) < 2:
            continue
        for w in interior.get(n, ()):
            to_insert[n].add(w)
        if len({frozenset(way_keys[w]) for w in ws}) >= 2:
            meets.append(n)
    print(f"道どうしが共有する点 {sum(1 for ws in node_ways.values() if len(ws) >= 2)} か所"
          f"(区間の途中にあるもの {len(to_insert)} か所、別の路線と出会う所 {len(meets)} か所)", file=sys.stderr)

    # ランプでつながる所
    links: list[tuple[int, int, float]] = []
    if args.links:
        lw = LinkWays()
        lw.apply_file(args.links, locations=True, idx="flex_mem")
        adj: dict[int, list[tuple[int, float]]] = defaultdict(list)
        for nodes, d in lw.ways:
            for (a, ax, ay), (b, bx, by) in zip(nodes, nodes[1:]):
                pos.setdefault(a, (ax, ay))
                pos.setdefault(b, (bx, by))
                length = dist((ax, ay), (bx, by))
                if d >= 0:
                    adj[a].append((b, length))
                if d <= 0:
                    adj[b].append((a, length))
        grid = Grid()
        for n in meets:
            grid.add(n, *pos[n])

        def redundant(r: int, u: int, kr: set[str], ku: set[str]) -> bool:
            for p in (pos[r], pos[u]):
                for m in grid.near(*p):
                    if dist(p, pos[m]) > REDUNDANT:
                        continue
                    km = keys_at(m)
                    if km & kr and km & ku:
                        return True
            return False

        starts = [n for n in node_ways if n in adj]
        found = 0
        for r in starts:
            kr = keys_at(r)
            best = {r: 0.0}
            heap = [(0.0, r)]
            while heap:
                d, u = heapq.heappop(heap)
                if d > best.get(u, math.inf):
                    continue
                if u != r and u in node_ways:
                    # 別の道に着いた(その先はたどらない)
                    ku = keys_at(u)
                    if not (ku & kr):
                        found += 1
                        if not redundant(r, u, kr, ku):
                            links.append((r, u, d))
                    continue
                for v, length in adj.get(u, ()):
                    nd = d + length
                    if nd <= LINK_MAX and nd < best.get(v, math.inf):
                        best[v] = nd
                        heapq.heappush(heap, (nd, v))
        print(f"ランプ {len(lw.ways)} 本 / ランプで別の路線に行ける所 {found} か所(交差点のそばを除いて {len(links)} か所)",
              file=sys.stderr)
        for r, u, _ in links:
            for n in (r, u):
                for w in interior.get(n, ()):
                    to_insert[n].add(w)

    # 区間に点を戻す
    for p, d in files.items():
        by_way: dict[int, list[dict]] = defaultdict(list)
        for s in d["segments"]:
            if not SKIP_CATS.intersection(s.get("cats", ())):
                by_way[way_of(s["id"])].append(s)
        added = 0
        for n, ws in to_insert.items():
            for w in ws:
                if w in by_way:
                    added += insert_point(by_way[w], pos[n])
        ws = file_ways[p]
        if p == args.routes:
            # 国道のデータには、両端とも国道のランプだけ(国道だけで道筋を作るときに使う)
            mine = [x for x in links if any(w in ws for w in node_ways[x[0]]) and any(w in ws for w in node_ways[x[1]])]
        else:
            mine = [x for x in links if any(w in ws for w in node_ways[x[0]] + node_ways[x[1]])]
        d["topology"] = 1
        d["links"] = [[*rnd(pos[r]), *rnd(pos[u]), round(length)] for r, u, length in mine]
        p.write_text(json.dumps(d, ensure_ascii=False, separators=(",", ":")))
        print(f"  {p.name}: 戻した点 {added} / ランプ {len(mine)}", file=sys.stderr)


if __name__ == "__main__":
    main()
