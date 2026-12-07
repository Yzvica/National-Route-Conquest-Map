// ナビの所要時間。道の種類ごとの速さを、自分の走行ログで実際に出ていた速さと時間帯(平日朝夕・休日・夜)で直して見積もる。
// MiniPC のサーバーが保存したログから区間ごとの速さを数え(segmentSpeeds → aggregateSpeeds)、
// 画面はそのまとめ(SpeedProfile)を使って、出発日時から道筋の各点に着く時刻を出す(planTimes)。
// 渋滞・事故・工事など、その日だけのことは分からないので目安。
import { distance, PointGrid } from "./geo";
import { angleDiff, samplePointsWithDir } from "./matcher";
import type { LonLat, Segment, TrackPoint } from "./types";

/** 時間帯: 0 平日の昼 / 1 平日の朝夕 / 2 休日の昼 / 3 夜 */
export type Band = 0 | 1 | 2 | 3;
export const BAND_LABELS = ["平日の昼", "平日の朝夕", "休日の昼", "夜"] as const;

/**
 * 道の種類: 0 高速自動車国道 / 1 都市高速 / 2 自動車専用道路・有料道路 / 3 国道 / 4 主要地方道 / 5 一般都道府県道 / 6 旧道・点線国道など
 */
export type RoadClass = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export const CLASS_COUNT = 7;
/** 道の種類ごとの、ふだんの速さ(km/h。信号待ちなども含めた平均) */
export const BASE_KMH = [85, 55, 60, 40, 34, 30, 25];
/** 時間帯ごとの速さの倍率(自分のログがないときに使う)。高速の類(0〜2)と下の道(3〜6) */
export const DEFAULT_BAND_FACTOR = {
  exp: [1, 0.9, 0.9, 1.05],
  local: [1, 0.82, 0.95, 1.15],
};
/** 一般道(Google に任せる点線の区間)の速さ。長さを直線で数えているので、道のりの分だけ遅くしてある */
export const FREE_KMH = 20;
/** 一般道のうち、道のりを調べてその道の形にした区間の速さ(長さが道のりなので、直線の FREE_KMH ×1.3) */
export const ROAD_KMH = 26;
/** 高速道路のランプ・JCT */
export const RAMP_KMH = 40;
/** データの道どうしの短いつなぎ */
export const LINK_KMH = 20;

const JST = 9 * 3600_000;

export function roadClass(s: Segment): RoadClass {
  const c = s.cats;
  if (c.includes("expressway")) return 0;
  if (c.includes("urban")) return 1;
  if (c.includes("motorroad") || c.includes("toll")) return 2;
  if (c.includes("old") || c.includes("dotted") || c.includes("ferry")) return 6;
  if (c.includes("major")) return 4;
  if (c.includes("general")) return 5;
  return 3;
}

const isExpClass = (c: number) => c <= 2;

/** 春分・秋分の日(1980〜2099 年の近似式) */
function equinox(y: number, autumn: boolean): number {
  const base = autumn ? 23.2488 : 20.8431;
  return Math.floor(base + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));
}

/** その月の n 回目の月曜日 */
function nthMonday(y: number, m: number, n: number): number {
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  return 1 + ((8 - first) % 7) + (n - 1) * 7;
}

/** 国民の祝日(振替休日を除く)か。m は 1〜12 */
function isNationalHoliday(y: number, m: number, d: number): boolean {
  const fixed: Record<number, number[]> = { 1: [1], 2: [11, 23], 4: [29], 5: [3, 4, 5], 8: [11], 11: [3, 23] };
  if (fixed[m]?.includes(d)) return true;
  if (m === 1 && d === nthMonday(y, 1, 2)) return true;
  if (m === 3 && d === equinox(y, false)) return true;
  if (m === 7 && d === nthMonday(y, 7, 3)) return true;
  if (m === 9 && (d === nthMonday(y, 9, 3) || d === equinox(y, true))) return true;
  if (m === 10 && d === nthMonday(y, 10, 2)) return true;
  // 敬老の日と秋分の日にはさまれた日
  if (m === 9 && d === nthMonday(y, 9, 3) + 1 && d + 1 === equinox(y, true)) return true;
  return false;
}

/**
 * 休みの日(土日・祝日・振替休日、それに道が混み方の似る年末年始 12/29〜1/3 とお盆 8/13〜16)か。
 * ms は UNIX ミリ秒(日本時間で数える)
 */
