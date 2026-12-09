import { describe, expect, it } from "vitest";
import { destination, lineOfSight, relativeDirection, visibleSpots, announceText, visibilityWindows } from "./scenic.mjs";

// 平らな地面(標高 600m)に、指定した山(円すい)を置いた標高データ
function terrain(cones) {
  return (lat, lon) => {
    let h = 600;
    for (const c of cones) {
      const dLat = (lat - c.lat) * 111000;
      const dLon = (lon - c.lon) * 111000 * Math.cos((c.lat * Math.PI) / 180);
      const r = Math.hypot(dLat, dLon);
      h = Math.max(h, c.h - (r * (c.h - 600)) / c.r);
    }
    return h;
  };
}

describe("relativeDirection", () => {
  it("右前方・左・後ろを時計で出す", () => {
    expect(relativeDirection(0, 60)).toMatchObject({ clock: 2, side: "右前方", window: "right" });
    expect(relativeDirection(90, 0)).toMatchObject({ clock: 9, side: "左", window: "left" });
    expect(relativeDirection(355, 5)).toMatchObject({ clock: 12, side: "正面" });
    expect(relativeDirection(0, 180)).toMatchObject({ clock: 6, side: "真後ろ" });
    expect(relativeDirection(0, 200)).toMatchObject({ clock: 7, side: "左後方" });
  });
});

describe("lineOfSight", () => {
  const obs = { lat: 36.2, lon: 137.9, h: 601.2 };
  const [plat, plon] = destination(36.2, 137.9, 270, 25000);
  it("間に何もなければ見える", () => {
    const s = terrain([{ lat: plat, lon: plon, h: 2800, r: 6000 }]);
    const r = lineOfSight(s, obs, { lat: plat, lon: plon, top: 2800 });
    expect(r.visibleM).toBeGreaterThan(800);
  });
  it("手前に高い尾根があれば隠れる", () => {
    const [blat, blon] = destination(36.2, 137.9, 270, 3000);
    const s = terrain([{ lat: plat, lon: plon, h: 2800, r: 6000 }, { lat: blat, lon: blon, h: 1400, r: 1500 }]);
    const r = lineOfSight(s, obs, { lat: plat, lon: plon, top: 2800 });
    expect(r.visibleM).toBeLessThan(0);
    expect(r.blocker.x).toBeGreaterThan(800);
    expect(r.blocker.x).toBeLessThan(4500);
  });
  it("遠い低い山は地球の丸みで沈む", () => {
    const [flat, flon] = destination(36.2, 137.9, 90, 140000);
    const s = () => 0;
    const r = lineOfSight(s, { lat: 36.2, lon: 137.9, h: 1.2 }, { lat: flat, lon: flon, top: 800 });
    // 140km 先は丸みで約 1330m 下がる(屈折込み)
    expect(r.visibleM).toBeLessThan(0);
  });
});

describe("visibleSpots", () => {
  const [plat, plon] = destination(36.2, 137.9, 270, 25000);
  const [tlat, tlon] = destination(36.2, 137.9, 90, 2000);
  const [flat, flon] = destination(36.2, 137.9, 90, 12000);
  const spots = [
    { id: "p", name: "常念岳", kind: "peak", lat: plat, lon: plon, ele: 2857, wiki: "ja:常念岳" },
    { id: "c", name: "松本城", kind: "castle", lat: tlat, lon: tlon, height: 30, wiki: "ja:松本城" },
    { id: "t", name: "遠い寺", kind: "temple", lat: flat, lon: flon },
  ];
  it("北向きなら山は左、城は右。遠い寺は数えない", () => {
    const s = terrain([{ lat: plat, lon: plon, h: 2857, r: 6000 }]);
    const v = visibleSpots(s, spots, { lat: 36.2, lon: 137.9, heading: 0, mode: "car" });
    const byId = Object.fromEntries(v.map((x) => [x.spot.id, x]));
    expect(byId.p.side).toBe("左");
    expect(byId.c.side).toBe("右");
    expect(byId.t).toBeUndefined();
    expect(announceText(byId.p)).toBe("左 9時の方向に 常念岳(2857m)、25キロ先");
  });
  it("軌跡に沿って見えていた区間をまとめる", () => {
    const s = terrain([{ lat: plat, lon: plon, h: 2857, r: 6000 }]);
    const samples = [];
    for (let t = 0; t <= 120; t += 10) {
      const [la, lo] = destination(36.2, 137.9, 0, t * 25);
      samples.push({ t, lat: la, lon: lo, heading: 0 });
    }
    const w = visibilityWindows(s, spots, samples, "car");
    const p = w.find((x) => x.spot.id === "p");
    expect(p.from).toBe(0);
    expect(p.to).toBe(120);
  });
});

