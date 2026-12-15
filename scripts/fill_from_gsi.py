#!/usr/bin/env python3
"""地理院の道路中心線で「都道府県道」なのに、OSM から作った都道府県道のデータに無い道を補う。

地理院の道路中心線には路線番号が無いので、線の形は OSM の道(way)を使い、番号は次の順で決める:
  1. その OSM の道の ref(数字)や名前(「神奈川県道22号」など)
  2. 抜けている部分の両端が、同じ路線の区間につながっている(途中が抜けている)
どちらでも決まらないものは補わず、一覧(--report)に「番号不明」として出す。

  python3 scripts/fill_from_gsi.py --gsi gsi_14.json.gz --osm hw14.osm.pbf --prefectures prefectures.json \
      --routes routes.json --expressways expressways.json --prefroads-dir prefroads [--report fill_14.json] [--write]

  python3 scripts/fill_from_gsi.py --bbox prefectures.json 14   # その都道府県の範囲を出すだけ

--write を付けると prefroads/NN.json に区間を足し、index.json の延長・格子を直す。
足した区間は id が "g<way>-<n>"、"src": "gsi" が付く。
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_routes import SEGMENT_LENGTH, SIMPLIFY_METERS, dist, find_pairs, rnd, simplify, split_line  # noqa: E402
from compare_gsi import Index, gsi_kind, samples, to_xy  # noqa: E402
from fetch_gsi_roads import inside, rings_of  # noqa: E402

# 車が通る道だけ(登山道・歩道は点線県道なので補わない)
CAR_HIGHWAYS = {"primary", "secondary", "tertiary", "unclassified", "residential", "living_street",
                "service", "track"}
# 両端のつながりだけで番号を決めてよい道の種類(林道・私道は、番号の ref が付いているときだけ)
ENDS_HIGHWAYS = {"primary", "secondary", "tertiary", "unclassified", "residential"}
# 都道府県道のデータ(build_pref_roads.py)でも数えない種類。地理院で県道でも補わない(林道・通行止めの区間など)
NOT_COUNTED_HIGHWAYS = {"track", "service"}
CLOSED_NAME = re.compile(r"交通不能|通行不能|使用停止|通行止|閉鎖")
# 名前に「旧」が付く道(旧道)は、地理院ではまだ県道でも、新しい道ができて外れていることが多いので補わない
OLD_NAME = re.compile(r"旧")
NEAR_SAME_REF = 3000.0  # m。OSM の番号と同じ番号の路線がこの距離内にあれば、その都道府県の路線とみなす
NEAR_GSI = 15.0    # m。OSM の道がこの距離内で地理院の県道に沿っていれば、同じ道とみなす
NEAR_OURS = 25.0   # m。こちらのデータ(国道・高速・県道)がこの距離内にあれば、抜けていない
MIN_PIECE = 40.0   # m。これより短い抜けは補わない(交差点のずれなど)
END_TOUCH = 30.0   # m。抜けの端がこの距離内でこちらの県道の区間に触れていれば、つながっているとみなす
PREFS = ["北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県", "茨城県", "栃木県", "群馬県",
         "埼玉県", "千葉県", "東京都", "神奈川県", "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県",
         "岐阜県", "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県", "奈良県", "和歌山県",
         "鳥取県", "島根県", "岡山県", "広島県", "山口県", "徳島県", "香川県", "愛媛県", "高知県", "福岡県",
         "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県"]
ROAD_NAME = re.compile(r"(?:(\S{1,3}?)(都|道|府|県))道(\d+)号")
NUMERIC_REF = re.compile(r"^\d{1,3}$")
MUNICIPAL_NAME = re.compile(r"(市|町|村|区)道(?!路)")


def read_osm(path: str):
    import osmium  # Actions でだけ入れる

    class H(osmium.SimpleHandler):
        def __init__(self):
            super().__init__()
            self.ways = []

        def way(self, w):
            hw = w.tags.get("highway")
            if hw not in CAR_HIGHWAYS or w.tags.get("area") == "yes":
                return
            coords = [(n.lon, n.lat) for n in w.nodes if n.location.valid()]
            if len(coords) < 2:
                return
            self.ways.append({"id": w.id, "hw": hw, "coords": coords, "ref": w.tags.get("ref", ""),
                              "name": w.tags.get("name", ""), "oneway": w.tags.get("oneway") in ("yes", "1", "-1"),
                              "tunnel": w.tags.get("tunnel") not in (None, "no")})

    h = H()
    h.apply_file(path, locations=True, idx="flex_mem")
    return h.ways


def pref_bbox(prefectures: str, code: int) -> str:
    """都道府県の範囲(西,南,東,北)"""
    f = next(f for f in json.load(open(prefectures, encoding="utf-8"))["features"] if f["properties"]["code"] == code)
    pts = [p for r in rings_of(f["geometry"]) for p in r]
    return ",".join(f"{v:.4f}" for v in (min(p[0] for p in pts) - 0.02, min(p[1] for p in pts) - 0.02,
                                         max(p[0] for p in pts) + 0.02, max(p[1] for p in pts) + 0.02))


def main() -> None:
    if len(sys.argv) == 4 and sys.argv[1] == "--bbox":
        print(pref_bbox(sys.argv[2], int(sys.argv[3])))
        return
    ap = argparse.ArgumentParser()
    ap.add_argument("--gsi", required=True)
    ap.add_argument("--osm", required=True, help="その都道府県の範囲の highway の道を含む .osm.pbf")
    ap.add_argument("--prefectures", required=True)
    ap.add_argument("--routes", required=True)
    ap.add_argument("--expressways", required=True)
    ap.add_argument("--prefroads-dir", required=True, type=Path)
    ap.add_argument("--report", help="抜けの一覧(補ったもの・番号不明)を JSON で書く")
    ap.add_argument("--write", action="store_true", help="prefroads/NN.json に補った区間を足す")
    args = ap.parse_args()

    g = json.load(gzip.open(args.gsi, "rt", encoding="utf-8"))
    code = g["pref"]
    kx, ky = to_xy(g["lines"][0][1][0][1])
    shape = next(f for f in json.load(open(args.prefectures, encoding="utf-8"))["features"]
                 if f["properties"]["code"] == code)
    rings = rings_of(shape["geometry"])

    def in_pref(p) -> bool:
        return any(inside(p, r) for r in rings)

    # 地理院の都道府県道の線
    gp = Index(kx, ky)
    for pi, c in g["lines"]:
        if gsi_kind(g["props"][pi]) == "P":
            gp.add(c, pi)

    # こちらのデータ
    pref_path = args.prefroads_dir / f"{code:02d}.json"
    pdata = json.load(open(pref_path, encoding="utf-8"))
    ours = Index(kx, ky)
    ourp = Index(kx, ky)
    ourp_all = list(pdata["segments"])
    for path in (args.routes, args.expressways):
        for s in json.load(open(path, encoding="utf-8"))["segments"]:
            ours.add(s["coords"], s["id"])
    cat_of: dict[str, Counter] = defaultdict(Counter)
    for s in pdata["segments"]:
        ours.add(s["coords"], s["id"])
        ourp.add(s["coords"], s)
        for k in s["routes"]:
            cat_of[k][s["cats"][0]] += s["len"]
    # 隣の都道府県の県道も(境目の路線をつなぐため)
    for f in args.prefroads_dir.glob("[0-9][0-9].json"):
        if f.name != pref_path.name:
            for s in json.load(open(f, encoding="utf-8"))["segments"]:
                c = s["coords"]
                if abs(c[0][0] - g["lines"][0][1][0][0]) < 2 and abs(c[0][1] - g["lines"][0][1][0][1]) < 2:
                    ours.add(c, s["id"])
                    ourp.add(c, s)
                    ourp_all.append(s)

    # OSM の道のうち、地理院の県道に沿っていて、こちらのデータに無い部分を切り出す
    ways = read_osm(args.osm)
    pieces = []  # {"w": way, "coords": [...]}
    for w in ways:
        c = w["coords"]
        flags = []
        for a, b in zip(c, c[1:]):
            pts = list(samples([a, b], kx, ky))
            if not pts:
                flags.append(False)
                continue
            hit = sum(L for p, L in pts if gp.near(p, NEAR_GSI) and not ours.near(p, NEAR_OURS))
            flags.append(hit >= 0.6 * sum(L for _, L in pts))
        run = []
        for i, f in enumerate(flags):
            if f:
                run = run or [c[i]]
                run.append(c[i + 1])
            elif run:
                pieces.append({"w": w, "coords": run})
                run = []
        if run:
            pieces.append({"w": w, "coords": run})
    pieces = [p for p in pieces if sum(dist(a, b) for a, b in zip(p["coords"], p["coords"][1:])) >= MIN_PIECE
              and in_pref(p["coords"][len(p["coords"]) // 2])]

    # 端がつながる切れ端をまとめる
    par = list(range(len(pieces)))

    def find(i):
        while par[i] != i:
            par[i] = par[par[i]]
            i = par[i]
        return i

    grid = defaultdict(list)
    for i, p in enumerate(pieces):
        for e in (p["coords"][0], p["coords"][-1]):
            k = (round(e[0], 5), round(e[1], 5))
            for j in grid[k]:
                par[find(i)] = find(j)
            grid[k].append(i)
    groups = defaultdict(list)
    for i in range(len(pieces)):
        groups[find(i)].append(pieces[i])

    known = set(pdata["routes"])
    # 番号ごとの区間の場所(隣の県の同じ番号の路線と見分けるため)
    by_ref: dict[str, list] = defaultdict(list)
    for s in ourp_all:
        for k in s["routes"]:
            by_ref[k.split("-")[1]].append((k, s["coords"][len(s["coords"]) // 2]))

    def ref_key(ref: str, near_pt) -> tuple[str | None, str]:
        """OSM の番号 ref を路線キーにする。近くに同じ番号の路線があればそれ、無ければこの都道府県の番号(今のデータにあるときだけ)"""
        best, best_d = None, NEAR_SAME_REF
        for k, m in by_ref.get(ref, ()):
            d = dist(near_pt, m)
            if d < best_d:
                best, best_d = k, d
        if best:
            return best, "osm"
        k = f"{code}-{ref}"
        return (k, "osm") if k in known else (None, f"一覧に無い番号 {k}")

    results = []
    for grp in groups.values():
        length = sum(dist(a, b) for p in grp for a, b in zip(p["coords"], p["coords"][1:]))
        names = " ".join(p["w"]["name"] for p in grp)
        skip = ("旧道" if OLD_NAME.search(names) else
                "通行できない区間" if CLOSED_NAME.search(names) else
                "林道・私道など" if all(p["w"]["hw"] in NOT_COUNTED_HIGHWAYS for p in grp) else None)
        if skip:
            w0 = max(grp, key=lambda p: len(p["coords"]))["w"]
            results.append({"key": None, "how": None, "why": skip, "len": round(length),
                            "at": [round(grp[0]["coords"][0][1], 5), round(grp[0]["coords"][0][0], 5)], "touch": {},
                            "pieces": grp, "way": w0["id"],
                            "osm": sorted({f"{p['w']['hw']}:{p['w']['name'] or '-'}:{p['w']['ref'] or '-'}" for p in grp})[:6]})
            continue
        # 1. OSM の ref・名前
        votes = Counter()
        for p in grp:
            w = p["w"]
            L = sum(dist(a, b) for a, b in zip(p["coords"], p["coords"][1:]))
            if MUNICIPAL_NAME.search(w["name"]):
                continue
            m = ROAD_NAME.search(w["name"])
            if m and (not m.group(1) or PREFS[code - 1].startswith(m.group(1))):
                votes[str(int(m.group(3)))] += L
            for r in w["ref"].split(";"):
                if NUMERIC_REF.match(r.strip()):
                    votes[str(int(r))] += L
        how = None
        key = None
        why = ""
        if votes:
            mid_pt = grp[0]["coords"][len(grp[0]["coords"]) // 2]
            key, why = ref_key(votes.most_common(1)[0][0], mid_pt)
            how = "osm" if key else None
        # 2. 両端が同じ路線につながる
        ends = Counter()
        for p in grp:
            for e in (p["coords"][0], p["coords"][-1]):
                ks = set()
                for _, s in ourp.near(e, END_TOUCH):
                    ks.update(s["routes"])
                for k in ks:
                    ends[k] += 1
        if key and int(key.split("-")[0]) != code:
            key, how, why = None, None, f"隣の都道府県の路線 {key}"
        if not key and not why and all(p["w"]["hw"] in ENDS_HIGHWAYS for p in grp):
            two = [k for k, n in ends.items() if n >= 2]
            if len(two) == 1:
                key, how = two[0], "ends"
        if not key and not why:
            why = "番号の手がかりなし"
        w0 = max(grp, key=lambda p: len(p["coords"]))["w"]
        results.append({"key": key, "how": how, "why": why, "len": round(length), "at": [round(grp[0]["coords"][0][1], 5),
                        round(grp[0]["coords"][0][0], 5)], "touch": dict(ends), "pieces": grp,
                        "osm": sorted({f"{p['w']['hw']}:{p['w']['name'] or '-'}:{p['w']['ref'] or '-'}" for p in grp})[:6],
                        "way": w0["id"]})

    results.sort(key=lambda r: -r["len"])
    added = [r for r in results if r["key"]]
    unknown = [r for r in results if not r["key"]]
    km = lambda rs: sum(r["len"] for r in rs) / 1000  # noqa: E731
    print(f"== {PREFS[code - 1]}: 地理院の県道でこちらに無い OSM の道 {len(results)} か所 {km(results):.1f}km", file=sys.stderr)
    print(f"  番号がわかった {len(added)} か所 {km(added):.1f}km(OSM の番号 {km([r for r in added if r['how'] == 'osm']):.1f}km"
          f" / 両端のつながり {km([r for r in added if r['how'] == 'ends']):.1f}km)"
          f"・うち今のデータに無い路線 {sorted({r['key'] for r in added if r['key'] not in known})}", file=sys.stderr)
    why = defaultdict(list)
    for r in unknown:
        why[r["why"].split(" ")[0]].append(r)
    print(f"  補わない {len(unknown)} か所 {km(unknown):.1f}km: " +
          ", ".join(f"{k} {km(v):.1f}km" for k, v in sorted(why.items(), key=lambda t: -km(t[1]))), file=sys.stderr)
    for r in results[:80]:
        print(f"    {r['key'] or r['why']:8s} {r['how'] or '':4s} {r['len']:5d}m @ {r['at'][0]},{r['at'][1]} "
              f"w{r['way']} {' | '.join(r['osm'])} 端: {r['touch']}", file=sys.stderr)

    if args.report:
        json.dump([{k: v for k, v in r.items() if k != "pieces"} |
                   {"coords": [[rnd(c) for c in p["coords"]] for p in r["pieces"]],
                    # 足す線(林道・通行できない道を除いたもの)。apply_gsi_fill.py がデータ更新のときに使う
                    "add": [[rnd(c) for c in p["coords"]] for p in r["pieces"]
                            if r["key"] and p["w"]["hw"] not in NOT_COUNTED_HIGHWAYS
                            and not CLOSED_NAME.search(p["w"]["name"])]} for r in results],
                  open(args.report, "w", encoding="utf-8"), ensure_ascii=False)

    if not args.write or not added:
        return
    segs, raw, oneway = [], {}, set()
    used = Counter()
    for r in added:
        k = r["key"]
        cat = cat_of[k].most_common(1)[0][0] if cat_of[k] else None
        for p in r["pieces"]:
            w = p["w"]
            if w["hw"] in NOT_COUNTED_HIGHWAYS or CLOSED_NAME.search(w["name"]):
                continue
            for piece in split_line(p["coords"], SEGMENT_LENGTH):
                sid = f"g{w['id']}-{used[w['id']]}"
                used[w["id"]] += 1
                length = round(sum(dist(piece[j - 1], piece[j]) for j in range(1, len(piece))), 1)
                c0 = cat or ("major" if w["hw"] in ("trunk", "primary") else "general")
                s = {"id": sid, "routes": [k], "len": length, "coords": [rnd(q) for q in simplify(piece, SIMPLIFY_METERS)],
                     "cats": [c0], "pref": code, "src": "gsi"}
                if w["name"] and not ROAD_NAME.search(w["name"]) and not MUNICIPAL_NAME.search(w["name"]):
                    s["name"] = w["name"]
                segs.append(s)
                raw[sid] = piece
                if w["oneway"]:
                    oneway.add(sid)
        if k not in pdata["routes"]:
            pdata["routes"][k] = {"name": f"{PREFS[code - 1]}道{k.split('-')[1]}号"}
    find_pairs(segs, raw, oneway)
    pdata["segments"].extend(segs)
    pdata["routes"] = dict(sorted(pdata["routes"].items(), key=lambda kv: int(kv[0].split("-")[1])))
    body = json.dumps(pdata, ensure_ascii=False, separators=(",", ":"))
    pref_path.write_text(body)
    idx_path = args.prefroads_dir / "index.json"
    idx = json.load(open(idx_path, encoding="utf-8"))
    from build_pref_roads import cells_of  # noqa: E402  shapely が要るのでここで
    e = idx["prefs"][str(code)]
    e["routes"] = len(pdata["routes"])
    e["km"] = round(sum(s["len"] * (0.5 if "pair" in s else 1) for s in pdata["segments"]) / 1000, 1)
    e["bytes"] = len(body.encode())
    e["cells"] = cells_of(pdata["segments"])
    idx_path.write_text(json.dumps(idx, ensure_ascii=False, separators=(",", ":")))
    print(f"  {len(segs)} 区間を足しました → {pref_path}(計 {e['km']}km)", file=sys.stderr)


if __name__ == "__main__":
    main()
