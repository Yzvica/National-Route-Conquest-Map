import { describe, expect, it } from "vitest";
import { EXP_PREFIX, FREE_REF, FRESH_BONUS, PREF_WEIGHT, RoadGraph, avoidTollWeight, freshWeight, roadKey, type RoadInfo, roadWeight, compareRef, dist, googleMapsUrl, linksText, planNavi, segmentsIn, tollsOnPath, type NaviPlan } from "./navi";
import type { LonLat, Segment } from "./types";

// 緯度38度付近で、経度 0.001 度 ≒ 88m、緯度 0.001 度 ≒ 111m
const seg = (id: string, routes: string[], coords: LonLat[], extra: Partial<Segment> = {}): Segment => ({
  id,
  routes,
  cats: ["main"],
  len: coords.slice(1).reduce((s, c, i) => s + dist(coords[i], c), 0),
  coords,
  ...extra,
});
/** a から b までのまっすぐな道を、長さ約 1km の区間に分けて作る */
function straight(prefix: string, routes: string[], a: LonLat, b: LonLat, extra: Partial<Segment> = {}): Segment[] {
  const n = Math.max(1, Math.round(dist(a, b) / 1000));
  const out: Segment[] = [];
  for (let k = 0; k < n; k++) {
    const p = (t: number): LonLat => [a[0] + ((b[0] - a[0]) * t) / n, a[1] + ((b[1] - a[1]) * t) / n];
    out.push(seg(`${prefix}-${k}`, routes, [p(k), p(k + 1)], extra));
  }
  return out;
}
const ok = (r: ReturnType<typeof planNavi>): NaviPlan => {
  if ("error" in r) throw new Error(r.error);
  return r;
};

