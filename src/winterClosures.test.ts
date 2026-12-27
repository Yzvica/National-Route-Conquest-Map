import { describe, expect, it } from "vitest";
import { RoadGraph, planNavi, roadWeight, type NaviPlan } from "./navi";
import type { LonLat, Segment } from "./types";
import { WINTER_CLOSURES, closedWeight, closureOf, closuresOn, closuresOnPath, type WinterClosure } from "./winterClosures";

const seg = (id: string, routes: string[], coords: LonLat[], extra: Partial<Segment> = {}): Segment => ({ id, routes, len: 500, coords, cats: ["main"], ...extra });
const ms = (s: string) => Date.parse(`${s}+09:00`);

describe("冬の通行止め", () => {
  it("期間は年をまたぐ。始まりと終わりの日も含む", () => {
    const has = (d: string) => closuresOn(ms(d)).some((c) => c.ref === "334");
    expect(has("2027-01-08T10:00")).toBe(true);
    expect(has("2026-11-04T00:30")).toBe(true);
    expect(has("2026-11-03T23:30")).toBe(false);
    expect(has("2027-04-30T12:00")).toBe(true);
    expect(has("2027-07-01T12:00")).toBe(false);
  });

  it("摩周湖第1展望台から川湯へ下りる道は通行止め、弟子屈から上る道は通れる", () => {
    const on = closuresOn(ms("2027-01-08T14:00"));
    const line = WINTER_CLOSURES.find((c) => c.ref === "1-52")!.line;
    expect(closureOf(seg("a", ["1-52"], [line[20], line[21]]), on)?.ref).toBe("1-52");
    // 弟子屈側(展望台の南)
    expect(closureOf(seg("b", ["1-52"], [[144.47, 43.52], [144.472, 43.522]]), on)).toBeUndefined();
    // 同じ場所でも別の路線は通行止めにしない
    expect(closureOf(seg("c", ["391"], [line[20], line[21]]), on)).toBeUndefined();
  });

  // 1号(まっすぐ 0.02 度)が通行止めで、2号が大回り
  const closure: WinterClosure = { ref: "1", name: "国道1号", section: "x", from: "11-01", to: "04-30", src: "", line: [[140.005, 38], [140.015, 38]] };
  const r1 = [0, 1, 2, 3].map((i) => seg(`a${i}`, ["1"], [[140 + i * 0.005, 38], [140 + (i + 1) * 0.005, 38]]));
  const r2 = [seg("b0", ["2"], [[140, 38], [140, 38.03]]), seg("b1", ["2"], [[140, 38.03], [140.02, 38.03]]), seg("b2", ["2"], [[140.02, 38.03], [140.02, 38]])];
  const pts = [{ lon: 140, lat: 38 }, { lon: 140.02, lat: 38 }];
  const plan = (segs: Segment[]) => {
    const w = closedWeight(roadWeight, [closure]);
    const r = planNavi(new RoadGraph(segs, { weight: w, baseWeight: w }), pts, { avoidReuse: true });
    expect("error" in r).toBe(false);
    return r as NaviPlan;
  };

  it("迂回路があればそちらを通る", () => {
    const p = plan([...r1, ...r2]);
    expect(p.routes).toEqual(["2"]);
    expect(closuresOnPath(p, [closure])).toEqual([]);
  });

  it("迂回路が無ければ通り、通ったことがわかる", () => {
    const p = plan(r1);
    expect(p.routes).toEqual(["1"]);
    expect(closuresOnPath(p, [closure])).toEqual([closure]);
  });
});
