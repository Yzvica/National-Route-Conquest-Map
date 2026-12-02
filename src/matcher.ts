import { distance, PointGrid } from "./geo";
import type { RoadLayers } from "./layers";
import type { Coverage, LonLat, RouteData, TrackPoint } from "./types";

/** 区間・トンネルの ID("w123-4"・"p123-4"・"t123")から OSM の way の番号を取り出す */
export function wayOf(id: string): string {
  return id.replace(/^[a-z]+/, "").replace(/-\d+$/, "");
}

export interface MatchOptions {
  /** 道路からこの距離以内を通っていれば「通った」とみなす(m) */
  tolerance: number;
  /** 区間の何割以上を通れば100%扱いにするか */
  fullThreshold: number;
  /** ログの点と点の間がこの距離以内なら直線で補間する(m)。トンネル等で途切れたログを埋める */
  maxGap: number;
  /** 補間するときの上限速度(km/h)。これより速い移動は別の移動手段や飛びとみなす */
  maxSpeedKmh: number;
  /** トンネルの坑口判定の半径(m) */
  portalRadius: number;
  /**
   * 道路の向きとログの進んでいた向きの差がこれ(度)以下のときだけ、その道路を通ったとみなす。
   * 立体交差・交差点で横切っただけの道路(国道の上を通る高速道路など)を走ったことにしないため
   */
  maxAngle: number;
}

export const DEFAULT_OPTIONS: MatchOptions = {
  tolerance: 30,
  fullThreshold: 0.8,
  maxGap: 2000,
  maxSpeedKmh: 200,
  portalRadius: 80,
  maxAngle: 45,
};

const SAMPLE_STEP = 20;
const DENSIFY_STEP = 10;
const MIN_HIT_METERS = 50;
/** 区間の端どうしがこれ以内なら、つながっているとみなす(m) */
const JOINT_RADIUS = 3;
const COARSE = 500;
/** 進んでいた向きを、前後この距離(m)の点から求める */
const HEADING_SPAN = 20;
/** 前後の点がこれより近ければ止まっていたとみなし、向きは使わない */
const MIN_HEADING_SPAN = 8;
/** 前後の点の直線距離が、その間の道のりのこの割合より短ければ、ふらついているとみなし向きは使わない */
const MIN_STRAIGHTNESS = 0.75;

/** 2点の間をどうつなぐか。near: 近いのでそのまま / fill: 直線で補間する / break: 別の移動とみなして切る */
function legKind(pa: TrackPoint, pb: TrackPoint, d: number, opt: MatchOptions): "near" | "fill" | "break" {
  if (d <= DENSIFY_STEP) return "near";
  if (d > opt.maxGap) return "break";
  if (pa.time !== undefined && pb.time !== undefined) {
    const sec = (pb.time - pa.time) / 1000;
    if (sec <= 0 || (d / sec) * 3.6 > opt.maxSpeedKmh) return "break";
  }
  return "fill";
}

/** 補間したひと続きの点列。raw[k] はその点のもとになったログの点の番号(補間した点は、次のログの点の番号) */
export interface DenseRun {
  pts: LonLat[];
  raw: number[];
  /** 補間で足した点か */
  filled: boolean[];
}

/** ログの点の間を補間して、DENSIFY_STEP 間隔の点列にする。補間できない飛びで切った、ひと続きの点列のリストを返す */
export function densify(track: TrackPoint[], opt: MatchOptions): DenseRun[] {
  const runs: DenseRun[] = [];
  let run: DenseRun = { pts: [], raw: [], filled: [] };
  for (let i = 0; i < track.length; i++) {
    const b: LonLat = [track[i].lon, track[i].lat];
    if (i > 0) {
      const pa = track[i - 1];
      const a: LonLat = [pa.lon, pa.lat];
      const d = distance(a, b);
      const kind = legKind(pa, track[i], d, opt);
      if (kind === "break") {
        runs.push(run);
        run = { pts: [], raw: [], filled: [] };
      } else if (kind === "fill") {
        const n = Math.floor(d / DENSIFY_STEP);
        for (let k = 1; k <= n; k++) {
          const f = k / (n + 1);
          run.pts.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
          run.raw.push(i);
          run.filled.push(true);
        }
      }
    }
    run.pts.push(b);
    run.raw.push(i);
    run.filled.push(false);
  }
  runs.push(run);
  return runs.filter((r) => r.pts.length > 0);
}

export function densifyRuns(track: TrackPoint[], opt: MatchOptions): LonLat[][] {
  return densify(track, opt).map((r) => r.pts);
}

/**
 * 向き(東を0とした角度、ラジアン)。上り下りは区別しないので、比べるときは angleDiff を使う。
 * 緯度による東西の縮みだけ補正した平面の近似
 */
