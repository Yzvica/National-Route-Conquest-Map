import { describe, expect, it } from "vitest";
import {
  aggregateSpeeds,
  BASE_KMH,
  clockText,
  durationText,
  edgeKmh,
  isHoliday,
  planTimes,
  roadClass,
  scaleTimes,
  segmentSpeeds,
  timeBand,
  withBreaks,
} from "./travelTime";
import type { Segment, TrackPoint } from "./types";

/** 日本時間の日時(UNIX ミリ秒) */
const jst = (s: string) => new Date(`${s}+09:00`).getTime();

const seg = (id: string, cats: Segment["cats"], coords: [number, number][], len: number): Segment => ({ id, routes: ["1"], cats, len, coords });

describe("時間帯", () => {
  it("土日・祝日・振替休日・年末年始・お盆を休みにする", () => {
    expect(isHoliday(jst("2026-12-07T10:00:00"))).toBe(false); // 月
    expect(isHoliday(jst("2026-12-06T10:00:00"))).toBe(true); // 日
    expect(isHoliday(jst("2026-11-23T10:00:00"))).toBe(true); // 勤労感謝の日(月)
    expect(isHoliday(jst("2026-01-12T10:00:00"))).toBe(true); // 成人の日(第2月曜)
    expect(isHoliday(jst("2026-09-21T10:00:00"))).toBe(true); // 敬老の日
    expect(isHoliday(jst("2026-09-22T10:00:00"))).toBe(true); // 敬老の日と秋分の日にはさまれた日
    expect(isHoliday(jst("2026-09-23T10:00:00"))).toBe(true); // 秋分の日
    expect(isHoliday(jst("2026-03-20T10:00:00"))).toBe(true); // 春分の日
    expect(isHoliday(jst("2026-05-06T10:00:00"))).toBe(true); // 振替休日(5/3 が日曜)
    expect(isHoliday(jst("2026-12-29T10:00:00"))).toBe(true);
    expect(isHoliday(jst("2026-08-14T10:00:00"))).toBe(true);
    expect(isHoliday(jst("2026-08-17T10:00:00"))).toBe(false);
  });

  it("平日の昼・朝夕・休日の昼・夜に分ける(日本時間)", () => {
    expect(timeBand(jst("2026-12-07T10:00:00"))).toBe(0);
    expect(timeBand(jst("2026-12-07T08:00:00"))).toBe(1);
    expect(timeBand(jst("2026-12-07T18:30:00"))).toBe(1);
    expect(timeBand(jst("2026-12-06T12:00:00"))).toBe(2);
    expect(timeBand(jst("2026-12-07T23:00:00"))).toBe(3);
    expect(timeBand(jst("2026-12-06T20:00:00"))).toBe(3);
  });
});

describe("ログの区間ごとの速さ", () => {
  // 東へまっすぐ 1km の国道(500m ずつ2区間)と、すぐ北を南北に走る県道
  const lat = 35.5;
  const m = 1 / (111_320 * Math.cos((lat * Math.PI) / 180));
  const a = seg("w1-0", ["main"], [[139, lat], [139 + 500 * m, lat]], 500);
  const b = seg("w1-1", ["main"], [[139 + 500 * m, lat], [139 + 1000 * m, lat]], 500);
  const cross = seg("p2-0", ["general"], [[139 + 250 * m, lat - 0.002], [139 + 250 * m, lat + 0.002]], 440);

  it("近くを同じ向きに走った区間に振り分け、走った長さ/時間を速さにする。止まっていた時間も入れる", () => {
    const t0 = jst("2026-12-07T10:00:00");
    const track: TrackPoint[] = [];
    // 最初の 500m は 10m/秒(36km/h)
    for (let i = 0; i <= 50; i++) track.push({ lat, lon: 139 + i * 10 * m, time: t0 + i * 1000 });
    // 区間の境目の手前で 50 秒止まる
    for (let k = 1; k <= 50; k++) track.push({ lat, lon: 139 + 500 * m, time: t0 + (50 + k) * 1000 });
    // 残りの 500m は 20m/秒(72km/h)
    for (let i = 1; i <= 25; i++) track.push({ lat, lon: 139 + (500 + i * 20) * m, time: t0 + (100 + i) * 1000 });
    const r = segmentSpeeds(track, [a, b, cross]);
    expect(Object.keys(r).sort()).toEqual(["w1-0", "w1-1"]);
    // 最初の区間は 500m を 50秒 + 止まっていた 50秒 → 18km/h
    expect(r["w1-0"][0]).toBeCloseTo(18, 0);
    expect(r["w1-0"][1]).toBe(0);
    expect(r["w1-0"][2]).toBe(3);
    expect(r["w1-1"][0]).toBeCloseTo(72, 0);
  });

  it("長く止めていた時間(休憩)は数えない", () => {
    const t0 = jst("2026-12-07T10:00:00");
    const track: TrackPoint[] = [];
    for (let i = 0; i <= 25; i++) track.push({ lat, lon: 139 + i * 10 * m, time: t0 + i * 1000 });
    // 10 分止まる(1秒おき)
    for (let k = 1; k <= 600; k++) track.push({ lat, lon: 139 + 250 * m, time: t0 + (25 + k) * 1000 });
    for (let i = 1; i <= 25; i++) track.push({ lat, lon: 139 + (250 + i * 10) * m, time: t0 + (625 + i) * 1000 });
    const r = segmentSpeeds(track, [a]);
    // 500m を 50秒走って 180秒まで止まった分 → 約 7.8km/h(10分ぶんを入れれば 2.7km/h)
    expect(r["w1-0"][0]).toBeGreaterThan(7);
    expect(r["w1-0"][0]).toBeLessThan(9);
  });

  it("時刻のないログは数えない", () => {
    expect(segmentSpeeds([{ lat, lon: 139 }, { lat, lon: 139.001 }], [a])).toEqual({});
  });
});