import { sunAltitude, mergePeaks, Announcer, fame, spokenName } from "./scenic.mjs";
describe("暗さ・峰のまとめ・案内の順番", () => {
  it("12/9 松本の日の入り(16:35ごろ)", () => {
    const at = (h) => sunAltitude(Date.parse(`2026-12-09T${h}:00+09:00`) / 1000, 36.23, 137.96);
    expect(at("15:00")).toBeGreaterThan(5);
    expect(Math.abs(at("16:35"))).toBeLessThan(1.5);
    expect(at("18:30")).toBeLessThan(-15);
  });
  it("富士山の峰は1つにまとめる", () => {
    const m = mergePeaks([
      { id: 1, name: "剣ヶ峰", kind: "peak", lat: 35.3606, lon: 138.7274, ele: 3776, wiki: "ja:剣ヶ峰" },
      { id: 2, name: "富士山", kind: "peak", lat: 35.3628, lon: 138.731, ele: 3776, wiki: "ja:富士山" },
      { id: 3, name: "白山岳", kind: "peak", lat: 35.367, lon: 138.732, ele: 3756 },
      { id: 4, name: "宝永山", kind: "peak", lat: 35.3256, lon: 138.7139, ele: 2693, wiki: "ja:宝永山" },
      { id: 5, name: "槍ヶ岳", kind: "peak", lat: 36.3420, lon: 137.6476, ele: 3180, wiki: "ja:槍ヶ岳" },
      { id: 6, name: "南岳", kind: "peak", lat: 36.3239, lon: 137.6430, ele: 3033, wiki: "ja:南岳" },
      { id: 7, name: "水ヶ森", kind: "peak", lat: 35.745, lon: 138.58, ele: 1553 },
      { id: 8, name: "帯那山", kind: "peak", lat: 35.7298, lon: 138.5948, ele: 1422, wiki: "ja:帯那山" },
    ]);
    expect(m.map((s) => s.name).sort()).toEqual(["南岳", "宝永山", "富士山", "帯那山", "槍ヶ岳", "水ヶ森"].sort());
    expect(m.find((s) => s.name === "帯那山").ele).toBe(1422);
  });
  it("3回続けて見えたら1つずつ、後ろ(4時・8時より後ろ)は言わない、60秒あける", () => {
    const h = (id, rel) => ({ spot: { id, name: id, kind: "peak" }, rel });
    const a = new Announcer();
    expect(a.update(0, [h("a", 10), h("b", 20)])).toEqual([]);
    expect(a.update(15, [h("a", 10), h("b", 20)])).toEqual([]);
    expect(a.update(30, [h("a", 10), h("b", 20)]).map((x) => x.spot.id)).toEqual(["a"]);
    for (const t of [45, 60, 75]) expect(a.update(t, [h("a", 10), h("b", 20)])).toEqual([]);
    expect(a.update(90, [h("a", 10), h("b", 20)]).map((x) => x.spot.id)).toEqual(["b"]);
    for (const t of [150, 165, 180, 195]) expect(a.update(t, [h("c", 120)])).toEqual([]);
    // 途切れたら数え直す
    const b = new Announcer();
    b.update(0, [h("x", 0)]);
    b.update(15, [h("x", 0)]);
    expect(b.update(60, [h("x", 0)])).toEqual([]);
  });
  it("山以外は山とは別に数える", () => {
    const h = (id, rel, kind = "peak") => ({ spot: { id, name: id, kind }, rel });
    const a = new Announcer();
    const hits = [h("a", 0), h("b", 0), h("c", 0), h("d", 0), h("t", 0, "temple")];
    for (const t of [0, 15]) a.update(t, hits);
    expect(a.update(30, hits).map((x) => x.spot.id)).toEqual(["a"]);
    for (const t of [45, 60, 75]) a.update(t, hits);
    expect(a.update(90, hits).map((x) => x.spot.id)).toEqual(["b"]);
    for (const t of [105, 120, 135]) a.update(t, hits);
    expect(a.update(150, hits).map((x) => x.spot.id)).toEqual(["c"]);
    for (const t of [165, 180, 195]) a.update(t, hits);
    expect(a.update(210, hits).map((x) => x.spot.id)).toEqual(["t"]);
  });
  it("同じ名前の山は Wikipedia の記事名で", () => {
    expect(spokenName({ name: "駒ヶ岳", wiki: "ja:甲斐駒ヶ岳" })).toBe("甲斐駒ヶ岳");
    expect(spokenName({ name: "富士山", wiki: "ja:富士山" })).toBe("富士山");
    expect(spokenName({ name: "観音ヶ岳", wiki: "ja:鳳凰三山" })).toBe("観音ヶ岳");
  });
  it("大きい山ほど有名さが上", () => {
    expect(fame({ kind: "peak", ele: 3776, wiki: "x" })).toBeGreaterThan(fame({ kind: "peak", ele: 1000, wiki: "x" }) * 10);
    expect(fame({ kind: "temple", wiki: "x" })).toBeLessThan(fame({ kind: "peak", ele: 2000, wiki: "x" }));
  });
});
