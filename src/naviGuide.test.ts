import { describe, expect, it } from "vitest";
import { RoadGraph, dist, planNavi, type NaviPlan } from "./navi";
import { buildGuide, forkAngle, laneUse, simplify, turnAngle, turnWord } from "./naviGuide";
import type { LonLat, Segment } from "./types";

const seg = (id: string, routes: string[], coords: LonLat[]): Segment => ({
  id,
  routes,
  cats: ["main"],
  len: coords.slice(1).reduce((s, c, i) => s + dist(coords[i], c), 0),
  coords,
});
const ok = (r: ReturnType<typeof planNavi>): NaviPlan => {
  if ("error" in r) throw new Error(r.error);
  return r;
};
const name = (ref: string) => `国道${ref}号`;

describe("turnWord / turnAngle", () => {
  it("角度を言葉にする(右がプラス)", () => {
    expect(turnWord(5)).toBe("直進");
    expect(turnWord(-40)).toBe("斜め左");
    expect(turnWord(90)).toBe("右折");
    expect(turnWord(-170)).toBe("Uターン");
  });
  it("東へ進んでから北へ曲がると左に約90度", () => {
    const path: LonLat[] = [
      [140.0, 38.0],
      [140.01, 38.0],
      [140.01, 38.01],
    ];
    const acc = [0, dist(path[0], path[1]), dist(path[0], path[1]) + dist(path[1], path[2])];
    expect(turnAngle(path, acc, acc[1])).toBeCloseTo(-90, 0);
  });
});

describe("forkAngle", () => {
  const accOf = (path: LonLat[]) => path.reduce<number[]>((a, p, i) => (a.push(i ? a[i - 1] + dist(path[i - 1], p) : 0), a), []);
  it("左へ分かれてから右へ大きく回り込む出口(ループ)は、左方向", () => {
    // 北へ進み、左(西)へ分かれてから半径約40mで右回りに回り、本線の上を東へ越える
    const rLat = 0.00036;
    const rLon = 0.000457;
    const path: LonLat[] = [
      [140.0, 37.995],
      [140.0, 38.0],
      [139.99985, 38.0002],
    ];
    for (let t = 1; t <= 16; t++) {
      const a = Math.PI - (t / 16) * Math.PI * 1.5; // 左の端から上を通って右へ
      path.push([139.99985 + rLon + Math.cos(a) * rLon, 38.0002 + Math.sin(a) * rLat]);
    }
    const acc = accOf(path);
    // 先の向きの変わり方では右に見えてしまう
    expect(turnAngle(path, acc, acc[1], 100)).toBeGreaterThan(0);
    expect(forkAngle(path, acc, acc[1])).toBeLessThan(0);
  });
  it("右へまっすぐ分かれる道は右方向", () => {
    const path: LonLat[] = [
      [140.0, 37.995],
      [140.0, 38.0],
      [140.0003, 38.001],
      [140.0006, 38.002],
    ];
    expect(forkAngle(path, accOf(path), dist(path[0], path[1]))).toBeGreaterThan(3);
  });
});

describe("simplify", () => {
  it("まっすぐな点は間引き、残す点は残す", () => {
    const path: LonLat[] = Array.from({ length: 11 }, (_, i) => [140 + i * 0.001, 38] as LonLat);
    expect(simplify(path, 3, new Set())).toEqual([0, 10]);
    expect(simplify(path, 3, new Set([4]))).toEqual([0, 4, 10]);
  });
});