describe("planNavi", () => {
  // 国道1号(東へ 10km)と、立体交差で点を共有しない国道2号(北へ 10km、交点の 50m 横を通る)
  const r1 = straight("a", ["1"], [140.0, 38.0], [140.114, 38.0]);
  const r2 = straight("b", ["2"], [140.0574, 38.0005], [140.0574, 38.09]);

  it("点を共有しない国道どうしも近ければつないで、乗り換えの少し先に経由地を置く", () => {
    const plan = ok(planNavi(new RoadGraph([...r1, ...r2]), [{ lon: 140.0, lat: 38.0 }, { lon: 140.0574, lat: 38.09 }]));
    expect(plan.routes).toEqual(["1", "2"]);
    // 1号を約5km東へ → 2号を約10km北へ
    expect(plan.length / 1000).toBeGreaterThan(14.5);
    expect(plan.length / 1000).toBeLessThan(16);
    // 2号に入ってから 400m〜1.2km の間に経由地がある
    const turn = plan.waypoints.find((w) => w.routes.includes("2"))!;
    expect(turn.lat - 38.0005).toBeGreaterThan(0.0035);
    expect(turn.lat - 38.0005).toBeLessThan(0.0115);
    // 最後は到着地
    expect(plan.waypoints[plan.waypoints.length - 1]).toMatchObject({ lon: 140.0574, lat: 38.09 });
    // 所要時間のための辺の中身(区間とつなぎ)と、着く点
    expect(plan.edgeKinds).toHaveLength(plan.path.length - 1);
    expect(plan.edgeKinds.filter((e) => typeof e !== "string").length).toBeGreaterThan(plan.path.length / 2);
    expect(plan.edgeKinds).toContain("link");
    expect(plan.stops).toEqual([plan.path.length - 1]);
  });

  it("ほぼ平行に並ぶだけの別の道は、近くてもつながない(行き止まりの端はつなぐ)", () => {
    // 国道135号(東西 9km)と、その 78m 北を平行に走る県道(東西 11km)。途中に交わる所はない
    const kok = straight("k", ["135"], [140.0, 38.0], [140.1, 38.0]);
    const pref = straight("p", ["14-740"], [139.99, 38.0007], [140.11, 38.0007]);
    const plan = ok(planNavi(new RoadGraph([...kok, ...pref]), [{ lon: 140.05, lat: 38.0 }, { lon: 140.03, lat: 38.0007 }]));
    // 真横に移るのではなく、135号の端(行き止まり)まで行ってから県道に移る
    expect(plan.length).toBeGreaterThan(5000);
  });

  describe("交わる所が点を共有しているデータ(topology)", () => {
    // 国道1号(東西)と、交点 (140.0523, 38.0) で 1号をくぐる県道142号(南北)。1号のもう少し東 (140.08) には、点を共有する交差点で県道150号
    const kok = straight("k", ["1"], [140.0, 38.0], [140.1, 38.0]);
    const under = straight("u", ["22-142"], [140.0523, 37.99], [140.0523, 38.01]);
    const cross = [seg("c-0", ["22-150"], [[140.08, 37.99], [140.08, 38.0]]), seg("c-1", ["22-150"], [[140.08, 38.0], [140.08, 38.01]])];
    const kokAt = (x: number) => kok.map((s) => (s.coords[0][0] < x && s.coords[1][0] > x ? { ...s, coords: [s.coords[0], [x, 38.0] as LonLat, s.coords[1]] } : s));
    const from = { lon: 140.0, lat: 38.0 };
    const to = { lon: 140.0523, lat: 38.01 };

    it("立体交差(点を共有しない)では曲がらない", () => {
      // 前のやり方では交点でそのまま曲がる
      const old = ok(planNavi(new RoadGraph([...kok, ...under]), [from, to]));
      expect(old.length).toBeLessThan(7000);
      // 1号の端からも県道の端からも遠いので、道筋が作れない(つながっていない)
      expect(planNavi(new RoadGraph([...kok, ...under], { topology: { links: [] } }), [from, to])).toHaveProperty("error");
    });

    it("点を共有する交差点では曲がれる", () => {
      const plan = ok(planNavi(new RoadGraph([...kokAt(140.08), ...cross], { topology: { links: [] } }), [from, { lon: 140.08, lat: 38.01 }]));
      expect(plan.routes).toEqual(["1", "22-150"]);
      expect(plan.length).toBeLessThan(10500);
    });

    it("ランプ(links)でつながっていれば、ランプを通って乗り換える", () => {
      // 1号の (140.045, 38.0) から県道142号の (140.0523, 38.003) へのランプ
      const segs = [...kokAt(140.045), ...under.map((s) => (s.coords[0][1] < 38.003 && s.coords[1][1] > 38.003 ? { ...s, coords: [s.coords[0], [140.0523, 38.003] as LonLat, s.coords[1]] } : s))];
      const plan = ok(planNavi(new RoadGraph(segs, { topology: { links: [[140.045, 38.0, 140.0523, 38.003, 700]] } }), [from, to]));
      expect(plan.routes).toEqual(["1", "22-142"]);
      expect(plan.length).toBeLessThan(7000);
    });

    it("ランプの途中の点があれば、その形のとおりに通る(途中の点では、ほかの道とつながない)", () => {
      const segs = [...kokAt(140.045), ...under.map((s) => (s.coords[0][1] < 38.003 && s.coords[1][1] > 38.003 ? { ...s, coords: [s.coords[0], [140.0523, 38.003] as LonLat, s.coords[1]] } : s))];
      const plan = ok(planNavi(new RoadGraph(segs, { topology: { links: [[140.045, 38.0, 140.0523, 38.003, 760, 140.048, 38.0024]] }, free: true }), [from, to]));
      expect(plan.routes).toEqual(["1", "22-142"]);
      expect(plan.path).toContainEqual([140.048, 38.0024]);
      expect(plan.freeSpans).toEqual([]);
    });

    it("行き止まりの端は、近くの道につなぐ(データの切れ目)", () => {
      // 県道の南の端が、1号の 40m 北で途切れている
      const stub = straight("s", ["22-160"], [140.02, 38.00036], [140.02, 38.01]);
      const plan = ok(planNavi(new RoadGraph([...kok, ...stub], { topology: { links: [] } }), [from, { lon: 140.02, lat: 38.01 }]));
      expect(plan.routes).toEqual(["1", "22-160"]);
    });
  });

  it("まっすぐな道では経由地を間隔の上限ごと、曲がりくねった道では細かく置く", () => {
    const flat = ok(planNavi(new RoadGraph(straight("s", ["4"], [140.0, 38.0], [140.4, 38.0])), [{ lon: 140.0, lat: 38.0 }, { lon: 140.4, lat: 38.0 }]));
    // 約35km を 7km ごと
    expect(flat.waypoints.length).toBeGreaterThanOrEqual(5);
    expect(flat.waypoints.length).toBeLessThanOrEqual(7);

    // ジグザグの道(南北に 2km ずつ振れながら東へ 20km)
    const zig: Segment[] = [];
    let prev: LonLat = [140.0, 38.0];
    for (let k = 1; k <= 20; k++) {
      const next: LonLat = [140.0 + k * 0.0114, k % 2 ? 38.018 : 38.0];
      zig.push(seg(`z-${k}`, ["457"], [prev, next]));
      prev = next;
    }
    const curvy = ok(planNavi(new RoadGraph(zig), [{ lon: 140.0, lat: 38.0 }, { lon: prev[0], lat: prev[1] }]));
    expect(curvy.waypoints.length).toBeGreaterThan(15);
  });

  it("反対車線の無い一方通行の道は、逆向きに通らない", () => {
    // 東向きの一方通行の県道(1km)と、それを迂回する南側の道(東西 1km を南へ 300m 振って)
    const ow = straight("o", ["22-18"], [139.0, 35.0], [139.011, 35.0], { oneway: true });
    const around: Segment[] = [
      seg("a-0", ["22-18"], [[139.011, 35.0], [139.011, 34.997]]),
      seg("a-1", ["22-18"], [[139.011, 34.997], [139.0, 34.997]]),
      seg("a-2", ["22-18"], [[139.0, 34.997], [139.0, 35.0]]),
    ];
    // 東から西へ: 一方通行を逆走せず、南の道を回る
    const west = ok(planNavi(new RoadGraph([...ow, ...around]), [{ lon: 139.011, lat: 35.0 }, { lon: 139.0, lat: 35.0 }]));
    expect(west.length).toBeGreaterThan(1500);
    // 西から東へは一方通行をそのまま通る
    const east = ok(planNavi(new RoadGraph([...ow, ...around]), [{ lon: 139.0, lat: 35.0 }, { lon: 139.011, lat: 35.0 }]));
    expect(east.length).toBeLessThan(1200);
  });

  it("上下線が別の道は、進む向きの車線を通る", () => {
    // 北向き(x=140.0)と南向き(x=140.0003)の車線。南向きの車線の上の点を選んでも、北へ行くなら北向きを使う
    const up = straight("u", ["6"], [140.0, 38.0], [140.0, 38.05], { pair: "d-0" });
    const down = straight("d", ["6"], [140.0003, 38.05], [140.0003, 38.0], { pair: "u-0" });
    const plan = ok(planNavi(new RoadGraph([...up, ...down]), [{ lon: 140.0003, lat: 38.0 }, { lon: 140.0003, lat: 38.05 }]));
    for (const w of plan.waypoints.slice(0, -1)) expect(w.lon).toBe(140.0);
  });

  it("経由地の数でリンクを分け、URL は現在地から始まるナビにする", () => {
    const g = new RoadGraph(straight("s", ["4"], [140.0, 38.0], [141.0, 38.0]));
    const plan = ok(planNavi(g, [{ lon: 140.0, lat: 38.0 }, { lon: 141.0, lat: 38.0 }], { perLink: 3 }));
    expect(plan.links.length).toBe(Math.ceil(plan.waypoints.length / 4));
    for (const l of plan.links) expect(l.waypoints.length).toBeLessThanOrEqual(3);
    // つながっている(次のリンクは前のリンクの目的地から)
    for (let i = 1; i < plan.links.length; i++) expect(plan.links[i].from).toBe(plan.links[i - 1].to);
    const url = new URL(plan.links[0].url);
    expect(url.searchParams.get("origin")).toBeNull();
    expect(url.searchParams.get("travelmode")).toBe("driving");
    expect(url.searchParams.get("waypoints")!.split("|").length).toBe(plan.links[0].waypoints.length);
    expect(linksText(plan, (r) => `国道${r}号`)).toContain("1. 国道4号");
  });

  it("近くに国道がない点や、つながらない点はエラーにする", () => {
    const g = new RoadGraph([...r1, ...straight("far", ["9"], [141.0, 39.0], [141.05, 39.0])]);
    expect(planNavi(g, [{ lon: 140.0, lat: 38.0 }])).toHaveProperty("error");
    expect(planNavi(g, [{ lon: 140.0, lat: 38.0 }, { lon: 140.5, lat: 38.5 }])).toMatchObject({ leg: 1 });
    expect(planNavi(g, [{ lon: 140.0, lat: 38.0 }, { lon: 141.05, lat: 39.0 }])).toMatchObject({ leg: 1 });
  });
});