describe("速さのまとめと見積もり", () => {
  const s = seg("w1-0", ["main"], [], 1000);
  const other = seg("w9-0", ["main"], [], 1000);

  it("自分のログの速さに寄せ、走っていない区間は道の種類の倍率で直す", () => {
    const logs = Array.from({ length: 3 }, () => ({ "w1-0": [20, 0, 3, 1000] as [number, 0, 3, number] }));
    const p = aggregateSpeeds(logs);
    expect(p.seg["w1-0"]).toEqual([[0, 20, 3]]);
    // 3回 20km/h と目安(40 × 倍率)の加重
    const prior = BASE_KMH[3] * p.cls[3][0];
    expect(edgeKmh(s, 0, p)).toBeCloseTo((20 * 3 + prior) / 4, 5);
    // 国道を 3km しか走っていないので、倍率は目安(1)に少しだけ寄る
    expect(p.cls[3][0]).toBeLessThan(1);
    expect(p.cls[3][0]).toBeGreaterThan(0.85);
    expect(edgeKmh(other, 0, p)).toBeCloseTo(prior, 5);
    // ほかの時間帯は、時間帯の違いを直して使う
    expect(edgeKmh(s, 1, p)).toBeLessThan(edgeKmh(s, 0, p));
  });

  it("ログがなければ道の種類と時間帯の目安", () => {
    expect(edgeKmh(s, 0)).toBe(40);
    expect(edgeKmh(s, 1)).toBeCloseTo(40 * 0.82, 5);
    expect(edgeKmh(seg("x", ["expressway"], [], 1), 0)).toBe(85);
    expect(roadClass(seg("x", ["major"], [], 1))).toBe(4);
  });

  it("道筋の各点に着く秒数を積み上げる。Google の時間に合わせられる。休憩を足せる", () => {
    const acc = [0, 1000, 2000];
    const t = planTimes(acc, [s, seg("e", ["expressway"], [], 1000)], jst("2026-12-07T10:00:00"));
    expect(t.t[1]).toBeCloseTo(90, 5);
    expect(t.total).toBeCloseTo(90 + 1000 / (85 / 3.6), 5);
    const g = scaleTimes(acc, t, [{ from: 0, to: 2000, sec: t.total * 2 }]);
    expect(g.total).toBeCloseTo(t.total * 2, 5);
    expect(g.t[1]).toBeCloseTo(180, 5);
    const br = withBreaks({ t: [0, 3600, 7200, 7300, 15000], total: 15000 }, 7200, 600);
    expect(br.t).toEqual([0, 3600, 7200, 7900, 16200]);
  });

  it("時間の書き方", () => {
    expect(durationText(35 * 60)).toBe("35分");
    expect(durationText(125 * 60)).toBe("2時間05分");
    const d = jst("2026-12-07T23:00:00");
    expect(clockText(d)).toBe("23:00");
    expect(clockText(d + 2 * 3600_000, d)).toBe("12/8 1:00");
  });
});
