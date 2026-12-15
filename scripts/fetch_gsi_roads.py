#!/usr/bin/env python3
"""国土地理院のベクトルタイル「道路中心線」(experimental_rdcl、ズーム16)を都道府県ごとに取得する。

OSM から作った国道・都道府県道・高速道路のデータと突き合わせ、抜けや種別の誤りを見つけるために使う。
都道府県の範囲は prefectures.json(リリース route-data にある都道府県の形)で決める。

出力は都道府県ごとの gsi_NN.json.gz:
  {"pref": 14, "props": [{属性...}, ...], "lines": [[属性の番号, [[lon,lat],...]], ...]}
属性は種類が少ないので、同じ組み合わせを1つにまとめて番号で引く。

出典: 国土地理院 地理院タイル(道路中心線) https://maps.gsi.go.jp/development/ichiran.html
標準ライブラリだけで動く。
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

URL = "https://cyberjapandata.gsi.go.jp/xyz/experimental_rdcl/16/{x}/{y}.geojson"
Z = 16
# 残す属性(rID などの一意な属性は捨てて、同じ組み合わせをまとめる)
KEEP = ("rdCtg", "rnkWidth", "type", "state", "motorway", "tollSect", "lvOrder")
UA = "national-route-conquest-map (GitHub Actions; road data check)"


def lon2x(lon: float) -> float:
    return (lon + 180.0) / 360.0 * (1 << Z)


def lat2y(lat: float) -> float:
    r = math.radians(lat)
    return (1.0 - math.log(math.tan(r) + 1.0 / math.cos(r)) / math.pi) / 2.0 * (1 << Z)


def x2lon(x: float) -> float:
    return x / (1 << Z) * 360.0 - 180.0


def y2lat(y: float) -> float:
    n = math.pi - 2.0 * math.pi * y / (1 << Z)
    return math.degrees(math.atan(math.sinh(n)))


def rings_of(geom: dict) -> list[list[list[float]]]:
    if geom["type"] == "Polygon":
        return [geom["coordinates"][0]]
    return [p[0] for p in geom["coordinates"]]


def inside(pt: tuple[float, float], ring: list[list[float]]) -> bool:
    x, y = pt
    res = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            res = not res
        j = i
    return res


def tiles_for(geom: dict, bbox: list[float] | None = None) -> list[tuple[int, int]]:
    """都道府県の形にかかるタイル。角と中心の9点のどれかが中にあれば取る(境目の取りこぼしは隣の県でも取るので問題ない)"""
    out: set[tuple[int, int]] = set()
    for ring in rings_of(geom):
        lons = [p[0] for p in ring]
        lats = [p[1] for p in ring]
        if bbox and (max(lons) < bbox[0] or min(lons) > bbox[2] or max(lats) < bbox[1] or min(lats) > bbox[3]):
            continue
        x0, x1 = int(lon2x(min(lons))), int(lon2x(max(lons)))
        y0, y1 = int(lat2y(max(lats))), int(lat2y(min(lats)))
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                for fx in (0.0, 0.5, 1.0):
                    for fy in (0.0, 0.5, 1.0):
                        if inside((x2lon(x + fx), y2lat(y + fy)), ring):
                            out.add((x, y))
                            break
                    else:
                        continue
                    break
    if bbox:
        out = {(x, y) for x, y in out
               if bbox[0] <= x2lon(x + 0.5) <= bbox[2] and bbox[1] <= y2lat(y + 0.5) <= bbox[3]}
    return sorted(out)


def tiles_near_data(geom: dict, paths: list[str], code: int, pad: int = 3) -> list[tuple[int, int]]:
    """今のデータ(国道・高速・都道府県道)の線の近く(pad 枚以内)で、その都道府県の形の中のタイル。
    県の形は島のまわりを広く含むので、形だけで選ぶと海のタイルが多すぎる(沖縄・東京の島など)"""
    near: set[tuple[int, int]] = set()
    for path in paths:
        d = json.load(open(path, encoding="utf-8"))
        for seg in d["segments"]:
            if seg.get("pref") not in (None, code):
                continue
            for lon, lat in seg["coords"]:
                x, y = int(lon2x(lon)), int(lat2y(lat))
                for dx in range(-pad, pad + 1):
                    for dy in range(-pad, pad + 1):
                        near.add((x + dx, y + dy))
    rings = rings_of(geom)
    boxes = [(min(p[0] for p in r), min(p[1] for p in r), max(p[0] for p in r), max(p[1] for p in r)) for r in rings]
    out = []
    for x, y in near:
        pt = (x2lon(x + 0.5), y2lat(y + 0.5))
        if any(b[0] <= pt[0] <= b[2] and b[1] <= pt[1] <= b[3] and inside(pt, r) for r, b in zip(rings, boxes)):
            out.append((x, y))
    return sorted(out)


def fetch(xy: tuple[int, int]) -> tuple[tuple[int, int], dict | None]:
    x, y = xy
    req = urllib.request.Request(URL.format(x=x, y=y), headers={"User-Agent": UA})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return xy, json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return xy, None
            time.sleep(2 ** attempt)
        except Exception:  # noqa: BLE001 通信の失敗はやり直す
            time.sleep(2 ** attempt)
    print(f"取得できませんでした: {x}/{y}", file=sys.stderr)
    return xy, None


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("prefectures", help="prefectures.json")
    ap.add_argument("--pref", type=int, nargs="+", required=True, help="都道府県コード(例: 13 14)")
    ap.add_argument("--out-dir", default=".")
    ap.add_argument("--bbox", type=lambda v: [float(t) for t in v.split(",")],
                    help="この範囲だけ取る: 西経度,南緯度,東経度,北緯度(東京都の島を外すときなど)")
    ap.add_argument("--near", nargs="+", help="このデータの線の近くのタイルだけ取る(routes.json expressways.json prefroads/NN.json など)")
    ap.add_argument("--workers", type=int, default=12)
    args = ap.parse_args()

    shapes = {f["properties"]["code"]: f for f in json.load(open(args.prefectures, encoding="utf-8"))["features"]}
    for code in args.pref:
        f = shapes[code]
        if args.near:
            paths = [p.replace("NN", f"{code:02d}") for p in args.near]
            tiles = tiles_near_data(f["geometry"], paths, code)
        else:
            tiles = tiles_for(f["geometry"], args.bbox)
        print(f"{f['properties']['name']}: タイル {len(tiles)} 枚", file=sys.stderr)
        props: list[dict] = []
        pidx: dict[str, int] = {}
        lines: list = []
        got = 0
        t0 = time.time()
        with ThreadPoolExecutor(args.workers) as ex:
            for i, (xy, gj) in enumerate(ex.map(fetch, tiles)):
                if (i + 1) % 2000 == 0:
                    print(f"  {i + 1}/{len(tiles)} {time.time() - t0:.0f}秒", file=sys.stderr)
                if not gj:
                    continue
                got += 1
                for feat in gj.get("features", []):
                    g = feat.get("geometry") or {}
                    if g.get("type") == "LineString":
                        parts = [g["coordinates"]]
                    elif g.get("type") == "MultiLineString":
                        parts = g["coordinates"]
                    else:
                        continue
                    pr = {k: (feat.get("properties") or {}).get(k) for k in KEEP}
                    key = json.dumps(pr, ensure_ascii=False, sort_keys=True)
                    if key not in pidx:
                        pidx[key] = len(props)
                        props.append(pr)
                    for c in parts:
                        if len(c) >= 2:
                            lines.append([pidx[key], [[round(p[0], 5), round(p[1], 5)] for p in c]])
        out = f"{args.out_dir}/gsi_{code:02d}.json.gz"
        with gzip.open(out, "wt", encoding="utf-8") as fp:
            json.dump({"pref": code, "source": "国土地理院 道路中心線(experimental_rdcl z16)",
                       "props": props, "lines": lines}, fp, ensure_ascii=False, separators=(",", ":"))
        print(f"  データのあるタイル {got} 枚・線 {len(lines)} 本・属性の組み合わせ {len(props)} → {out}", file=sys.stderr)
        if props:
            print("  属性の例: " + json.dumps(props[0], ensure_ascii=False), file=sys.stderr)


if __name__ == "__main__":
    main()