describe("反対車線がデータに無い一方通行", () => {
  // 1号の途中 0.005 度(約 440m)が、西向きの一方通行だけ(反対車線はデータに無い)。2号は大回り
  const segs = [
    seg("a", ["1"], [[140, 38], [140.01, 38]]),
    seg("b0", ["1"], [[140.015, 38], [140.0125, 38]], { oneway: true }),
    seg("b1", ["1"], [[140.0125, 38], [140.01, 38]], { oneway: true }),
    seg("c", ["1"], [[140.015, 38], [140.03, 38]]),
    seg("d0", ["2"], [[140, 38], [140, 38.05]]),
    seg("d1", ["2"], [[140, 38.05], [140.03, 38.05]]),
    seg("d2", ["2"], [[140.03, 38.05], [140.03, 38]]),
  ];
  const west = { lon: 140.001, lat: 38 };
  const east = { lon: 140.029, lat: 38 };

  it("逆向きは一般道としてつなぎ、大回りしない", () => {
    const p = planNavi(new RoadGraph(segs, { free: true }), [west, east], { free: true });
    if ("error" in p) throw new Error(p.error);
    expect(p.routes).not.toContain("2");
    expect(p.freeSpans).toHaveLength(1);
    expect(p.freeSpans[0].to - p.freeSpans[0].from).toBeGreaterThan(400);
  });

  it("一方通行の向きには、これまでどおりその道を通る", () => {
    const p = planNavi(new RoadGraph(segs, { free: true }), [east, west], { free: true });
    if ("error" in p) throw new Error(p.error);
    expect(p.routes).toEqual(["1"]);
    expect(p.freeSpans).toEqual([]);
  });

  it("「一般道も使う」でなければ逆走しない", () => {
    const p = planNavi(new RoadGraph(segs), [west, east]);
    if ("error" in p) throw new Error(p.error);
    expect(p.routes).toContain("2");
  });
});