function bearing(a: LonLat, b: LonLat): number {
  const k = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180));
  return Math.atan2(b[1] - a[1], (b[0] - a[0]) * k);
}

/** 2つの向きの差(0〜π/2)。逆向きは同じ向きとみなす */
export function angleDiff(a: number, b: number): number {
  let d = Math.abs(a - b) % Math.PI;
  if (d > Math.PI / 2) d = Math.PI - d;
  return d;
}

/**
 * ひと続きの点列の各点で、進んでいた向きを求める。前後 HEADING_SPAN m ずつの点を結んだ向きにして
 * GPS のふらつきをならす。止まっていて向きが分からない点は NaN
 */
export function headings(run: LonLat[]): number[] {
  const cum = [0];
  for (let i = 1; i < run.length; i++) cum.push(cum[i - 1] + distance(run[i - 1], run[i]));
  const out: number[] = [];
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < run.length; i++) {
    while (cum[i] - cum[lo] > HEADING_SPAN) lo++;
    if (hi < i) hi = i;
    while (hi < run.length - 1 && cum[hi] - cum[i] < HEADING_SPAN) hi++;
    // 止まっている間の GPS のふらつきは、道のりのわりに前後の点が近い(まっすぐ進んでいない)
    const chord = distance(run[lo], run[hi]);
    out.push(chord < MIN_HEADING_SPAN || chord < (cum[hi] - cum[lo]) * MIN_STRAIGHTNESS ? NaN : bearing(run[lo], run[hi]));
  }
  return out;
}

/** 線上に step メートルおきの点を取り、その場所での線の向きも返す(両端を含む) */
export function samplePointsWithDir(coords: LonLat[], step: number): { p: LonLat; dir: number }[] {
  const out: { p: LonLat; dir: number }[] = [];
  const dirOf = (i: number) => bearing(coords[i - 1], coords[i]);
  if (coords.length < 2) return coords.map((p) => ({ p, dir: NaN }));
  out.push({ p: coords[0], dir: dirOf(1) });
  let carry = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const d = distance(a, b);
    const dir = dirOf(i);
    let t = step - carry;
    while (t < d) {
      const f = t / d;
      out.push({ p: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], dir });
      t += step;
    }
    carry = d - (t - step);
  }
  const last = coords[coords.length - 1];
  const prev = out[out.length - 1].p;
  if (prev[0] !== last[0] || prev[1] !== last[1]) out.push({ p: last, dir: dirOf(coords.length - 1) });
  return out;
}

/**
 * トンネルは GPS が飛ぶので、中の点ではなく「両方の坑口の近くを、
 * 短い時間差(またはログ上で連続して)通ったか」で判定する。
 */