describe("buildGuide", () => {
  // 国道1号を東へ 2km → 交差点で国道2号へ左折して北へ 2km。1号は交差点の先へも続く
  const r1 = [seg("a1", ["1"], [[140.0, 38.0], [140.0228, 38.0]]), seg("a2", ["1"], [[140.0228, 38.0], [140.04, 38.0]])];
  const r2 = [seg("b1", ["2"], [[140.0228, 38.0], [140.0228, 38.018]])];
  // 国道3号: 同じ道のまま交差点で右折する(交差点の先へは別の国道4号が続く)
  const r3 = [seg("c1", ["3"], [[140.1, 38.0], [140.12, 38.0]]), seg("c2", ["3"], [[140.12, 38.0], [140.12, 37.98]])];
  const r4 = [seg("d1", ["4"], [[140.12, 38.0], [140.14, 38.0]])];

  it("道が変わる所で、曲がる向きと先の道を案内する。最後は目的地", () => {
    const plan = ok(planNavi(new RoadGraph([...r1, ...r2]), [{ lon: 140.0, lat: 38.0 }, { lon: 140.0228, lat: 38.018 }]));
    const g = buildGuide(plan, "テスト", name);
    expect(g.man.map((m) => [m.kind, m.text])).toEqual([
      ["road", "左折、国道2号"],
      ["arrive", "目的地"],
    ]);
    expect(g.man[0].at).toBeGreaterThan(1900);
    expect(g.man[0].at).toBeLessThan(2100);
    // 道筋は角の3点まで間引ける。案内の点は角
    expect(g.pts.length).toBe(6);
    expect(g.man[0].i).toBe(1);
    expect(g.roads.map((r) => r.name)).toEqual(["国道1号", "国道2号"]);
  });

  it("所要時間を渡すと、間引いた点ごとの秒数と全体の秒数を入れる", () => {
    const plan = ok(planNavi(new RoadGraph([...r1, ...r2]), [{ lon: 140.0, lat: 38.0 }, { lon: 140.0228, lat: 38.018 }]));
    const t = plan.acc.map((m) => m / 10);
    const g = buildGuide(plan, "テスト", name, t);
    expect(g.ts).toHaveLength(g.pts.length / 2);
    expect(g.ts![0]).toBe(0);
    expect(g.total).toBe(Math.round(plan.length / 10));
    expect(g.ts![g.ts!.length - 1]).toBe(g.total);
    expect(buildGuide(plan, "テスト", name).ts).toBeUndefined();
  });

  it("同じ道のまま交差点で曲がる所も案内する", () => {
    const plan = ok(planNavi(new RoadGraph([...r3, ...r4]), [{ lon: 140.1, lat: 38.0 }, { lon: 140.12, lat: 37.98 }]));
    expect(plan.junctions.length).toBeGreaterThan(0);
    const g = buildGuide(plan, "テスト", name);
    expect(g.man.map((m) => [m.kind, m.text])).toEqual([
      ["turn", "右折、国道3号"],
      ["arrive", "目的地"],
    ]);
  });

  it("交差点のないカーブは案内しない", () => {
    const curve = [seg("e1", ["5"], [[140.2, 38.0], [140.22, 38.0], [140.22, 38.02]])];
    const plan = ok(planNavi(new RoadGraph(curve), [{ lon: 140.2, lat: 38.0 }, { lon: 140.22, lat: 38.02 }]));
    const g = buildGuide(plan, "テスト", name);
    expect(g.man.map((m) => m.kind)).toEqual(["arrive"]);
  });

  it("交差点の手前の道に車線(turn:lanes)があれば、案内に車線と使える車線を付ける", () => {
    // a1 は交差点で終わる道(最後の区間)。東へ進むときは tl、西へ進むとき(交差点から離れる)は使わない
    const lanes1 = [{ ...r1[0], tl: "left|through|through;right", tlb: "left|through" }, r1[1]];
    const plan = ok(planNavi(new RoadGraph([...lanes1, ...r2]), [{ lon: 140.0, lat: 38.0 }, { lon: 140.0228, lat: 38.018 }]));
    const g = buildGuide(plan, "テスト", name);
    expect(g.man[0]).toMatchObject({ kind: "road", lanes: "left|through|through;right", use: [0] });
    expect(g.man[1].lanes).toBeUndefined();
  });

  it("車線のタグが交差点の手前の道の逆向き(tlb)だけなら付けない", () => {
    const lanes1 = [{ ...r1[0], tlb: "left|through" }, r1[1]];
    const plan = ok(planNavi(new RoadGraph([...lanes1, ...r2]), [{ lon: 140.0, lat: 38.0 }, { lon: 140.0228, lat: 38.018 }]));
    expect(buildGuide(plan, "テスト", name).man[0].lanes).toBeUndefined();
  });

  it("北から来て国道1号を西へ右折するとき、b1 の逆向き(tlb)の車線を使う", () => {
    const lanes2 = [{ ...r2[0], tlb: "left;through|right" }];
    const plan = ok(planNavi(new RoadGraph([...r1, ...lanes2]), [{ lon: 140.0228, lat: 38.018 }, { lon: 140.0, lat: 38.0 }]));
    const g = buildGuide(plan, "テスト", name);
    expect(g.man[0]).toMatchObject({ kind: "road", text: "右折、国道1号", lanes: "left;through|right", use: [1] });
  });
});