describe("都道府県道と一般道", () => {
  // 国道1号: 東へ 10km。県道 4-22(主要地方道): 1号の途中から北東へ斜めに近道になる道
  const r1 = straight("a", ["1"], [140.0, 38.0], [140.114, 38.0]);
  const up = straight("u", ["1"], [140.114, 38.0], [140.114, 38.05]);
  const pref = (cats: Segment["cats"]) => straight("p", ["4-22"], [140.0, 38.0], [140.114, 38.05], { cats });

  it("都道府県道は少し遠回りとみなし、ずっと近いときだけ使う", () => {
    const to = { lon: 140.114, lat: 38.05 };
    const from = { lon: 140.0, lat: 38.0 };
    // 国道 約15.6km、県道 約11.3km(1.38 倍)。主要地方道(1.25)なら県道、一般県道(1.5)なら国道
    expect(ok(planNavi(new RoadGraph([...r1, ...up, ...pref(["major"])]), [from, to])).routes).toEqual(["4-22"]);
    expect(ok(planNavi(new RoadGraph([...r1, ...up, ...pref(["general"])]), [from, to])).routes).toEqual(["1"]);
  });

  it("一般道も使うと、データの道の切れ目どうしをつなぎ、一般道の区間は経由地を置かずに Google に任せる", () => {
    // 1号(東へ 5km)の終わりから 1.5km 離れて、県道が東へ 5km 続く
    const a = straight("a", ["1"], [140.0, 38.0], [140.057, 38.0]);
    const b = straight("b", ["4-30"], [140.074, 38.0], [140.131, 38.0], { cats: ["general"] });
    const pts = [{ lon: 140.0, lat: 38.0 }, { lon: 140.131, lat: 38.0 }];
    expect(planNavi(new RoadGraph([...a, ...b]), pts)).toHaveProperty("error");
    const plan = ok(planNavi(new RoadGraph([...a, ...b], { free: true }), pts, { free: true }));
    expect(plan.routes).toEqual(["1", FREE_REF, "4-30"]);
    expect(plan.freeSpans.length).toBe(1);
    const f = plan.freeSpans[0];
    expect(f.to - f.from).toBeGreaterThan(1400);
    // 一般道の区間の中に経由地はない。手前 300m 以内と、出て 400m〜1.2km 先には経由地がある
    expect(plan.waypoints.some((w) => w.at > f.from + 1 && w.at < f.to - 1)).toBe(false);
    expect(plan.waypoints.some((w) => w.at <= f.from && w.at >= f.from - 300)).toBe(true);
    expect(plan.waypoints.some((w) => w.at >= f.to + 400 && w.at <= f.to + 1200)).toBe(true);
  });

  it("道から離れた点はその場所に経由地を置き、一般道でつなぐ。データの道でつながらなければ区間ごと Google に任せる", () => {
    const g = new RoadGraph(r1, { free: true });
    const off = { lon: 140.05, lat: 38.01 }; // 1号から約 1.1km 北
    const plan = ok(planNavi(g, [{ lon: 140.0, lat: 38.0 }, off, { lon: 140.114, lat: 38.0 }], { free: true }));
    expect(plan.waypoints.some((w) => w.lon === off.lon && w.lat === off.lat)).toBe(true);
    expect(plan.freeSpans.length).toBe(1);
    // 一時的に足した点は消えている
    const size = g.size;
    planNavi(g, [{ lon: 140.0, lat: 38.0 }, { lon: 140.5, lat: 38.3 }], { free: true });
    expect(g.size).toBe(size);
    const far = ok(planNavi(g, [{ lon: 140.0, lat: 38.0 }, { lon: 140.5, lat: 38.3 }], { free: true }));
    expect(far.routes[far.routes.length - 1]).toBe(FREE_REF);
  });

  it("一般道の道のりがわかれば、その道の形にして点線にしない(わからない所は freeLegs に出す)", () => {
    const a = straight("a", ["1"], [140.0, 38.0], [140.057, 38.0]);
    const b = straight("b", ["4-30"], [140.074, 38.0], [140.131, 38.0], { cats: ["general"] });
    const pts = [{ lon: 140.0, lat: 38.0 }, { lon: 140.131, lat: 38.0 }];
    const g = new RoadGraph([...a, ...b], { free: true });
    const first = ok(planNavi(g, pts, { free: true }));
    expect(first.straightSpans.length).toBe(1);
    expect(first.freeLegs.length).toBe(1);
    expect(first.edgeKinds).toContain("free");
    const { a: la, b: lb } = first.freeLegs[0];
    // 北へ少しふくらむ道(道に寄せた端は、出る点・入る点と少しずれている)
    const coords: LonLat[] = [[la[0] + 0.0001, la[1]], [140.0655, 38.006], [lb[0] - 0.0001, lb[1]]];
    const roads = new Map<string, RoadInfo | null>([[roadKey(la, lb), { dist: 2000, coords }]]);
    const plan = ok(planNavi(g, pts, { free: true, roads }));
    expect(plan.freeLegs.length).toBe(0);
    expect(plan.straightSpans.length).toBe(0);
    expect(plan.freeSpans.length).toBe(1);
    expect(plan.path).toContainEqual([140.0655, 38.006]);
    expect(plan.length).toBeGreaterThan(first.length + 100);
    expect(plan.edgeKinds).toContain("road");
    expect(plan.edgeKinds).not.toContain("free");
    expect(plan.routes).toEqual(["1", FREE_REF, "4-30"]);
    // 道のりを渡さなければ元の直線に戻る。道筋の間だけ足した点は消えている
    const size = g.size;
    expect(ok(planNavi(g, pts, { free: true })).straightSpans.length).toBe(1);
    expect(g.size).toBe(size);
    // 調べたが道がなかった(null)所は、直線のままで freeLegs にも出さない
    const none = ok(planNavi(g, pts, { free: true, roads: new Map([[roadKey(la, lb), null]]) }));
    expect(none.straightSpans.length).toBe(1);
    expect(none.freeLegs.length).toBe(0);
  });

  it("一般道がつなぎ目の点より先にデータの道へ出るときは、その点まで行って戻らずに、出た所で乗り換える", () => {
    const line = straight("a", ["1"], [140.0, 38.0], [140.057, 38.0]);
    const home = { lon: 140.02, lat: 38.006 };
    const far = { lon: 140.057, lat: 38.0 };
    // 家からの道は、つなぎ目の点より 400m ほど東で1号に出る(1号を西へ進んでつなぎ目の点に着く)
    const join = 0.0046;
    const run = (segs: Segment[], pts: { lon: number; lat: number }[], coords: (a: LonLat, b: LonLat) => LonLat[]) => {
      const g = new RoadGraph(segs, { free: true });
      const first = ok(planNavi(g, pts, { free: true }));
      const { a, b } = first.freeLegs[0];
      return { plan: ok(planNavi(g, pts, { free: true, roads: new Map([[roadKey(a, b), { dist: 1100, coords: coords(a, b) }]]) })), a, b };
    };
    // 道筋の中で、進む向きがほぼ逆になる所の数
    const turns = (p: NaviPlan) => p.path.filter((q, i) => {
      if (!i || i === p.path.length - 1) return false;
      const [a, b] = [p.path[i - 1], p.path[i + 1]];
      const [ux, uy, vx, vy] = [q[0] - a[0], q[1] - a[1], b[0] - q[0], b[1] - q[1]];
      return (ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1) < -0.9;
    }).length;
    const out = (a: LonLat, b: LonLat): LonLat[] => [a, [b[0] + join, 38.006], [b[0] + join, 38.00005], [b[0] + join / 2, 38.00005], b];
    const start = run(line, [home, far], out);
    expect(turns(start.plan)).toBe(0);
    expect(start.plan.path.some((q) => dist(q, [start.b[0] + join, 38.0]) < 1)).toBe(true);
    expect(start.plan.path.some((q) => dist(q, start.b) < 100)).toBe(false);
    expect(start.plan.freeSpans.length).toBe(1);
    // 逆向き(1号から家へ)も同じ
    const goal = run(line, [far, home], (a, b) => out(b, a).reverse());
    expect(turns(goal.plan)).toBe(0);
    expect(goal.plan.path.some((q) => dist(q, goal.a) < 100)).toBe(false);
    // 一方通行の道では直さない(反対車線へは曲がって出られないことがある)
    const one = run(line.map((s) => ({ ...s, oneway: true })), [home, far], out);
    expect(turns(one.plan)).toBe(1);
  });

  it("一般道の道のりが遠回りとわかれば、データの道を通る", () => {
    // 1号の終わりと県道の始まりは 1.5km 離れていて、1号の途中から北へ回る国道2号(約6.6km)でもつながる
    const a = straight("a", ["1"], [140.0, 38.0], [140.057, 38.0]);
    const b = straight("b", ["4-30"], [140.074, 38.0], [140.131, 38.0], { cats: ["general"] });
    const r2 = [
      ...straight("n1", ["2"], [140.05, 38.0], [140.05, 38.02]),
      ...straight("n2", ["2"], [140.05, 38.02], [140.074, 38.02]),
      ...straight("n3", ["2"], [140.074, 38.02], [140.074, 38.0]),
    ];
    const pts = [{ lon: 140.0, lat: 38.0 }, { lon: 140.131, lat: 38.0 }];
    const g = new RoadGraph([...a, ...b, ...r2], { free: true });
    const first = ok(planNavi(g, pts, { free: true }));
    expect(first.routes).toEqual(["1", FREE_REF, "4-30"]);
    // 実際の道のりは 8km(川を渡る橋がない、など)
    // 画面と同じく、新しく出た一般道を調べて作り直すのを繰り返す(どの一般道も 8km かかるとする)
    let roads = new Map<string, RoadInfo | null>();
    let plan = first;
    for (let round = 0; round < 5 && plan.freeLegs.length; round++) {
      roads = new Map([...roads, ...plan.freeLegs.map((l): [string, RoadInfo] => [roadKey(l.a, l.b), { dist: 8000, coords: [l.a, l.b] }])]);
      plan = ok(planNavi(g, pts, { free: true, roads }));
    }
    expect(plan.routes).toEqual(["1", "2", "4-30"]);
    expect(plan.freeSpans.length).toBe(0);
  });

  it("都道府県道どうしの数十 m の切れ目は、遠くへ直線で飛ぶより先に使う", () => {
    // 県道 A の行き止まり(140.0, 38.0)から、県道 B の端まで 70m(真北)。B は北東へ 2km 進んでから東へ戻る。
    // 目的地は A の行き止まりから北へ 1.8km の県道 C の上。C には B の先がつながる
    const A = straight("A", ["4-1"], [139.99, 38.0], [140.0, 38.0], { cats: ["general"] });
    const B = [...straight("B1", ["4-2"], [140.0, 38.00063], [140.0, 38.016], { cats: ["general"] })];
    const C = straight("C", ["4-3"], [140.0, 38.016], [140.01, 38.016], { cats: ["general"] });
    const g = new RoadGraph([...A, ...B, ...C], { free: true });
    const plan = ok(planNavi(g, [{ lon: 139.99, lat: 38.0 }, { lon: 140.01, lat: 38.016 }], { free: true }));
    // 70m の切れ目だけ一般道で、あとはデータの道
    expect(plan.freeSpans.reduce((s, f) => s + f.to - f.from, 0)).toBeLessThan(100);
  });

  it("extra の点のそばに経由地を足す", () => {
    const g = new RoadGraph(straight("s", ["4"], [140.0, 38.0], [140.2, 38.0]));
    const pts = [{ lon: 140.0, lat: 38.0 }, { lon: 140.2, lat: 38.0 }];
    const base = ok(planNavi(g, pts));
    const plan = ok(planNavi(g, pts, { extra: [{ lon: 140.0333, lat: 38.0005 }] }));
    expect(plan.waypoints.length).toBe(base.waypoints.length + 1);
    expect(plan.waypoints.some((w) => Math.abs(w.lon - 140.0333) < 0.002)).toBe(true);
  });

  it("compareRef は国道 → 都道府県道 → 一般道の順", () => {
    expect([FREE_REF, "13-3", "4-22", "45", "4"].sort(compareRef)).toEqual(["4", "45", "4-22", "13-3", FREE_REF]);
  });
});

