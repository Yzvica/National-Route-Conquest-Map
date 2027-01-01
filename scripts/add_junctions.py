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
     要素は [出る点の経度, 緯度, 入る点の経度, 緯度, ランプの長さ m, (途中の点の経度, 緯度)…]。ランプの向き(oneway)に従う。
  3. 交差点の手前の車線(OSM の turn:lanes)を、道の終わりの区間に書く(tl: 点の並びの向きに進むとき、
     tlb: 逆向きに進むとき)。turn:lanes は道(way)の終わりの交差点での車線なので、道の最後の区間にだけ付ける。
     値は左の車線から「|」で区切り、1つの車線の向きは「;」で区切る(例 "left|through|through;right")。
     タグのない道が多いので、ある所だけ。ナビ(src/naviGuide.ts)が案内に車線を付ける
  4. 道が折れていて、データに無い道(市道など)と交わる交差点を bends に書く(要素は [経度, 緯度, 無い道がまっすぐ続く向き(方位の度)…])。同じ路線のまま
     曲がる所でも、データに無い道がまっすぐ続いていると案内が無いと間違えるため(--cross を渡したときだけ。
     2027-01-01 町田市の金井一丁目: 都道3号は左折、まっすぐは市道)。
  5. データの先頭に "topology": 1 を付ける(この処理をしたデータの印。ナビは印のあるデータだけ新しい方法でつなぐ)。

  python3 scripts/add_junctions.py --routes routes.json --prefroads prefroads \\
      --ways kokudo.osm.pbf expressway.osm.pbf prefroad.osm.pbf --links links.osm.pbf --cross cross.osm.pbf