function tunnelPassed(
  grid: PointGrid<number>,
  track: TrackPoint[],
  a: LonLat,
  b: LonLat,
  len: number,
  opt: MatchOptions,
): boolean {
  const nearA = grid.near(a, opt.portalRadius).map((e) => e.v);
  if (nearA.length === 0) return false;
  const nearB = grid.near(b, opt.portalRadius).map((e) => e.v);
  for (const i of nearA) {
    for (const j of nearB) {
      const ti = track[i].time;
      const tj = track[j].time;
      if (ti !== undefined && tj !== undefined) {
        // 渋滞で時速7kmまで落ちても通過とみなせる幅を持たせる
        const limit = (len / 2 + 300) * 1000;
        if (Math.abs(ti - tj) <= limit) return true;
      } else if (Math.abs(i - j) <= Math.max(50, len / 20)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 1本のログで、各区間を何割走ったかを求める。
 * layers(classifyTrack の結果)を渡すと、高速道路のデータは高速道路の上と判定したログの点だけで、
 * 国道・都道府県道のデータは下の道と判定した点だけで判定する(高架の高速と下の国道を取り違えないため)。
 * 両方のデータにある同じ道(国道の自動車専用道路など)は、どちらのデータでも高速道路の上と判定した点だけで判定する
 * (すぐ横を並んで走る一般道の点で、自動車専用道路を走ったことにしないため)
 */
export function matchTrack(
  data: RouteData,
  track: TrackPoint[],
  opt: MatchOptions = DEFAULT_OPTIONS,
  layers?: RoadLayers,
): Coverage {
  const result: Coverage = new Map();
  if (track.length === 0) return result;
  const role = data.kind === "expressway" ? 1 : 0;
  const sharedWays = layers && (role === 1 ? layers.genWays : layers.expWays);
  const isShared = (id: string) => !!sharedWays?.has(wayOf(id));

  // 補間したログの点と、そこで進んでいた向き。layers があれば、このデータの側(高速道路か下の道か)の点だけ dense に入れる
  const dense = new PointGrid<number>(Math.max(opt.tolerance, 50));
  const other = new PointGrid<number>(Math.max(opt.tolerance, 50));
  // ログから遠い区間をまとめて飛ばすための粗いマス(区間は 200m 前後なので、端から COARSE m 以内を見れば足りる)
  const coarse = new PointGrid<null>(COARSE);
  densify(track, opt).forEach((run, r) => {
    const hs = headings(run.pts);
    const st = layers?.dense[r];
    run.pts.forEach((p, i) => {
      (st && st[i] !== role ? other : dense).add(p, hs[i]);
      coarse.add(p, null);
    });
  });
  const maxAngle = (opt.maxAngle * Math.PI) / 180;

  const raw = new PointGrid<number>(Math.max(opt.portalRadius, 50));
  // 両方のデータにある同じ道のトンネルは、高速道路の上と判定した点で判定する
  const rawShared = layers && role === 0 ? new PointGrid<number>(Math.max(opt.portalRadius, 50)) : raw;
  track.forEach((p, i) => {
    if (!layers || layers.raw[i] === role) raw.add([p.lon, p.lat], i);
    if (layers && role === 0 && layers.raw[i] === 1) rawShared.add([p.lon, p.lat], i);
  });

  const tunnelOk = new Map<string, boolean>();
  for (const t of data.tunnels) {
    tunnelOk.set(t.id, tunnelPassed(isShared(t.id) ? rawShared : raw, track, t.a, t.b, t.len, opt));
  }

  // 近くを、道路と同じ向き(上り下りは問わない)に進んでいたログの点があれば通ったとみなす。
  // 止まっていて向きが分からない点は使わない(前後に動いていた点があるので、それで判定できる)
  const shorts: RouteData["segments"] = [];
  const full: RouteData["segments"] = [];
  const along = (dir: number) => (h: number) => !Number.isNaN(h) && (Number.isNaN(dir) || angleDiff(h, dir) <= maxAngle);
  for (const seg of data.segments) {
    if (seg.tunnel && tunnelOk.get(seg.tunnel)) {
      result.set(seg.id, 1);
      full.push(seg);
      continue;
    }
    if (seg.len + opt.tolerance <= COARSE && !coarse.hasNear(seg.coords[0], COARSE)) continue;
    const shared = layers !== undefined && isShared(seg.id);
    const samples = samplePointsWithDir(seg.coords, SAMPLE_STEP);
    let hit = 0;
    for (const s of samples) {
      const ok = along(s.dir);
      // 両方のデータにある同じ道は、高速道路の上の点(高速道路のデータなら dense、国道などのデータなら other)で判定する
      if ((shared && role === 0 ? other : dense).some(s.p, opt.tolerance, ok)) hit++;
    }
    // 交差点で隣の区間の端に触れただけ、のようなものは数えない
    if (hit * SAMPLE_STEP < MIN_HIT_METERS) {
      // ただし MIN_HIT_METERS より短い区間(交差点や橋で切れた 20m 足らずの区間)は、全体を通っていても数えられないので、
      // あとで「両端とも、通った区間につながっているか」で決める
      if (hit > 0 && hit === samples.length) shorts.push(seg);
      continue;
    }
    const ratio = hit / samples.length;
    result.set(seg.id, ratio >= opt.fullThreshold ? 1 : ratio);
    if (ratio >= opt.fullThreshold) full.push(seg);
  }
  for (const id of shortsPassed(shorts, full)) result.set(id, 1);
  return result;
}

/**
 * 短すぎて普通には数えられない区間のうち、両端とも、通った区間(または同じく残った短い区間)につながっているものを返す。
 * 片方の端が通っていない区間につながっている短い区間(交差点の先へ続く道の入り口など)は外し、
 * 外したことでつながりが切れた短い区間も外す、をくり返す
 */
export function shortsPassed(shorts: RouteData["segments"], full: RouteData["segments"]): string[] {
  if (shorts.length === 0) return [];
  const ends = new PointGrid<number>(50);
  const all = [...full, ...shorts];
  all.forEach((s, i) => {
    ends.add(s.coords[0], i);
    ends.add(s.coords[s.coords.length - 1], i);
  });
  const alive = new Set(all.map((_, i) => i));
  const linked = (i: number, p: LonLat) => ends.some(p, JOINT_RADIUS, (j) => j !== i && alive.has(j));
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = full.length; i < all.length; i++) {
      if (!alive.has(i)) continue;
      const c = all[i].coords;
      if (!linked(i, c[0]) || !linked(i, c[c.length - 1])) {
        alive.delete(i);
        changed = true;
      }
    }
  }
  const out: string[] = [];
  for (let i = full.length; i < all.length; i++) if (alive.has(i)) out.push(all[i].id);
  return out;
}