describe("高速も使う", () => {
  // 国道1号: 東へ約35km(緯度 38.0)。高速道路: その北 約2.2km を上下線別に並走し、西の端の入口と東の端の出口のランプでだけ乗り降りできる
  const r1 = straight("a", ["1"], [140.0, 38.0], [140.4, 38.0]);
  const E = EXP_PREFIX + "テスト自動車道";
  const east = straight("e", [E], [140.0, 38.02], [140.4, 38.02], { pair: "w-0", cats: ["expressway"] });
  const west = straight("w", [E], [140.4, 38.0203], [140.0, 38.0203], { pair: "e-0", cats: ["expressway"] });
  // 南北の国道3号は高速道路の下をくぐる(点を共有しない)
  const r3 = straight("c", ["3"], [140.2, 38.0], [140.2, 38.05]);
  const ramps = {
    ramps: [
      { k: "in" as const, c: [[140.02, 38.0], [140.02, 38.01], [140.03, 38.02]] as LonLat[] },
      { k: "out" as const, c: [[140.37, 38.02], [140.38, 38.01], [140.38, 38.0]] as LonLat[] },
    ],
  };
  const segs = [...r1, ...east, ...west, ...r3];
  const from = { lon: 140.0, lat: 38.0 };
  const to = { lon: 140.4, lat: 38.0 };

  it("遠い所へは高速道路で行き、高速道路の上には経由地を置かず、降りた少し先に置く", () => {
    const plan = ok(planNavi(new RoadGraph(segs, { free: true, expressway: ramps }), [from, to], { free: true }));
    expect(plan.routes).toContain(E);
    expect(plan.expSpans.length).toBe(1);
    const x = plan.expSpans[0];
    expect(x.to - x.from).toBeGreaterThan(30000);
    expect(plan.waypoints.some((w) => w.at > x.from + 1 && w.at < x.to - 1)).toBe(false);
    // 降りて国道1号に入ってから 400m〜1.2km の間に経由地がある
    expect(plan.waypoints.some((w) => w.at >= x.to + 300 && w.at <= x.to + 1500 && w.routes.includes("1"))).toBe(true);
    // 国道だけより経由地がずっと少ない
    const kokudo = ok(planNavi(new RoadGraph(segs), [from, to]));
    expect(kokudo.routes).toEqual(["1"]);
    expect(plan.waypoints.length).toBeLessThan(kokudo.waypoints.length);
  });

  it("近い所へは高速道路に乗らない。高速道路の下をくぐる道から高速道路には乗れない", () => {
    const g = new RoadGraph(segs, { free: true, expressway: ramps });
    expect(ok(planNavi(g, [from, { lon: 140.1, lat: 38.0 }], { free: true })).expSpans.length).toBe(0);
    const north = ok(planNavi(g, [from, { lon: 140.2, lat: 38.05 }], { free: true }));
    expect(north.routes).toEqual(["1", "3"]);
  });

  it("下の道と点を共有するランプから乗るときも、乗る分の上乗せがある(降りて折り返して乗り直さない)", () => {
    // 入口のランプは国道1号の点(140.0, 38.0)から始まり、出口は 1号の点(140.0 + 0.4×9/35)で終わる
    const exitAt = 140.0 + (0.4 * 9) / 35;
    const shared = {
      ramps: [
        { k: "in" as const, c: [[140.0, 38.0], [140.01, 38.01], [140.02, 38.02]] as LonLat[] },
        { k: "out" as const, c: [[140.09, 38.02], [exitAt, 38.01], [exitAt, 38.0]] as LonLat[] },
      ],
    };
    const g = new RoadGraph(segs, { free: true, expressway: shared });
    // 9km 先へは、点を共有していても高速道路に乗らない(乗るときの上乗せが付く)
    expect(ok(planNavi(g, [from, { lon: exitAt, lat: 38.0 }], { free: true })).expSpans.length).toBe(0);
  });

  it("選んだ点は高速道路の上には置かない(下の道に付ける)", () => {
    const g = new RoadGraph(segs, { free: true, expressway: ramps });
    expect(g.routesNear({ lon: 140.2006, lat: 38.0202 })).toEqual(["3"]);
    expect(g.routesNear({ lon: 140.25, lat: 38.0202 })).toEqual([]);
  });

  it("高速道路の本線の上に置いた点は、降りずに通り過ぎる経由地にする", () => {
    const g = new RoadGraph(segs, { free: true, expressway: ramps });
    // 西の端から 140.25 の高速道路の上を通って東の端へ(ここで降りて国道1号に寄らない)
    const plan = ok(planNavi(g, [from, { lon: 140.25, lat: 38.0201 }, to], { free: true }));
    expect(plan.expSpans.length).toBe(1);
    const x = plan.expSpans[0];
    expect(x.to - x.from).toBeGreaterThan(30000);
    // 選んだ点は高速道路の上の経由地として残る
    expect(plan.waypoints.some((w) => w.at > x.from + 1 && w.at < x.to - 1 && Math.abs(w.lon - 140.25) < 0.01)).toBe(true);
    // 高速道路から離れた点(本線から 60m より遠い)は今までどおり下の道に付ける
    expect(g.nearestExp({ lon: 140.25, lat: 38.03 })).toEqual([]);
  });

  it("ランプは進む向きの合う車線につなぐ(すぐそばでも反対車線にはつながない)", () => {
    // 東行きの出口。始まりは上り(西行き)の線のほうが近い
    const nearWest = { ramps: [ramps.ramps[0], { k: "out" as const, c: [[140.37, 38.02022], [140.38, 38.01], [140.38, 38.0]] as LonLat[] }] };
    const plan = ok(planNavi(new RoadGraph(segs, { free: true, expressway: nearWest }), [from, to], { free: true }));
    expect(plan.routes).toContain(E);
    expect(plan.path.some(([, lat]) => Math.abs(lat - 38.0203) < 1e-6)).toBe(false);
  });

  it("上下線をつなぐ短い道(JCT のデータ)で反対車線へ乗り移って戻らない", () => {
    // 西行きにだけ 140.30 の出口があり、140.33 に上下線をつなぐ短い線がある。東行きから乗り移って戻れば近いが、走れない
    const x = {
      ramps: [...ramps.ramps, { k: "out" as const, c: [[140.3, 38.0203], [140.29, 38.01], [140.29, 38.0]] as LonLat[] }],
      jct: [[[140.33, 38.02], [140.33, 38.0203]]] as LonLat[][],
    };
    const plan = ok(planNavi(new RoadGraph(segs, { free: true, expressway: x }), [from, { lon: 140.29, lat: 38.0 }], { free: true }));
    expect(plan.path.some(([lon, lat]) => Math.abs(lat - 38.0203) < 1e-6 && lon > 140.3)).toBe(false);
  });

  it("compareRef は国道 → 都道府県道 → 高速道路 → 一般道の順", () => {
    expect([FREE_REF, E, "4-22", "4"].sort(compareRef)).toEqual(["4", "4-22", E, FREE_REF]);
  });
});