describe("小さな角度の分かれ道", () => {
  // 東から西へ進み、交差点 J でコース(国道1号)は左へ21度、ほかの道(国道2号)は右へ13度(こちらのほうがまっすぐ)
  const J: LonLat = [140.0, 38.0];
  const at = (deg: number, m: number): LonLat => [
    J[0] + (m * Math.sin((deg * Math.PI) / 180)) / (111320 * Math.cos((38 * Math.PI) / 180)),
    J[1] + (m * Math.cos((deg * Math.PI) / 180)) / 110950,
  ];
  const inSeg = seg("in", ["1"], [[140.01, 38.0], J]);
  const plan = (otherDeg: number) => {
    const a = seg("a", ["1"], [J, at(270 - 21, 800)]);
    const b = seg("b", ["2"], [J, at(otherDeg, 800)]);
    return ok(planNavi(new RoadGraph([inSeg, a, b]), [{ lon: 140.01, lat: 38.0 }, { lon: at(249, 800)[0], lat: at(249, 800)[1] }]));
  };
  it("ほかの道のほうがまっすぐなら、21度でも「左方向」と案内する", () => {
    const g = buildGuide(plan(270 + 13), "t", name);
    const m = g.man.find((x) => x.kind === "turn");
    expect(m?.text).toBe("左方向、国道1号");
    expect(m?.at).toBeGreaterThan(850);
    expect(m?.at).toBeLessThan(900);
  });
  it("ほかの道が大きく曲がる(右へ60度)なら、道なりなので案内しない", () => {
    const g = buildGuide(plan(270 + 60), "t", name);
    expect(g.man.filter((x) => x.kind === "turn")).toEqual([]);
  });
});

describe("ほぼまっすぐの分かれ道・データに無い道との交差点", () => {
  const J: LonLat = [140.0, 38.0];
  const at = (deg: number, m: number): LonLat => [
    J[0] + (m * Math.sin((deg * Math.PI) / 180)) / (111320 * Math.cos((38 * Math.PI) / 180)),
    J[1] + (m * Math.cos((deg * Math.PI) / 180)) / 110950,
  ];
  const inSeg = seg("in", ["1"], [[140.01, 38.0], J]);
  const run = (own: number, others: number[], topology?: { links: number[][]; bends?: number[][] }) => {
    const segs = [inSeg, seg("a", ["1"], [J, at(own, 800)]), ...others.map((d, k) => seg(`b${k}`, ["1"], [J, at(d, 800)]))];
    const goal = at(own, 800);
    const plan = ok(planNavi(new RoadGraph(segs, { topology }), [{ lon: 140.01, lat: 38.0 }, { lon: goal[0], lat: goal[1] }]));
    return buildGuide(plan, "t", name).man.filter((x) => x.kind === "turn").map((x) => x.text);
  };
  it("本線がまっすぐで、コースが左へ6度だけ分かれる(バイパスの出口)", () => {
    expect(run(264, [270])).toEqual(["左方向、国道1号"]);
  });
  it("コースがまっすぐで、側道が左へ5度で分かれるなら、本線側(右)を言う", () => {
    expect(run(270, [265])).toEqual(["右方向、国道1号"]);
  });
  it("両側に分かれる所は、左右を言わない", () => {
    expect(run(270, [264, 276])).toEqual([]);
  });
  it("データに無い道がまっすぐ続く交差点(bends)で曲がるとき、左折と言う。印が無ければ言えない", () => {
    expect(run(180, [], { links: [], bends: [[...J, 270]] })).toEqual(["左折、国道1号"]);
    // 交わる道がまっすぐ続いていない(カーブの途中の脇道)なら言わない
    expect(run(180, [], { links: [], bends: [[...J, 0]] })).toEqual([]);
    expect(run(180, [], { links: [] })).toEqual([]);
  });
});

describe("laneUse", () => {
  it("曲がる向きに合う車線。無ければ近い向き", () => {
    expect(laneUse("left|through|through;right", "turn", -90)).toEqual([0]);
    expect(laneUse("left|through|through;right", "turn", 10)).toEqual([1, 2]);
    expect(laneUse("left|through|through;right", "turn", 90)).toEqual([2]);
    expect(laneUse("left|slight_right", "turn", 90)).toEqual([1]);
    expect(laneUse("left||", "road", 0)).toEqual([1, 2]);
    expect(laneUse("through|through|slight_right", "exitExp", 8)).toEqual([2]);
    expect(laneUse("left|left", "turn", 90)).toEqual([]);
  });
});
