#!/usr/bin/env python3
"""地理院との突き合わせ(「地理院の道路中心線を取得」の「確かめる」)で見つけた都道府県道の抜けを、作り直したデータに足す。

fill_NN.json(番号が確かな抜け: key と add、県道の旧道: old と add_old)・gap_NN.json(路線の途中の切れ目: ok と coords)・
old_NN.json(国道の旧道: old と add_old。routes.json に種別 "old" で足す)を読み、
今のデータに同じ番号の路線があり、その線がまだデータに無い(7割以上が国道・高速・都道府県道から20m以上離れている)ものだけ足す。
OSM が直って今のデータに入った所は足さない。全国でも数分で終わる(経路探しなどの重い処理は取得の側で済ませてある)。

  python3 scripts/apply_gsi_fill.py --dir gsi --prefroads-dir prefroads --routes routes.json --expressways expressways.json
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from compare_gsi import Index, samples, to_xy  # noqa: E402
from gsi_gap_fill import add_segments, stable_id  # noqa: E402

NEAR = 20.0


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", type=Path, required=True, help="fill_NN.json / gap_NN.json のあるフォルダ")
    ap.add_argument("--prefroads-dir", type=Path, required=True)
    ap.add_argument("--routes", required=True)
    ap.add_argument("--expressways", required=True)
    ap.add_argument("--write-routes", action="store_true", help="国道の旧道(old_NN.json)を routes.json に足す")
    args = ap.parse_args()

    rdata = json.load(open(args.routes, encoding="utf-8"))
    others = [s["coords"] for s in rdata["segments"]]
    others += [s["coords"] for s in json.load(open(args.expressways, encoding="utf-8"))["segments"]]
    total = 0.0
    old_total = 0.0
    for pf in sorted(args.prefroads_dir.glob("[0-9][0-9].json")):
        code = int(pf.stem)
        nn = f"{code:02d}"
        pieces = []
        f = args.dir / f"fill_{nn}.json"
        g = args.dir / f"gap_{nn}.json"
        if f.exists():
            pieces += [(r["key"], c) for r in json.load(open(f, encoding="utf-8")) if r.get("key") for c in r.get("add", [])]
        if g.exists():
            pieces += [(o["key"], c) for o in json.load(open(g, encoding="utf-8")) if o.get("ok") for c in o["coords"]]
        olds = []
        if f.exists():
            olds = [(r["old"], c) for r in json.load(open(f, encoding="utf-8")) if r.get("old") for c in r.get("add_old", [])]
        if not pieces and not olds:
            continue
        pdata = json.load(open(pf, encoding="utf-8"))
        lat0 = pdata["segments"][0]["coords"][0][1]
        kx, ky = to_xy(lat0)
        ours = Index(kx, ky)
        for s in pdata["segments"]:
            ours.add(s["coords"], 1)
        for c in others:
            if abs(c[0][1] - lat0) < 3:
                ours.add(c, 1)
        def fresh(items):
            out = []
            for k, c in items:
                if k not in pdata["routes"] or len(c) < 2:
                    continue
                tot = new = 0.0
                for pt, L in samples(c, kx, ky):
                    tot += L
                    if not ours.near(pt, NEAR):
                        new += L
                if tot and new / tot >= 0.7:
                    out.append((k, c))
                    ours.add(c, 1)
            return out

        keep = fresh(pieces)
        if keep:
            before = sum(s["len"] * (0.5 if "pair" in s else 1) for s in pdata["segments"]) / 1000
            add_segments(args.prefroads_dir, pdata, code, keep)
            after = sum(s["len"] * (0.5 if "pair" in s else 1) for s in pdata["segments"]) / 1000
            total += after - before
        keep = fresh(olds)
        if keep:
            n0 = len(pdata["segments"])
            add_segments(args.prefroads_dir, pdata, code, keep, cats=["old"], prefix="o")
            old_total += sum(s["len"] for s in pdata["segments"][n0:]) / 1000
    print(f"地理院との突き合わせで足した都道府県道: 計 {total:.1f}km・県道の旧道(別枠) {old_total:.1f}km", file=sys.stderr)
    if args.write_routes:
        add_national_old(args, rdata, others)


def add_national_old(args, rdata: dict, others: list) -> None:
    """国道の旧道(old_NN.json)を routes.json に種別 "old" で足す。もう入っている線は足さない"""
    from build_routes import SEGMENT_LENGTH, SIMPLIFY_METERS, dist, rnd, simplify, split_line

    known = {k for s in rdata["segments"] for k in s["routes"]}
    # 都道府県道の線(一度だけ読む。県ごとに全部読み直すと全国で何十分もかかる)
    pref_lines = [s["coords"] for pf in sorted(args.prefroads_dir.glob("[0-9][0-9].json"))
                  for s in json.load(open(pf, encoding="utf-8"))["segments"]]
    added = 0.0
    n = 0
    for f in sorted(args.dir.glob("old_[0-9][0-9].json")):
        code = int(f.stem.split("_")[1])
        items = [(r["old"], c) for r in json.load(open(f, encoding="utf-8")) if r.get("old") for c in r.get("add_old", [])]
        if not items:
            continue
        kx, ky = to_xy(items[0][1][0][1])
        ours = Index(kx, ky)
        lat0 = items[0][1][0][1]
        for c in others:
            if abs(c[0][1] - lat0) < 3:
                ours.add(c, 1)
        for c in pref_lines:
            if abs(c[0][1] - lat0) < 3:
                ours.add(c, 1)
        for i, (k, c) in enumerate(items):
            if k not in known or len(c) < 2:
                continue
            tot = new = 0.0
            for pt, L in samples(c, kx, ky):
                tot += L
                if not ours.near(pt, NEAR):
                    new += L
            if not tot or new / tot < 0.7:
                continue
            ours.add(c, 1)
            for j, piece in enumerate(split_line([tuple(p) for p in c], SEGMENT_LENGTH)):
                length = round(sum(dist(piece[x - 1], piece[x]) for x in range(1, len(piece))), 1)
                rdata["segments"].append({"id": f"o{stable_id(k, c)}-{j}", "routes": [k], "cats": ["old"], "len": length,
                                          "coords": [rnd(p) for p in simplify(piece, SIMPLIFY_METERS)],
                                          "pref": code, "src": "gsi"})
                added += length
                n += 1
    Path(args.routes).write_text(json.dumps(rdata, ensure_ascii=False, separators=(",", ":")))
    print(f"国道の旧道(地理院で国道・今は国道でない道) {n} 区間 {added / 1000:.1f}km を足しました → {args.routes}", file=sys.stderr)


if __name__ == "__main__":
    main()