describe("helpers", () => {
  it("googleMapsUrl", () => {
    expect(googleMapsUrl([{ lat: 38.1, lon: 140.1 }, { lat: 38.2, lon: 140.2 }], { lat: 38.3, lon: 140.3 })).toBe(
      "https://www.google.com/maps/dir/?api=1&destination=38.3,140.3&waypoints=38.1,140.1%7C38.2,140.2&travelmode=driving&dir_action=navigate",
    );
  });
  it("segmentsIn は範囲にかかる区間だけを返す", () => {
    const s = [seg("in", ["1"], [[140.0, 38.0], [140.1, 38.0]]), seg("out", ["1"], [[141.0, 39.0], [141.1, 39.0]])];
    expect(segmentsIn(s, [139.9, 37.9, 140.05, 38.1]).map((x) => x.id)).toEqual(["in"]);
  });
});

describe("未走行を優先", () => {
  // 西(140.0)から東(140.1)へ: まっすぐな国道1号(約8.8km、走行済み)と、北へ膨らむ国道2号(約11km、未走行)
  const r1 = straight("a", ["1"], [140.0, 38.0], [140.1, 38.0]);
  const r2 = [
    ...straight("b1", ["2"], [140.0, 38.0], [140.02, 38.012]),
    ...straight("b2", ["2"], [140.02, 38.012], [140.08, 38.012]),
    ...straight("b3", ["2"], [140.08, 38.012], [140.1, 38.0]),
  ];
  const segs = [...r1, ...r2];
  const driven = new Set(r1.map((s) => s.id));
  const fresh = (s: Segment) => (driven.has(s.id) ? 0 : 1);
  const pts = [
    { lon: 140.0, lat: 38.0 },
    { lon: 140.1, lat: 38.0 },
  ];

  it("優先しないときは近い走行済みの道、優先すると少し遠回りでも未走行の道を通る", () => {
    const plain = ok(planNavi(new RoadGraph(segs), pts, { fresh }));
    expect(plain.routes).toEqual(["1"]);
    expect(plain.freshLength).toBeLessThan(100);
    expect(plain.freshSpans).toEqual([]);

    const pref = ok(planNavi(new RoadGraph(segs, { weight: freshWeight(roadWeight, fresh, FRESH_BONUS.strong) }), pts, { fresh }));
    expect(pref.routes).toEqual(["2"]);
    expect(pref.freshLength / pref.length).toBeGreaterThan(0.95);
    expect(pref.freshSpans.length).toBe(1);
  });

  it("走った割合に応じて重みを軽くし、優先しないときは元の重みのまま", () => {
    const s = r1[0];
    expect(freshWeight(roadWeight, () => 1, 0)).toBe(roadWeight);
    expect(freshWeight(roadWeight, () => 1, 0.5)(s)).toBeCloseTo(0.5);
    expect(freshWeight(roadWeight, () => 0.5, 0.5)(s)).toBeCloseTo(0.75);
    expect(freshWeight(roadWeight, () => 0, 0.5)(s)).toBeCloseTo(1);
    const general: Segment = { ...s, cats: ["general"] };
    expect(freshWeight(roadWeight, () => 1, 0.5)(general)).toBeCloseTo(PREF_WEIGHT.general * 0.5);
  });
});

