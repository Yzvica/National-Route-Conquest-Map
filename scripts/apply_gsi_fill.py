#!/usr/bin/env python3
"""地理院との突き合わせ(「地理院の道路中心線を取得」の「確かめる」)で見つけた都道府県道の抜けを、作り直したデータに足す。

fill_NN.json(番号が確かな抜け: key と add)と gap_NN.json(路線の途中の切れ目: ok と coords)を読み、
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
from gsi_gap_fill import add_segments  # noqa: E402

NEAR = 20.0


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", type=Path, required=True, help="fill_NN.json / gap_NN.json のあるフォルダ")
    ap.add_argument("--prefroads-dir", type=Path, required=True)
    ap.add_argument("--routes", required=True)
    ap.add_argument("--expressways", required=True)
    args = ap.parse_args()

    others = []
    for path in (args.routes, args.expressways):
        others += [s["coords"] for s in json.load(open(path, encoding="utf-8"))["segments"]]
    total = 0.0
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
        if not pieces:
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
        keep = []
        for k, c in pieces:
            if k not in pdata["routes"] or len(c) < 2:
                continue
            tot = new = 0.0
            for pt, L in samples(c, kx, ky):
                tot += L
                if not ours.near(pt, NEAR):
                    new += L
            if tot and new / tot >= 0.7:
                keep.append((k, c))
        if keep:
            before = sum(s["len"] * (0.5 if "pair" in s else 1) for s in pdata["segments"]) / 1000
            add_segments(args.prefroads_dir, pdata, code, keep)
            after = sum(s["len"] * (0.5 if "pair" in s else 1) for s in pdata["segments"]) / 1000
            total += after - before
    print(f"地理院との突き合わせで足した都道府県道: 計 {total:.1f}km", file=sys.stderr)


if __name__ == "__main__":
    main()