export function isHoliday(ms: number): boolean {
  const t = new Date(ms + JST);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth() + 1;
  const d = t.getUTCDate();
  const wd = t.getUTCDay();
  if (wd === 0 || wd === 6) return true;
  if ((m === 12 && d >= 29) || (m === 1 && d <= 3) || (m === 8 && d >= 13 && d <= 16)) return true;
  if (isNationalHoliday(y, m, d)) return true;
  // 振替休日: 日曜の祝日から続く祝日の次の平日
  for (let k = 1; k <= 3; k++) {
    const p = new Date(Date.UTC(y, m - 1, d - k));
    if (!isNationalHoliday(p.getUTCFullYear(), p.getUTCMonth() + 1, p.getUTCDate())) break;
    if (p.getUTCDay() === 0) return true;
  }
  return false;
}

/** その時刻の時間帯(日本時間) */
export function timeBand(ms: number): Band {
  const h = new Date(ms + JST).getUTCHours();
  if (isHoliday(ms)) return h >= 8 && h < 19 ? 2 : 3;
  if (h >= 9 && h < 17) return 0;
  if ((h >= 7 && h < 9) || (h >= 17 && h < 20)) return 1;
  return 3;
}

// ---- 1本のログの、区間ごとの速さ(MiniPC のサーバーで数える) ----

/** 1本のログで数えた区間の速さ [km/h, 時間帯, 道の種類, 走った長さ m] */
export type SegSpeed = [number, Band, RoadClass, number];

/** 2点の間がこれより長く空いていたら、止めていた・記録が途切れたとみなして数えない(秒) */
const MAX_DT = 60;
/** 止まったままの時間は、ひと続きでこれまでだけ数える(信号待ち・渋滞)。それより長いのは休憩とみなす(秒) */
const MAX_STOP = 180;
/** これより動いていなければ止まっているとみなす(m/秒) */
const STOP_MS = 0.7;
/** 区間のこの割合以上を走ったときだけ、その区間の速さにする */
const MIN_COVER = 0.6;

function bearing(a: LonLat, b: LonLat): number {
  const k = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180));
  return Math.atan2(b[1] - a[1], (b[0] - a[0]) * k);
}

/**
 * ログの点の間ごとに、近くを同じ向きに通る区間(segs。判定で走ったとされた区間)に振り分け、
 * 区間ごとに「走った長さ / かかった時間」を求める。時刻のないログは何も返さない
 */
export function segmentSpeeds(track: TrackPoint[], segs: Segment[]): Record<string, SegSpeed> {
  const out: Record<string, SegSpeed> = {};
  if (track.length < 2 || !segs.length || track[0].time === undefined) return out;
  const grid = new PointGrid<{ si: number; dir: number }>(40, track[0].lat);
  segs.forEach((s, si) => {
    for (const p of samplePointsWithDir(s.coords, 15)) grid.add(p.p, { si, dir: p.dir });
  });
  const sum = segs.map(() => ({ d: 0, t: 0, start: -1 }));
  let last = -1;
  let lastTime = -Infinity;
  let stopped = 0;
  const maxAngle = (45 * Math.PI) / 180;
  for (let i = 1; i < track.length; i++) {
    const pa = track[i - 1];
    const pb = track[i];
    if (pa.time === undefined || pb.time === undefined) continue;
    const dt = (pb.time - pa.time) / 1000;
    if (dt <= 0 || dt > MAX_DT) {
      stopped = 0;
      continue;
    }
    const a: LonLat = [pa.lon, pa.lat];
    const b: LonLat = [pb.lon, pb.lat];
    const d = distance(a, b);
    if (d / dt > 200 / 3.6) continue;
    let si = -1;
    if (d / dt < STOP_MS) {
      stopped += dt;
      if (stopped > MAX_STOP) continue;
      // 止まっている間は、直前に走っていた区間のこととする
      if (last >= 0 && pa.time - lastTime < 30_000) si = last;
    } else {
      stopped = 0;
      const mid: LonLat = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const h = d >= 3 ? bearing(a, b) : NaN;
      let best = 31;
      for (const e of grid.near(mid, 30)) {
        if (!Number.isNaN(h) && !Number.isNaN(e.v.dir) && angleDiff(h, e.v.dir) > maxAngle) continue;
        if (e.d < best) {
          best = e.d;
          si = e.v.si;
        }
      }
    }
    if (si < 0) continue;
    const s = sum[si];
    if (s.start < 0) s.start = pa.time;
    s.d += d;
    s.t += dt;
    last = si;
    lastTime = pb.time;
  }
  segs.forEach((seg, si) => {
    const s = sum[si];
    if (s.t <= 0 || s.d < seg.len * MIN_COVER) return;
    const kmh = Math.min(130, Math.max(3, (s.d / s.t) * 3.6));
    out[seg.id] = [Math.round(kmh * 10) / 10, timeBand(s.start), roadClass(seg), Math.round(s.d)];
  });
  return out;
}