describe("同じ道の行き帰りを避ける", () => {
  // A(西)→B(東)へ: 国道1号(まっすぐ約8.8km)と、北へ膨らむ国道2号(約11km)。A→B→A の周回
  const r1 = straight("a", ["1"], [140.0, 38.0], [140.1, 38.0]);
  const r2 = [
    ...straight("b1", ["2"], [140.0, 38.0], [140.02, 38.012]),
    ...straight("b2", ["2"], [140.02, 38.012], [140.08, 38.012]),
    ...straight("b3", ["2"], [140.08, 38.012], [140.1, 38.0]),
  ];
  const pts = [
    { lon: 140.0, lat: 38.0 },
    { lon: 140.1, lat: 38.0 },
    { lon: 140.0, lat: 38.0 },
  ];
  it("避けないと同じ道を往復し、避けると帰りは別の道を通る", () => {
    const g = new RoadGraph([...r1, ...r2]);
    expect(ok(planNavi(g, pts)).routes).toEqual(["1"]);
    expect(ok(planNavi(g, pts, { avoidReuse: true })).routes).toEqual(["1", "2"]);
  });
  it("通った道は未走行の優遇もなくす", () => {
    // 2号だけ未走行で強く優先: 行きは2号、帰りは(2号が2倍とみなされ)1号
    const fresh = (s: Segment) => (s.routes[0] === "2" ? 1 : 0);
    const g = new RoadGraph([...r1, ...r2], { weight: freshWeight(roadWeight, fresh, FRESH_BONUS.strong), baseWeight: roadWeight });
    expect(ok(planNavi(g, pts, { avoidReuse: true })).routes).toEqual(["2", "1"]);
  });
});

