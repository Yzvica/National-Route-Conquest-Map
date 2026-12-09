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
