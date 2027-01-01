#!/usr/bin/env python3
"""OpenStreetMap から日本の国道を取り出し、アプリ用の public/data/routes.json を作る。

使い方:
  python3 scripts/build_routes.py                # 全国道(Overpass API から取得。数分かかります)
  python3 scripts/build_routes.py --ref 1 --ref 20   # 一部の国道だけ(動作確認用)
  python3 scripts/build_routes.py --input cache.json # 取得済みの Overpass 結果から作る

標準ライブラリだけで動きます。
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

# 混んでいて 502/504 を返すことがあるので、順に試す
# (2026-11 時点で kumi.systems・private.coffee は応答せず、osm.ch はスイスのデータしかない。
#  openstreetmap.fr はデータの更新が 2026-08 で止まっているので、overpass-api.de が失敗したときの予備にする。
#  maps.mail.ru は失敗が多く、運営元の懸念もあるので使わない)
ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.openstreetmap.fr/api/interpreter",
]
# 国道の番号は 1〜58 と 101〜507。一度に全部頼むと断られやすいので分けて取る
ALL_REFS = [str(n) for n in [*range(1, 59), *range(101, 508)]]
REFS_PER_QUERY = 25
SEGMENT_LENGTH = 200.0  # m。判定と表示の最小単位
SIMPLIFY_METERS = 3.0  # 区間の形をこの誤差まで間引いてファイルを小さくする
DOTTED_HIGHWAYS = {"path", "track", "footway", "steps", "bridleway", "cycleway", "pedestrian"}
# 車道に沿って別の線で描かれた歩道・自転車道・人道トンネル(関門トンネルなど)は、国道のリレーションに
# 入っていても点線国道ではないので除く。これらの種類で、区間のほとんどが同じ国道の車道のすぐ脇にあるもの
# 工事中・計画中・廃止された道は、国道のリレーションに入っていても走れないので数えない
NOT_ROADS = {"construction", "proposed", "planned", "abandoned", "disused", "razed"}
SIDEWALK_HIGHWAYS = {"footway", "cycleway", "pedestrian", "path", "steps"}
SIDEWALK_DIST = 25.0  # m。車道からこれ以内なら脇を通っているとみなす
SIDEWALK_SHARE = 0.8  # 区間の点のうちこの割合以上が車道の脇なら歩道とみなす
# 国道のリレーションに入っていない自動車専用道路(extract_pbf.py の "plain"・"coded")は、
# 同じ番号の国道のリレーションの道からこれより離れていれば除く。
# 知多半島道路(愛知県道55号)・南薩縦貫道(鹿児島県道)のような県道の番号が国道の番号として入ってしまうため。
# 番号のないリレーションに入っている道("yes"、西九州自動車道=国道497号など)はそのまま残す
PLAIN_MOTORWAY_NEAR = 30_000.0  # m
OUT = Path(__file__).resolve().parent.parent / "public" / "data" / "routes.json"
# 中央分離帯などで上下線が別の線(一方通行)になっているところは、向きが逆で近い区間を組(pair)にして、
# どちらか片方を走れば制覇、距離は1本分で数える。まずこれ(m)以内、残りはこれ以内で組む
PAIR_NEAR, PAIR_FAR = 80.0, 800.0


def overpass_query(refs: list[str]) -> str:
    ref_filter = f'["ref"~"^({"|".join(refs)})$"]' if refs else ""
    return f"""