describe("有料の道を避ける", () => {
  // 西→東へ: 有料の自動車専用道(国道1号、約8.8km)と、北へ膨らむ下道の国道1号(約9.7km)
  const toll = straight("t", ["1"], [140.0, 38.0], [140.1, 38.0], { cats: ["bypass"], name: "有料バイパス", toll: true });
  const plain = [
    ...straight("p1", ["1"], [140.0, 38.0], [140.02, 38.012]),
    ...straight("p2", ["1"], [140.02, 38.012], [140.08, 38.012]),
    ...straight("p3", ["1"], [140.08, 38.012], [140.1, 38.0]),
  ];
  const pts = [
    { lon: 140.0, lat: 38.0 },
    { lon: 140.1, lat: 38.0 },
  ];
  const weight = avoidTollWeight(roadWeight);

  it("下道があれば下道を通る", () => {
    // 避けないと有料の道
    expect(tollsOnPath(ok(planNavi(new RoadGraph([...toll, ...plain]), pts)))).toMatchObject([{ name: "有料バイパス" }]);
    const plan = ok(planNavi(new RoadGraph([...toll, ...plain], { weight, baseWeight: weight }), pts));
    expect(tollsOnPath(plan)).toEqual([]);
    expect(plan.length / 1000).toBeGreaterThan(9.4);
  });

  it("有料の道しかなければ通り、通った長さがわかる", () => {
    const plan = ok(planNavi(new RoadGraph(toll, { weight, baseWeight: weight }), pts));
    const [t] = tollsOnPath(plan);
    expect(t.name).toBe("有料バイパス");
    expect(t.len / plan.length).toBeCloseTo(1, 1);
  });

  it("無料の自動車専用道はそのまま通る", () => {
    const free = toll.map((s) => ({ ...s, toll: undefined, name: "無料バイパス" }));
    const plan = ok(planNavi(new RoadGraph([...free, ...plain], { weight, baseWeight: weight }), pts));
    expect(plan.length / 1000).toBeLessThan(9);
  });
});