// ---- 全部のログのまとめ ----

/**
 * 区間ごと・時間帯ごとの速さのまとめ。
 * seg: 区間ID → [[時間帯, km/h, 回数], ...]
 * cls: 道の種類 → 時間帯ごとの「ふだんの速さ(BASE_KMH)に対する、自分の速さの倍率」(自分のログが少なければ DEFAULT_BAND_FACTOR に寄せる)
 */
export interface SpeedProfile {
  v: 1;
  generatedAt: string;
  logs: number;
  seg: Record<string, [Band, number, number][]>;
  cls: number[][];
  /** 道の種類 × 時間帯ごとの、数えた長さ(km) */
  km: number[][];
}

/** 道の種類・時間帯ごとに、これだけ走っていれば自分の倍率をそのまま使う(km) */
const FULL_KM = 30;

export function defaultFactor(c: number, b: number): number {
  return (isExpClass(c) ? DEFAULT_BAND_FACTOR.exp : DEFAULT_BAND_FACTOR.local)[b];
}

export function aggregateSpeeds(logs: Record<string, SegSpeed>[], now = new Date()): SpeedProfile {
  const acc = new Map<string, { t: number; d: number; n: number }[]>();
  // 道の種類 × 時間帯: ふだんの速さでかかる時間と、実際にかかった時間
  const base = Array.from({ length: CLASS_COUNT }, () => [0, 0, 0, 0]);
  const real = Array.from({ length: CLASS_COUNT }, () => [0, 0, 0, 0]);
  const km = Array.from({ length: CLASS_COUNT }, () => [0, 0, 0, 0]);
  for (const log of logs) {
    for (const [id, v] of Object.entries(log)) {
      const [kmh, b, c, d] = v;
      if (!(kmh > 0) || !(d > 0) || b < 0 || b > 3 || c < 0 || c >= CLASS_COUNT) continue;
      let a = acc.get(id);
      if (!a) acc.set(id, (a = [0, 1, 2, 3].map(() => ({ t: 0, d: 0, n: 0 }))));
      const t = d / (kmh / 3.6);
      a[b].t += t;
      a[b].d += d;
      a[b].n++;
      base[c][b] += d / (BASE_KMH[c] / 3.6);
      real[c][b] += t;
      km[c][b] += d / 1000;
    }
  }
  const seg: SpeedProfile["seg"] = {};
  for (const [id, a] of acc) {
    const list: [Band, number, number][] = [];
    a.forEach((x, b) => {
      if (x.n) list.push([b as Band, Math.round((x.d / x.t) * 36) / 10, x.n]);
    });
    seg[id] = list;
  }
  const cls = base.map((row, c) =>
    row.map((bt, b) => {
      const def = defaultFactor(c, b);
      if (!(real[c][b] > 0)) return def;
      const mine = Math.min(1.5, Math.max(0.5, bt / real[c][b]));
      const w = Math.min(1, km[c][b] / FULL_KM);
      return Math.round((mine * w + def * (1 - w)) * 1000) / 1000;
    }),
  );
  return { v: 1, generatedAt: now.toISOString(), logs: logs.length, seg, cls, km: km.map((r) => r.map((v) => Math.round(v * 10) / 10)) };
}

// ---- 道筋の所要時間 ----

/** 道筋の辺の中身: データの区間 / 一般道 / ランプ / つなぎ */
export type EdgeKind = Segment | "free" | "road" | "ramp" | "link";

/** その辺を走る速さ(km/h)。profile がなければ道の種類と時間帯だけで決める */
export function edgeKmh(e: EdgeKind, band: Band, profile?: SpeedProfile | null): number {
  if (e === "free") return FREE_KMH * defaultFactor(3, band);
  if (e === "road") return ROAD_KMH * defaultFactor(3, band);
  if (e === "ramp") return RAMP_KMH;
  if (e === "link") return LINK_KMH;
  const c = roadClass(e);
  const factor = (b: number) => profile?.cls[c]?.[b] ?? defaultFactor(c, b);
  const prior = BASE_KMH[c] * factor(band);
  const mine = profile?.seg[e.id];
  if (!mine?.length) return prior;
  // その時間帯に走ったことがあれば、走った回数に応じて自分の速さに寄せる(1回なら半々)
  const same = mine.find((m) => m[0] === band);
  if (same) return (same[1] * same[2] + prior) / (same[2] + 1);
  // ほかの時間帯だけなら、時間帯の違いの分を直して使う(少し控えめに)
  let sum = 0;
  let n = 0;
  for (const [b, v, k] of mine) {
    sum += v * (factor(band) / factor(b)) * k;
    n += k;
  }
  return ((sum / n) * n + prior) / (n + 1);
}