cross.osm.pbf は osmium tags-filter japan.osm.pbf w/highway=primary,secondary,tertiary,unclassified,residential で作る。
links.osm.pbf は osmium tags-filter japan.osm.pbf w/highway=motorway_link,trunk_link,primary_link,secondary_link,tertiary_link で作る。
点線国道・海上区間・旧道(ナビで通らない道)は対象にしない。
"""
from __future__ import annotations

import argparse
import heapq
import json
import math
import re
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
# ランプの線の形を残す細かさ(m)。まっすぐな線だけにすると、長いランプで走っている所が道筋から 50m 離れて「外れました」になる
LINK_SIMPLIFY = 3
LINK_HIGHWAYS = {"motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link"}
# 同じ2つの道が、ランプの端からこの距離(m)以内の交差点でつながっていれば、そのランプは書かない(交差点の右左折レーンなど)
REDUNDANT = 300.0
# 道が折れているとみなす角度(度)の下限と上限(これ以上は折り返し)と、向きを測る長さ(m)
BEND_MIN = 30.0
BEND_MAX = 150.0
BEND_ARM = 25.0
# データに無い道が「まっすぐ続いている」とみなす向きの差(度)。まっすぐ続く道が無い山道のカーブまで案内しないように
BEND_AHEAD = 35.0
CROSS_HIGHWAYS = {"primary", "secondary", "tertiary", "unclassified", "residential"}


def way_of(sid: str) -> int:
    return int(sid[1:].split("-")[0])


def piece_of(sid: str) -> int:
    return int(sid.rsplit("-", 1)[1])


def put_lanes(segs: list[dict], lanes: tuple[str | None, str | None] | None) -> int:
    """道(同じ way を切った区間)の車線を、進む向きの終わりの区間に書く(tl は最後の区間、tlb は最初の区間)。書いた数"""
    for s in segs:
        s.pop("tl", None)
        s.pop("tlb", None)
    if not lanes or not segs:
        return 0
    ordered = sorted(segs, key=lambda s: piece_of(s["id"]))
    fwd, bwd = lanes
    n = 0
    if fwd:
        ordered[-1]["tl"] = fwd
        n += 1
    if bwd and not (ordered[0].get("pair") or ordered[0].get("oneway")):
        ordered[0]["tlb"] = bwd
        n += 1
    return n


def key_of(lon: float, lat: float) -> tuple[int, int]:
    return round(lon * 1e7), round(lat * 1e7)


LANE_VALUE = re.compile(r"^[a-z_;|]*$")
LANE_ARROWS = {"left", "slight_left", "sharp_left", "through", "right", "slight_right", "sharp_right", "reverse",
               "merge_to_left", "merge_to_right"}


def clean_lanes(v: str | None) -> str | None:
    """turn:lanes の値をそろえる(空白を除き小文字に)。読めない値・矢印が1つもない値は None"""
    if not v:
        return None
    v = re.sub(r"\s+", "", v).lower()
    if not LANE_VALUE.match(v):
        return None
    lanes = [";".join(d for d in lane.split(";") if d in LANE_ARROWS) for lane in v.split("|")]
    if len(lanes) < 2 or not any(lanes):
        return None
    return "|".join(lanes)


def lane_tags(tags) -> tuple[str | None, str | None]:
    """道の車線(進む向きの左から)。(点の並びの向きに進むとき, 逆向きに進むとき)。
    区間の点の並びは、oneway=-1 の道だけ道と逆になっている(build_routes.py・build_pref_roads.py)ので、
    一方通行の道は「進める向き=区間の点の並びの向き」として1つ目に入れる"""
    ow = tags.get("oneway")
    plain = tags.get("turn:lanes")
    if ow in ("yes", "true", "1") or tags.get("junction") == "roundabout":
        return clean_lanes(plain or tags.get("turn:lanes:forward")), None
    if ow == "-1":
        return clean_lanes(plain or tags.get("turn:lanes:backward")), None
    # 両方向に通れる道: 向きの付いたタグだけ(向きのない turn:lanes はどちら向きかわからない)
    return clean_lanes(tags.get("turn:lanes:forward")), clean_lanes(tags.get("turn:lanes:backward"))


class WayNodes(osmium.SimpleHandler):
    """欲しい道の点の並び(ノード番号と座標)と車線"""

    def __init__(self, wanted: set[int]) -> None:
        super().__init__()
        self.wanted = wanted
        self.nodes: dict[int, list[tuple[int, float, float]]] = {}
        self.lanes: dict[int, tuple[str | None, str | None]] = {}

    def way(self, w: osmium.osm.Way) -> None:
        if w.id not in self.wanted or w.id in self.nodes:
            return
        self.nodes[w.id] = [(n.ref, n.lon, n.lat) for n in w.nodes if n.location.valid()]
        fwd, bwd = lane_tags(w.tags)
        if fwd or bwd:
            self.lanes[w.id] = (fwd, bwd)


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


class CrossNodes(osmium.SimpleHandler):
    """道が折れている点(cands。点 → 曲がらずに進む向き)のうち、データに無い道(known に無い way)がその向きに続くもの"""

    def __init__(self, cands: dict[int, set[float]], known: set[int]) -> None:
        super().__init__()
        self.cands = cands
        self.known = known
        self.hit: dict[int, set[int]] = defaultdict(set)

    def way(self, w: osmium.osm.Way) -> None:
        if w.id in self.known or w.tags.get("highway") not in CROSS_HIGHWAYS or w.tags.get("area") == "yes":
            return
        if not any(n.ref in self.cands for n in w.nodes):
            return
        nodes = [(n.ref, n.lon, n.lat) for n in w.nodes if n.location.valid()]
        ow = w.tags.get("oneway")
        for i, (n, _, _) in enumerate(nodes):
            for step in (1, -1):
                # 一方通行で入れない向きは除く
                if n not in self.cands or (ow in ("yes", "true", "1") and step < 0) or (ow == "-1" and step > 0):
                    continue
                a = arm(nodes, i, step)
                if a is not None and any(abs((a - b + 180) % 360 - 180) <= BEND_AHEAD for b in self.cands[n]):
                    self.hit[n].add(round(a) % 360)


def arm(nodes: list[tuple[int, float, float]], i: int, step: int) -> float | None:
    """道の i 番目の点から、道に沿って BEND_ARM m(道が短ければ端まで)進んだ所への方位(度)"""
    _, lon, lat = nodes[i]
    k = i
    while 0 <= k + step < len(nodes):
        k += step
        if dist((lon, lat), nodes[k][1:]) >= BEND_ARM:
            break
    if k == i or dist((lon, lat), nodes[k][1:]) < 3:
        return None
    dx = (nodes[k][1] - lon) * math.cos(math.radians(lat))
    return math.degrees(math.atan2(dx, nodes[k][2] - lat))


def find_bends(ways: dict[int, list[tuple[int, float, float]]], keys: dict[int, set[str]]) -> dict[int, set[float]]:
    """同じ路線が BEND_MIN 度以上折れている点(道の途中と、同じ路線の道どうしのつなぎ目)と、そこで曲がらずに進む向き(両方向)"""
    arms: dict[int, list[tuple[int, float]]] = defaultdict(list)
    out: dict[int, set[float]] = defaultdict(set)

    def bent(a: float, b: float) -> bool:
        turn = 180 - abs((a - b + 180) % 360 - 180)
        return BEND_MIN <= turn <= BEND_MAX

    for w, nodes in ways.items():
        last = len(nodes) - 1
        if last < 1:
            continue
        for i, (n, _, _) in enumerate(nodes):
            if 0 < i < last:
                a, b = arm(nodes, i, -1), arm(nodes, i, 1)
                if a is not None and b is not None and bent(a, b):
                    out[n] |= {a + 180, b + 180}
            else:
                a = arm(nodes, i, 1 if i == 0 else -1)
                if a is not None:
                    arms[n].append((w, a))
    for n, xs in arms.items():
        for k, (v, a) in enumerate(xs):
            for w, b in xs[k + 1:]:
                if bent(a, b) and keys[v] & keys[w]:
                    out[n] |= {a + 180, b + 180}
    return out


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


def simplify(pts: list[tuple[float, float]], tol: float) -> list[tuple[float, float]]:
    """線の形を tol m 以内のずれで間引く(両端は残す)"""
    if len(pts) <= 2:
        return pts
    far, at = max((point_edge(pts[i], pts[0], pts[-1])[0], i) for i in range(1, len(pts) - 1))
    if far <= tol:
        return [pts[0], pts[-1]]
    return simplify(pts[:at + 1], tol)[:-1] + simplify(pts[at:], tol)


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
    ap.add_argument("--cross", help="データに無い道も入った .osm.pbf(道が折れている交差点 bends を探す)")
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
    link_via: dict[tuple[int, int], list[tuple[float, float]]] = {}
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
            prev: dict[int, int] = {}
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
                            path = [u]
                            while path[-1] != r:
                                path.append(prev[path[-1]])
                            link_via[(r, u)] = simplify([pos[n] for n in reversed(path)], LINK_SIMPLIFY)[1:-1]
                    continue
                for v, length in adj.get(u, ()):
                    nd = d + length
                    if nd <= LINK_MAX and nd < best.get(v, math.inf):
                        best[v] = nd
                        prev[v] = u
                        heapq.heappush(heap, (nd, v))
        print(f"ランプ {len(lw.ways)} 本 / ランプで別の路線に行ける所 {found} か所(交差点のそばを除いて {len(links)} か所)",
              file=sys.stderr)
        for r, u, _ in links:
            for n in (r, u):
                for w in interior.get(n, ()):
                    to_insert[n].add(w)

    # 道が折れていて、データに無い道と交わる交差点
    bends: dict[int, set[int]] = {}
    if args.cross:
        cands = find_bends(h.nodes, way_keys)
        cn = CrossNodes(cands, wanted)
        cn.apply_file(args.cross, locations=True, idx="flex_mem")
        bends = cn.hit
        for n in bends:
            for w in interior.get(n, ()):
                to_insert[n].add(w)
        print(f"道が折れている点 {len(cands)} か所 / うちデータに無い道がまっすぐ続く所 {len(bends)} か所", file=sys.stderr)

    # 区間に点を戻す
    for p, d in files.items():
        by_way: dict[int, list[dict]] = defaultdict(list)
        for s in d["segments"]:
            if not SKIP_CATS.intersection(s.get("cats", ())):
                by_way[way_of(s["id"])].append(s)
        added = 0
        laned = sum(put_lanes(segs, h.lanes.get(w)) for w, segs in by_way.items())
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
        d["links"] = [[*rnd(pos[r]), *rnd(pos[u]), round(length), *(x for q in link_via[(r, u)] for x in rnd(q))]
                      for r, u, length in mine]
        if args.cross:
            d["bends"] = [[*rnd(pos[n]), *sorted(bends[n])] for n in sorted(bends) if any(w in ws for w in node_ways[n])]
        p.write_text(json.dumps(d, ensure_ascii=False, separators=(",", ":")))
        print(f"  {p.name}: 戻した点 {added} / ランプ {len(mine)} / 車線 {laned}", file=sys.stderr)


if __name__ == "__main__":
    main()