[out:json][timeout:900];
rel["type"="route"]["route"~"^(road|ferry)$"]["network"="JP:national"]{ref_filter}->.r;
.r out body;
way(r.r);
out tags geom;
"""


def fetch(endpoints: list[str], query: str, attempts: int = 6) -> dict:
    body = urllib.parse.urlencode({"data": query}).encode()
    for i in range(attempts):
        endpoint = endpoints[i % len(endpoints)]
        req = urllib.request.Request(endpoint, data=body, headers={"User-Agent": "national-route-conquest-map"})
        try:
            with urllib.request.urlopen(req, timeout=1000) as res:
                return json.load(res)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
            if i == attempts - 1:
                raise
            wait = 15 * (i + 1)
            print(f"  {endpoint} で失敗({e})。{wait}秒後に再試行します", file=sys.stderr)
            time.sleep(wait)
    raise AssertionError("unreachable")


def fetch_all(endpoints: list[str], refs: list[str]) -> dict:
    """番号を分けて取得し、1つの Overpass 結果にまとめる(重複する要素は1つにする)"""
    elements: dict[tuple[str, int], dict] = {}
    chunks = [refs[i : i + REFS_PER_QUERY] for i in range(0, len(refs), REFS_PER_QUERY)]
    for n, chunk in enumerate(chunks, 1):
        print(f"取得中 {n}/{len(chunks)}: 国道{chunk[0]}〜{chunk[-1]}号", file=sys.stderr)
        for el in fetch(endpoints, overpass_query(chunk))["elements"]:
            elements[(el["type"], el["id"])] = el
    return {"elements": list(elements.values())}


def dist(a: tuple[float, float], b: tuple[float, float]) -> float:
    r = 6371008.8
    la1, la2 = math.radians(a[1]), math.radians(b[1])
    dla, dlo = la2 - la1, math.radians(b[0] - a[0])
    h = math.sin(dla / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin(dlo / 2) ** 2
    return 2 * r * math.asin(math.sqrt(h))


def split_line(coords: list[tuple[float, float]], target: float) -> list[list[tuple[float, float]]]:
    """線を target m 前後の長さに等分する(端数の短い区間を作らない)"""
    total = sum(dist(coords[i - 1], coords[i]) for i in range(1, len(coords)))
    n = max(1, round(total / target))
    step = total / n
    pieces: list[list[tuple[float, float]]] = []
    cur = [coords[0]]
    acc = 0.0
    for i in range(1, len(coords)):
        a, b = coords[i - 1], coords[i]
        d = dist(a, b)
        pos = 0.0
        while len(pieces) < n - 1 and acc + (d - pos) >= step:
            f = (pos + step - acc) / d
            p = (a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f)
            cur.append(p)
            pieces.append(cur)
            cur = [p]
            pos += step - acc
            acc = 0.0
        acc += d - pos
        cur.append(b)
    pieces.append(cur)
    return pieces


def simplify(pts: list[tuple[float, float]], eps: float) -> list[tuple[float, float]]:
    """Douglas-Peucker 法で、形がほぼ変わらない範囲で点を間引く(eps はメートル)"""
    if len(pts) < 3:
        return pts
    kx = 111_320 * math.cos(math.radians(pts[0][1]))
    ky = 110_540
    xy = [(p[0] * kx, p[1] * ky) for p in pts]

    def perp(i: int, a: int, b: int) -> float:
        (x1, y1), (x2, y2), (x, y) = xy[a], xy[b], xy[i]
        dx, dy = x2 - x1, y2 - y1
        if dx == dy == 0:
            return math.hypot(x - x1, y - y1)
        return abs(dy * x - dx * y + x2 * y1 - y2 * x1) / math.hypot(dx, dy)

    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        best, idx = 0.0, -1
        for i in range(a + 1, b):
            d = perp(i, a, b)
            if d > best:
                best, idx = d, i
        if best > eps:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    return [p for p, k in zip(pts, keep) if k]


# 区間の通称として出さない名前: 国道・都道府県道の番号だけの名前、橋・トンネルの名前
NOT_NICKNAME = re.compile(r"国道|(都|道|府|県)道\d+号|(橋|高架橋|トンネル|隧道)$")


def bearing_vec(coords: list[tuple[float, float]]) -> tuple[float, float]:
    (x1, y1), (x2, y2) = coords[0], coords[-1]
    dx = (x2 - x1) * math.cos(math.radians((y1 + y2) / 2))
    dy = y2 - y1
    n = math.hypot(dx, dy) or 1.0
    return dx / n, dy / n


def mid(coords: list[tuple[float, float]]) -> tuple[float, float]:
    return coords[len(coords) // 2]


def find_pairs(segments: list[dict], raw: dict[str, list[tuple[float, float]]], oneway: set[str]) -> None:
    """同じ路線で、向きが逆の一方通行の区間を組にする"""
    cell = PAIR_FAR / 111_000  # 度。ざっくりした格子で近くを探す
    grid: dict[tuple[str, int, int], list[int]] = defaultdict(list)
    info = []
    for i, s in enumerate(segments):
        c = raw[s["id"]]
        m = mid(c)
        info.append((m, bearing_vec(c)))
        if s["id"] in oneway:
            grid[(s["routes"][0], int(m[0] / cell), int(m[1] / cell))].append(i)

    def candidates(i: int, limit: float, free_only: bool) -> int | None:
        s = segments[i]
        (m, v) = info[i]
        gx, gy = int(m[0] / cell), int(m[1] / cell)
        best, best_d = None, limit
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for j in grid.get((s["routes"][0], gx + dx, gy + dy), []):
                    if j == i or (free_only and "pair" in segments[j]):
                        continue
                    m2, v2 = info[j]
                    if v[0] * v2[0] + v[1] * v2[1] > -0.5:  # 逆向きでない
                        continue
                    d = dist(m, m2)
                    if d < best_d:
                        best, best_d = j, d
        return best

    for limit, free_only in ((PAIR_NEAR, False), (PAIR_FAR, True)):
        for i, s in enumerate(segments):
            if s["id"] not in oneway or "pair" in s:
                continue
            j = candidates(i, limit, free_only)
            if j is None:
                continue
            s["pair"] = segments[j]["id"]
            segments[j].setdefault("pair", s["id"])

    # 反対車線が見つからない一方通行(町なかの一方通行の県道など)も、ナビが逆向きに通らないよう印を付ける。
    # 上下線の組(pair)と違い、距離は1本ぶん数える
    for s in segments:
        if s["id"] in oneway and "pair" not in s:
            s["oneway"] = True


def nickname(tags: dict) -> str:
    """区間の通称(「青梅街道」「○○バイパス」など)。name・loc_name・alt_name のうち、番号だけの名前や橋の名前でない最初のもの"""
    for key in ("name", "loc_name", "alt_name"):
        n = re.sub(r"\s+", "", unicodedata.normalize("NFKC", tags.get(key, "") or "")).split(";")[0]
        if n and not NOT_NICKNAME.search(n):
            return n
    return ""


def is_bypass_name(tags: dict) -> bool:
    """「○○バイパス」という名前の道か。OSM では name に「国道1号」、loc_name・alt_name に「浜松バイパス」と
    書かれていることも多いので、通称の欄も見る"""
    return any("バイパス" in tags.get(k, "") for k in ("name", "official_name", "loc_name", "alt_name"))


def is_toll(tags: dict) -> bool:
    """普通車が有料の道か(横浜横須賀道路など)。ナビが「高速も使う」以外で避けるための印"""
    return tags.get("toll:motorcar", tags.get("toll")) == "yes"


def parse_refs(ref: str) -> list[str]:
    """"1;8" のような併記は分け、"E9" のような高速道路の路線記号は除く"""
    parts = (p.strip().replace("号", "") for p in ref.split(";"))
    return [p for p in parts if p.isdigit()]


def build(osm: dict) -> dict:
    routes: dict[str, dict] = {}
    way_routes: dict[int, set[str]] = {}
    # 「国道317号旧道」のような旧道だけのリレーションにしか入っていない way は、今の国道ではなく旧道として数える
    current_ways: set[int] = set()
    for el in osm["elements"]:
        if el["type"] != "relation":
            continue
        tags = el.get("tags", {})
        refs = parse_refs(tags.get("ref", ""))
        old = is_old_relation(tags)
        for ref in refs:
            if not old:
                routes.setdefault(ref, {"name": f"国道{ref}号"})
        for m in el.get("members", []):
            if m["type"] == "way" and refs:
                way_routes.setdefault(m["ref"], set()).update(refs)
                if not old:
                    current_ways.add(m["ref"])

    segments = []
    tunnels = []
    old_segments: list[dict] = []
    raw: dict[str, list[tuple[float, float]]] = {}  # 組にするときに使う、間引く前の区間の点
    oneway: set[str] = set()
    plain_ways: dict[int, str] = {}  # リレーションに入っていない自動車専用道路 → ref
    skipped_km = 0.0
    for el in osm["elements"]:
        if el["type"] != "way" or el["id"] not in way_routes or "geometry" not in el:
            continue
        tags = el.get("tags", {})
        coords = [(g["lon"], g["lat"]) for g in el["geometry"]]
        if len(coords) < 2:
            continue
        cats = []
        if el["id"] not in current_ways:
            # 旧道のリレーションだけに入っている道。車で走れない道は数えない
            if tags.get("highway") in NOT_ROADS or tags.get("highway") in DOTTED_HIGHWAYS or "highway" not in tags:
                continue
            refs = sorted((r for r in way_routes[el["id"]] if r in routes), key=int)
            if refs:
                old_segments.extend(old_road_segments(el, coords, refs))
            continue
        if tags.get("route") == "ferry":
            cats.append("ferry")
        elif "highway" not in tags or tags["highway"] in NOT_ROADS:
            # highway のない線(廃道や、災害で通れなくなり highway を外した道など)は道路ではないので除く
            skipped_km += sum(dist(coords[i - 1], coords[i]) for i in range(1, len(coords))) / 1000
            continue
        elif tags.get("highway") in DOTTED_HIGHWAYS:
            cats.append("dotted")
        elif tags.get("_kokudo_motorway") or is_bypass_name(tags):
            # 一般国道の自動車専用道路(extract_pbf.py が加えたもの)もバイパスとして数える
            cats.append("bypass")
            if tags.get("_kokudo_motorway") in ("plain", "coded"):
                plain_ways[el["id"]] = tags.get("ref", "") + (f" nat_ref={tags['nat_ref']}" if tags.get("nat_ref") else "")
        else:
            cats.append("main")
        refs = sorted((r for r in way_routes[el["id"]] if r in routes), key=int)
        if len(refs) > 1:
            cats.append("overlap")

        nick = nickname(tags) if cats[0] in ("main", "bypass") else ""
        is_oneway = cats[0] in ("main", "bypass") and tags.get("oneway") in ("yes", "-1")
        if tags.get("oneway") == "-1":
            coords = coords[::-1]
        tunnel_id = None
        if tags.get("tunnel") not in (None, "no"):
            tunnel_id = f"t{el['id']}"
            length = sum(dist(coords[i - 1], coords[i]) for i in range(1, len(coords)))
            tunnels.append({"id": tunnel_id, "a": rnd(coords[0]), "b": rnd(coords[-1]), "len": round(length)})

        for i, piece in enumerate(split_line(coords, SEGMENT_LENGTH)):
            seg = {
                "id": f"w{el['id']}-{i}",
                "routes": refs,
                "cats": cats,
                "len": round(sum(dist(piece[j - 1], piece[j]) for j in range(1, len(piece))), 1),
                "coords": [rnd(p) for p in simplify(piece, SIMPLIFY_METERS)],
            }
            if tunnel_id:
                seg["tunnel"] = tunnel_id
            if "dotted" in cats:
                # 点線国道は種類を残して、あとで確認できるようにする
                seg["hw"] = tags.get("highway", "none")
            if is_toll(tags):
                seg["toll"] = True
            if nick:
                # 区間の通称(画面の国道の詳細に一覧で出す)
                seg["name"] = nick
            segments.append(seg)
            raw[seg["id"]] = piece
            if is_oneway:
                oneway.add(seg["id"])

    segments = drop_far_plain_motorways(segments, plain_ways)
    if skipped_km:
        print(f"道路でない線(highway なし・工事中・廃道など)を除きました: {skipped_km:.1f} km", file=sys.stderr)
    segments, dropped = drop_sidewalks(segments)
    roads = [s for s in segments if s["cats"][0] in ("main", "bypass")]
    find_pairs(roads, raw, oneway)
    paired = [s for s in roads if "pair" in s]
    print(f"上下線を組にした区間: {len(paired)} 区間 / {sum(s['len'] for s in paired) / 2000:.1f} km 分", file=sys.stderr)
    if dropped:
        print(f"車道沿いの歩道などを点線国道から除きました: {len(dropped)} 区間 / {sum(s['len'] for s in dropped) / 1000:.1f} km", file=sys.stderr)
    if old_segments:
        print(f"旧道のリレーションの道: {sum(s['len'] for s in old_segments) / 1000:.1f} km", file=sys.stderr)
    segments += old_segments
    used_tunnels = {s["tunnel"] for s in segments if "tunnel" in s}
    tunnels = [t for t in tunnels if t["id"] in used_tunnels]

    return {
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "routes": dict(sorted(routes.items(), key=lambda kv: int(kv[0]))),
        "segments": segments,
        "tunnels": tunnels,
    }


def drop_far_plain_motorways(segments: list[dict], plain_ways: dict[int, str]) -> list[dict]:
    """リレーションに入っていない自動車専用道路のうち、同じ番号の国道(リレーションの道)から離れたひとつながりを除く"""
    if not plain_ways:
        return segments
    way_of = lambda s: int(s["id"][1:].split("-")[0])  # noqa: E731
    cell = 0.25  # 度(約25km)
    near: dict[str, dict[tuple[int, int], list]] = defaultdict(lambda: defaultdict(list))
    for s in segments:
        if way_of(s) in plain_ways:
            continue
        for r in s["routes"]:
            for p in s["coords"]:
                near[r][(int(p[0] // cell), int(p[1] // cell))].append(p)

    def close(ref: str, p) -> bool:
        g = near.get(ref)
        if not g:
            return True  # 比べる道がない(自動車専用道路だけの国道)ときは残す
        cx, cy = int(p[0] // cell), int(p[1] // cell)
        return any(dist(p, q) <= PLAIN_MOTORWAY_NEAR
                   for dx in (-1, 0, 1) for dy in (-1, 0, 1) for q in g.get((cx + dx, cy + dy), ())[::4])

    drop: dict[str, set[str]] = defaultdict(set)  # 区間 → 外す番号
    for ref in sorted({r for s in segments if way_of(s) in plain_ways for r in s["routes"]}, key=int):
        segs = [s for s in segments if way_of(s) in plain_ways and ref in s["routes"]]
        # 端の点でつながっているものをひとまとまりにする
        parent = list(range(len(segs)))

        def find(i: int) -> int:
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        ends: dict[tuple[float, float], int] = {}
        for i, s in enumerate(segs):
            for p in (s["coords"][0], s["coords"][-1]):
                k = (round(p[0], 4), round(p[1], 4))
                if k in ends:
                    parent[find(i)] = find(ends[k])
                else:
                    ends[k] = i
        groups: dict[int, list[dict]] = defaultdict(list)
        for i, s in enumerate(segs):
            groups[find(i)].append(s)
        for g in groups.values():
            if any(close(ref, p) for s in g for p in s["coords"]):
                continue
            names = sorted({s.get("name", "(名前なし)") for s in g})
            refs = sorted({plain_ways[way_of(s)] for s in g})
            print(f"国道{ref}号から離れた自動車専用道路を除きました: {sum(s['len'] for s in g) / 1000:.1f} km"
                  f"  {' / '.join(names[:3])}  ref={' / '.join(refs[:3])}", file=sys.stderr)
            for s in g:
                drop[s["id"]].add(ref)
    out = []
    for s in segments:
        if s["id"] not in drop:
            out.append(s)
            continue
        # ほかの番号の国道のそばでもあれば、その番号だけで残す
        keep = [r for r in s["routes"] if r not in drop[s["id"]]]
        if keep:
            cats = [c for c in s["cats"] if c != "overlap" or len(keep) > 1]
            out.append({**s, "routes": keep, "cats": cats})
    return out


def is_old_relation(tags: dict) -> bool:
    """「国道317号旧道」「○○バイパス旧道区間」のような、旧道だけをまとめたリレーションか"""
    # 「復旧道路」は旧道ではない
    return re.search(r"(?<!復)旧道", tags.get("name", "")) is not None


def old_road_segments(el: dict, coords: list[tuple[float, float]], refs: list[str]) -> list[dict]:
    """旧道の way を区間に切る(種別 old)。build_old_roads.py と同じ形"""
    name = el.get("tags", {}).get("name", "")
    out = []
    for i, piece in enumerate(split_line(coords, SEGMENT_LENGTH)):
        seg = {
            "id": f"w{el['id']}-{i}",
            "routes": refs,
            "cats": ["old"],
            "len": round(sum(dist(piece[j - 1], piece[j]) for j in range(1, len(piece))), 1),
            "coords": [rnd(p) for p in simplify(piece, SIMPLIFY_METERS)],
            # 旧道のリレーションから作ったもの。build_old_roads.py で作り直すときに消さない
            "src": "rel",
        }
        if name:
            seg["name"] = name
        out.append(seg)
    return out


def _point_seg_dist(p, a, b) -> float:
    kx = 111_320 * math.cos(math.radians(p[1]))
    ky = 110_540
    ax, ay = (a[0] - p[0]) * kx, (a[1] - p[1]) * ky
    bx, by = (b[0] - p[0]) * kx, (b[1] - p[1]) * ky
    dx, dy = bx - ax, by - ay
    length = dx * dx + dy * dy
    t = 0.0 if length == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / length))
    return math.hypot(ax + t * dx, ay + t * dy)


def drop_sidewalks(segments: list[dict]) -> tuple[list[dict], list[dict]]:
    """点線国道のうち、同じ国道の車道のすぐ脇を通る歩道などを除く。(残す区間, 除いた区間) を返す"""
    cell = 0.002  # 度(約200m)
    grid: dict[tuple[int, int], list[int]] = {}
    for i, s in enumerate(segments):
        if "dotted" in s["cats"] or "ferry" in s["cats"]:
            continue
        for p in s["coords"]:
            grid.setdefault((int(p[0] / cell), int(p[1] / cell)), []).append(i)

    def near_road(p, routes: set[str]) -> bool:
        gx, gy = int(p[0] / cell), int(p[1] / cell)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for i in grid.get((gx + dx, gy + dy), []):
                    road = segments[i]
                    if not routes.intersection(road["routes"]):
                        continue
                    c = road["coords"]
                    if any(_point_seg_dist(p, c[j - 1], c[j]) <= SIDEWALK_DIST for j in range(1, len(c))):
                        return True
        return False

    keep, dropped = [], []
    for s in segments:
        if "dotted" not in s["cats"] or s.get("hw") not in SIDEWALK_HIGHWAYS:
            keep.append(s)
            continue
        c = s["coords"]
        # 頂点と各辺の中点で見る
        pts = list(c) + [((c[j - 1][0] + c[j][0]) / 2, (c[j - 1][1] + c[j][1]) / 2) for j in range(1, len(c))]
        routes = set(s["routes"])
        near = sum(1 for p in pts if near_road(p, routes))
        (dropped if near >= len(pts) * SIDEWALK_SHARE else keep).append(s)
    return keep, dropped


def rnd(p: tuple[float, float]) -> list[float]:
    # 小数5桁 ≒ 1m。ファイルサイズを抑えるため
    return [round(p[0], 5), round(p[1], 5)]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ref", action="append", default=[], help="対象の国道番号(複数指定可)")
    ap.add_argument("--input", type=Path, help="取得済みの Overpass JSON")
    ap.add_argument("--save-raw", type=Path, help="取得した Overpass JSON の保存先")
    ap.add_argument("--endpoint", action="append", help="Overpass API の URL(複数指定可。省略時は公開サーバーを順に使う)")
    ap.add_argument("--out", type=Path, default=OUT)
    args = ap.parse_args()

    if args.input:
        osm = json.loads(args.input.read_text())
    else:
        osm = fetch_all(args.endpoint or ENDPOINTS, args.ref or ALL_REFS)
        if args.save_raw:
            args.save_raw.write_text(json.dumps(osm))

    data = build(osm)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")))
    km = sum(s["len"] * (0.5 if "pair" in s else 1) for s in data["segments"]) / 1000
    print(f"{len(data['routes'])} 路線 / {len(data['segments'])} 区間 / {km:,.0f} km → {args.out}", file=sys.stderr)


if __name__ == "__main__":
    main()