/** 所要時間の結果 */
export interface PlanTimes {
  /** 道筋の各点に着くまでの秒数 */
  t: number[];
  /** 全体の秒数 */
  total: number;
}

/**
 * 道筋(path・acc)の各点に着く時刻を、出発時刻 depart から順に見積もる。
 * edges[k] は path[k]→path[k+1] の辺の中身。走っているうちに時間帯が変われば、その先は変わった時間帯の速さにする
 */
export function planTimes(acc: number[], edges: EdgeKind[], depart: number, profile?: SpeedProfile | null): PlanTimes {
  const t = [0];
  let band = timeBand(depart);
  let bandAt = depart;
  for (let k = 0; k + 1 < acc.length; k++) {
    const now = depart + t[k] * 1000;
    // 時間帯は 5 分おきに見直す(点ごとに日付を数えると遅い)
    if (now - bandAt > 300_000) {
      band = timeBand(now);
      bandAt = now;
    }
    const e = edges[k] ?? "link";
    const v = Math.max(3, edgeKmh(e, band, profile)) / 3.6;
    t.push(t[k] + (acc[k + 1] - acc[k]) / v);
  }
  return { t, total: t[t.length - 1] };
}

/** 秒を「2時間05分」「35分」にする */
export function durationText(sec: number): string {
  const m = Math.max(0, Math.round(sec / 60));
  if (m < 60) return `${m}分`;
  return `${Math.floor(m / 60)}時間${String(m % 60).padStart(2, "0")}分`;
}

/** UNIX ミリ秒を日本時間の「15:40」(日付が出発と違えば「12/7 15:40」)にする */
export function clockText(ms: number, depart?: number): string {
  const t = new Date(ms + JST);
  const hm = `${t.getUTCHours()}:${String(t.getUTCMinutes()).padStart(2, "0")}`;
  if (depart === undefined) return hm;
  const d = new Date(depart + JST);
  const sameDay = d.getUTCFullYear() === t.getUTCFullYear() && d.getUTCMonth() === t.getUTCMonth() && d.getUTCDate() === t.getUTCDate();
  return sameDay ? hm : `${t.getUTCMonth() + 1}/${t.getUTCDate()} ${hm}`;
}

/**
 * 区間ごとにかかる時間を、ほかで分かった時間(Google の渋滞予測など)に合わせて伸び縮みさせる。
 * parts は道筋の距離 [from, to](m)とその間の秒数。区間の中では、元の時間の割合のまま配る
 */
export function scaleTimes(acc: number[], t: PlanTimes, parts: { from: number; to: number; sec: number }[]): PlanTimes {
  const out = t.t.slice();
  const idx = (m: number) => {
    let k = 0;
    while (k < acc.length - 1 && acc[k] < m - 0.5) k++;
    return k;
  };
  // 各点の「その点の手前の辺の時間」を倍率で直して、積み上げ直す
  const dt = t.t.map((v, k) => (k ? v - t.t[k - 1] : 0));
  for (const p of parts) {
    const a = idx(p.from);
    const b = idx(p.to);
    const own = t.t[b] - t.t[a];
    if (!(own > 0) || !(p.sec > 0)) continue;
    const f = p.sec / own;
    for (let k = a + 1; k <= b; k++) dt[k] *= f;
  }
  for (let k = 1; k < out.length; k++) out[k] = out[k - 1] + dt[k];
  return { t: out, total: out[out.length - 1] };
}

/** 走った時間 every 秒ごとに min 秒の休憩を入れる(着く時刻にだけ足す。着いた所での休憩は入れない) */
export function withBreaks(t: PlanTimes, every: number, rest: number): PlanTimes {
  if (!(every > 0) || !(rest > 0)) return t;
  const out = t.t.map((v) => v + Math.max(0, Math.ceil(v / every - 1e-9) - 1) * rest);
  return { t: out, total: out[out.length - 1] };
}
