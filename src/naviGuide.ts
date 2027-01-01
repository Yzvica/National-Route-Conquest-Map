// iPhone アプリ(走行ロガー)の音声案内に渡すデータを、ナビの道筋(navi.ts の NaviPlan)から作る。
// 曲がる所(交差点で向きが変わる所)・道が変わる所・高速道路の出入りを「案内」にし、道筋の線は間引いて渡す。
// アプリは家の Wi-Fi で受け取って端末に保存し、走行中は MiniPC につながらなくても案内できる。
import { FREE_REF, dist, isExpRef, type NaviPlan } from "./navi";
import type { LonLat } from "./types";

/** 案内の種類 */
export type GuideKind = "turn" | "road" | "enterExp" | "jct" | "exitExp" | "free" | "arrive";

export interface GuideManeuver {
  /** 間引いた道筋(pts)の添字 */
  i: number;
  /** 道筋の最初からの距離(m) */
  at: number;
  kind: GuideKind;
  /** 向き(-180〜180 度。右がプラス) */
  angle: number;
  /** 読み上げる文(「300メートル先、」などはアプリが前に付ける) */
  text: string;
  /** その先の道の名前(なければ空) */
  road: string;
  /**
   * 交差点の手前の車線(OSM の turn:lanes。進む向きの左から「|」区切り、1つの車線の向きは「;」区切り)。
   * データにある所だけ。例 "left|through|through;right"
   */
  lanes?: string;
  /** lanes のうち、この案内で進むのに使える車線(左から 0 始まり)。わからなければ空 */
  use?: number[];
}

export interface NaviGuide {
  v: 1;
  name: string;
  /** 道筋の長さ(m) */
  length: number;
  /** 間引いた道筋 [緯度, 経度, 緯度, 経度, ...](小数5桁) */
  pts: number[];
  man: GuideManeuver[];
  /** 道の名前が変わる所(画面に今の道を出す) */
  roads: { i: number; name: string }[];
  /** 一般道(データにない道。アプリは Apple の経路で案内する)の区間 [始めの添字, 終わりの添字] */
  free: [number, number][];
  /** 高速道路の区間 [始めの添字, 終わりの添字] */
  exp: [number, number][];
  /** pts の各点に着くまでの秒数(地図で見積もった所要時間。休憩込み)。古いデータにはない */
  ts?: number[];
  /** 全体の秒数。古いデータにはない */
  total?: number;
}

/** 案内の向きで使える車線の向き(合うものが無ければ次の組を見る) */
function laneWants(kind: GuideKind, angle: number): string[][] {
  const a = Math.abs(angle);
  const side = angle > 0 ? "right" : "left";
  if (kind === "enterExp" || kind === "exitExp" || kind === "jct") {
    // 分かれ道: 左右だけ(ほとんど曲がらない)
    if (a < 3) return [["through", ""]];
    return [[`slight_${side}`, side], [`merge_to_${side}`, "through", ""]];
  }
  if (a < 25) return [["through", ""]];
  if (a < 55) return [[`slight_${side}`], [side, `sharp_${side}`]];
  if (a < 150) return [[side, `sharp_${side}`], [`slight_${side}`]];
  return [["reverse"], [side, `sharp_${side}`]];
}

/** 車線(turn:lanes の値)のうち、案内の向きに進める車線の添字 */
export function laneUse(lanes: string, kind: GuideKind, angle: number): number[] {
  const list = lanes.split("|").map((l) => l.split(";").map((d) => (d === "none" ? "" : d)));
  for (const want of laneWants(kind, angle)) {
    const out: number[] = [];
    list.forEach((dirs, k) => {
      if (dirs.some((d) => want.includes(d))) out.push(k);
    });
    if (out.length) return out;
  }
  return [];
}

/** 交差点で「曲がる」とみなす角度 */
export const TURN_ANGLE = 35;
/**
 * TURN_ANGLE より小さく曲がる分かれ道も、ほかの道がこちらと同じくらい(この度数の差まで)まっすぐなら案内する。
 * 道なりに見えてまっすぐ別の道へ入ってしまうため(コースは左へ21度、ほかの道は右へ13度のような所)
 */
const FORK_MARGIN = 10;
/** 分かれ道として案内する、こちらの曲がりの最小(度)と、ほかの道との向きの差の最小(度) */
const FORK_MIN = 8;
const FORK_APART = 15;
/** 向きを測る長さ(交差点の前後この m の向きを比べる) */
const ARM = 40;
/** これより近い案内はまとめる(m) */
const MERGE = 50;
/** 同じ道の途中の一般道を「道なり」とみなす長さの上限(m)と、出入りで曲がる角度の上限(度) */
const THROUGH_FREE = 600;
const THROUGH_ANGLE = 25;
/** 線を間引くときに許すずれ(m) */
const SIMPLIFY = 3;

const RAD = Math.PI / 180;

/** a から b への方位(度。北が 0、東が 90) */
function bearing(a: LonLat, b: LonLat): number {
  const x = (b[0] - a[0]) * Math.cos(((a[1] + b[1]) / 2) * RAD);
  const y = b[1] - a[1];
  return Math.atan2(x, y) / RAD;
}

const norm = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;

/** 道筋の最初から m の位置(間を補う) */
function pointAt(path: LonLat[], acc: number[], m: number): LonLat {
  if (m <= 0) return path[0];
  const end = path.length - 1;
  if (m >= acc[end]) return path[end];
  let lo = 0;
  let hi = end;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (acc[mid] <= m) lo = mid;
    else hi = mid;
  }
  const t = (m - acc[lo]) / Math.max(1e-9, acc[hi] - acc[lo]);
  return [path[lo][0] + (path[hi][0] - path[lo][0]) * t, path[lo][1] + (path[hi][1] - path[lo][1]) * t];
}

/** 道筋の m の所で向きが何度変わるか(右がプラス) */
export function turnAngle(path: LonLat[], acc: number[], m: number, arm = ARM): number {
  const p = pointAt(path, acc, m);
  const a = pointAt(path, acc, m - arm);
  const b = pointAt(path, acc, m + arm);
  if (dist(a, p) < 1 || dist(p, b) < 1) return 0;
  return norm(bearing(p, b) - bearing(a, p));
}

/**
 * 小さな角度の分かれ道か: こちらが FORK_MIN 度以上曲がり、ほかに進める道のどれかが、こちらと FORK_APART 度以上違う向きで、
 * こちらと同じくらい(FORK_MARGIN 度の差まで)かそれよりまっすぐなとき。branches は交差点から進めるほかの道の次の点
 */
export function isFork(path: LonLat[], acc: number[], m: number, angle: number, branches: LonLat[]): boolean {
  if (Math.abs(angle) < FORK_MIN || !branches.length) return false;
  const p = pointAt(path, acc, m);
  const a = pointAt(path, acc, m - ARM);
  if (dist(a, p) < 1) return false;
  const inB = bearing(a, p);
  return branches.some((q) => {
    const rel = norm(bearing(p, q) - inB);
    return Math.abs(rel) <= Math.abs(angle) + FORK_MARGIN && Math.abs(rel - angle) >= FORK_APART;
  });
}

/** ほぼまっすぐ分かれる所(高架の本線と側道・無料の自動車専用道の出口)で、前へ進む道とみなす向き(度)と、分かれたとみなす向きの差(度)・横の開き(m) */
const SPLIT_AHEAD = 35;
const SPLIT_APART = 1.5;
const SPLIT_GAP = 3;

/**
 * ほぼまっすぐ2つに分かれる所で、道筋がどちら側か(1: 右 / -1: 左 / 0: 分かれていない・両側に分かれる)。
 * 高架の本線と側道のように、どちらも数度しか曲がらない所は isFork では拾えず、そのまま別の道へ入ってしまう
 * (2027-01-01 の走行: 国道16号の保土ヶ谷バイパスの出口、環状2号線の側道)。
 * 道筋とほかの道を、交差点から同じ距離の所で比べる
 */
export function splitSide(path: LonLat[], acc: number[], m: number, branches: LonLat[]): number {
  if (!branches.length) return 0;
  const p = pointAt(path, acc, m);
  const a = pointAt(path, acc, m - ARM);
  if (dist(a, p) < 1) return 0;
  const inB = bearing(a, p);
  let side = 0;
  for (const q of branches) {
    const rel = norm(bearing(p, q) - inB);
    if (Math.abs(rel) > SPLIT_AHEAD) continue;
    const len = dist(p, q);
    const mine = pointAt(path, acc, m + len);
    if (dist(p, mine) < 1) continue;
    const own = norm(bearing(p, mine) - inB);
    if (Math.abs(own) > SPLIT_AHEAD) continue;
    const diff = norm(own - rel);
    if (Math.abs(diff) < SPLIT_APART || len * Math.sin(Math.abs(diff) * RAD) < SPLIT_GAP) continue;
    const s = Math.sign(diff);
    if (side && side !== s) return 0;
    side = s;
  }
  return side;
}

/** 曲がり方の言葉 */
export function turnWord(angle: number): string {
  const a = Math.abs(angle);
  const side = angle > 0 ? "右" : "左";
  if (a < 25) return "直進";
  if (a < 55) return `斜め${side}`;
  if (a < 150) return `${side}折`;
  return "Uターン";
}

/** 分かれ道(ランプ・JCT)の言葉。ほとんど曲がらないので左右だけ言う */
const forkWord = (angle: number) => (Math.abs(angle) < 3 ? "" : angle > 0 ? "右方向" : "左方向");

/** 分かれ道の左右を決めるため、分かれた先を見る所(m)と、分かれたとみなす横のずれ(m) */
const FORK_LOOK = [20, 30, 40, 50, 60, 80, 100];
const FORK_SIDE = 4;

/**
 * 分かれ道(ランプ・JCT・高速の入口)で、どちらへ分かれるかの向き(度。右がプラス)。
 * 分かれる手前の進む向きに対して、少し先の道筋が左右どちらへずれたかで決める。
 * ランプは分かれたあと逆へ大きく回り込むこと(トランペット型のループなど)があるので、
 * 先の向きの変わり方(turnAngle)ではなく、分かれた直後の横のずれを見る。
 * from は手前の向きを測る所(高速の入口では、ランプの始まりの手前の下の道の点。そこからランプの始まりへは
 * 直線でつないでいるだけなので、その線の向きは使わない)。from を渡したときは、ランプの始まり(m)の横のずれから見る
 */
export function forkAngle(path: LonLat[], acc: number[], m: number, from = m): number {
  const p = pointAt(path, acc, from);
  const a = pointAt(path, acc, from - 50);
  if (dist(a, p) < 1) return 0;
  const h = bearing(a, p) * RAD;
  const k = Math.cos(p[1] * RAD);
  let ang = 0;
  for (const d of from < m ? [0, ...FORK_LOOK] : FORK_LOOK) {
    const q = pointAt(path, acc, m + d);
    const dx = (q[0] - p[0]) * k * 111320;
    const dy = (q[1] - p[1]) * 110950;
    const fwd = dx * Math.sin(h) + dy * Math.cos(h);
    const side = dx * Math.cos(h) - dy * Math.sin(h);
    ang = Math.atan2(side, Math.max(fwd, 1)) / RAD;
    if (Math.abs(side) >= FORK_SIDE) break;
  }
  return ang;
}

/** m の所の点の添字(acc が m 以上になる最初の点) */
function indexAt(acc: number[], m: number): number {
  let lo = 0;
  let hi = acc.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (acc[mid] < m - 0.5) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 線を間引く(Douglas–Peucker)。keep の点は必ず残す。残す点の添字を返す */
export function simplify(path: LonLat[], tol: number, keep: Set<number>): number[] {
  const n = path.length;
  if (n <= 2) return path.map((_, i) => i);
  const lat0 = path[0][1] * RAD;
  const xy = path.map(([lon, lat]) => [lon * 111320 * Math.cos(lat0), lat * 110950]);
  const mark = new Uint8Array(n);
  mark[0] = mark[n - 1] = 1;
  for (const k of keep) if (k >= 0 && k < n) mark[k] = 1;
  // 残す点で区切って、それぞれを間引く
  const anchors: number[] = [];
  for (let i = 0; i < n; i++) if (mark[i]) anchors.push(i);
  const stack: [number, number][] = [];
  for (let k = 0; k + 1 < anchors.length; k++) stack.push([anchors[k], anchors[k + 1]]);
  while (stack.length) {
    const [a, b] = stack.pop()!;
    if (b - a < 2) continue;
    const [ax, ay] = xy[a];
    const [bx, by] = xy[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let far = -1;
    let fd = tol;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = xy[i];
      let d: number;
      if (len2 < 1e-6) d = Math.hypot(px - ax, py - ay);
      else {
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
        d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      }
      if (d > fd) {
        fd = d;
        far = i;
      }
    }
    if (far >= 0) {
      mark[far] = 1;
      stack.push([a, far], [far, b]);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (mark[i]) out.push(i);
  return out;
}

interface Cand {
  m: number;
  kind: GuideKind;
  angle: number;
  text: string;
  road: string;
  /** まとめるときの強さ(大きい方を残す) */
  rank: number;
}

/** ナビの道筋から、アプリに渡す案内のデータを作る */
export function buildGuide(plan: NaviPlan, name: string, routeName: (ref: string) => string, times?: number[]): NaviGuide {
  const { path, acc, spans } = plan;
  const end = path.length - 1;
  const inSpan = (list: { from: number; to: number }[], m: number) => list.some((s) => m > s.from + 1 && m < s.to - 1);
  const cands: Cand[] = [];
  const nameOf = (ref: string | undefined) => (ref && ref !== FREE_REF ? routeName(ref) : "");

  // 1. 高速道路の出入りと JCT(ランプの始まり)
  for (const e of plan.expSpans) {
    // 乗る: 高速道路の区間の始まり。名前はその先の最初の高速道路
    const first = spans.find((s) => isExpRef(s.ref) && s.to > e.from + 1 && s.from < e.to);
    // 下の道からランプへ移る所(ランプの始まりの1つ手前の点。下の道の上)で、ランプが左右どちらにあるか
    const k0 = indexAt(acc, e.from);
    const angle = forkAngle(path, acc, e.from, k0 > 0 && e.from - acc[k0 - 1] < 200 ? acc[k0 - 1] : e.from);
    const nm = nameOf(first?.ref);
    cands.push({ m: e.from, kind: "enterExp", angle, text: [forkWord(angle), `${nm || "高速道路"}の入口`].filter(Boolean).join("、"), road: nm, rank: 3 });
    // 区間の中のランプ: 本線から出る所。降りる(区間の終わりまでランプだけ)か JCT
    for (const r of plan.rampSpans) {
      if (r.from <= e.from + 1 || r.from >= e.to - 1) continue;
      const a = forkAngle(path, acc, r.from);
      const next = spans.find((s) => s.from >= r.to - 1 && s.ref !== FREE_REF);
      const exiting = r.to >= e.to - 1 || !spans.some((s) => isExpRef(s.ref) && s.from >= r.to - 1 && s.from < e.to - 1);
      if (exiting) {
        const nm2 = next && !isExpRef(next.ref) ? nameOf(next.ref) : "";
        cands.push({ m: r.from, kind: "exitExp", angle: a, text: [forkWord(a), "出口", nm2 && `${nm2}へ`].filter(Boolean).join("、"), road: nm2, rank: 3 });
      } else {
        const nm2 = nameOf(next?.ref);
        cands.push({ m: r.from, kind: "jct", angle: a, text: [forkWord(a), nm2 || "ジャンクション"].filter(Boolean).join("、"), road: nm2, rank: 3 });
      }
    }
  }

  // 2. 道が変わる所(下の道どうし・一般道の出入り。高速道路の中は 1 で案内する)
  // 同じ道の途中の短い一般道(片側の車線がデータに無い所など)をまっすぐ通り抜けるときは、案内しない
  const through = (k: number) => {
    const s = spans[k];
    if (s?.ref !== FREE_REF || !spans[k - 1] || spans[k - 1].ref !== spans[k + 1]?.ref || s.to - s.from > THROUGH_FREE) return false;
    return Math.abs(turnAngle(path, acc, s.from)) < THROUGH_ANGLE && Math.abs(turnAngle(path, acc, s.to)) < THROUGH_ANGLE;
  };
  for (let k = 1; k < spans.length; k++) {
    const s = spans[k];
    if (isExpRef(s.ref) || inSpan(plan.expSpans, s.from) || through(k) || through(k - 1)) continue;
    if (s.ref === FREE_REF) {
      cands.push({ m: s.from, kind: "free", angle: 0, text: "ここから一般道の区間", road: "", rank: 2 });
      continue;
    }
    const angle = turnAngle(path, acc, s.from);
    const nm = nameOf(s.ref);
    cands.push({ m: s.from, kind: "road", angle, text: `${turnWord(angle)}、${nm}`, road: nm, rank: 2 });
  }

  // 3. 交差点で曲がる所(道は同じ)
  plan.junctions.forEach((i, j) => {
    const m = acc[i];
    if (inSpan(plan.expSpans, m) || inSpan(plan.freeSpans, m)) return;
    const angle = turnAngle(path, acc, m);
    const sp = spans.find((s) => m >= s.from - 1 && m < s.to);
    const nm = nameOf(sp?.ref);
    if (Math.abs(angle) < TURN_ANGLE) {
      const branches = plan.junctionBranches?.[j] ?? [];
      const side = isFork(path, acc, m, angle, branches) ? Math.sign(angle) : splitSide(path, acc, m, branches);
      if (!side) return;
      const w = side > 0 ? "右方向" : "左方向";
      cands.push({ m, kind: "turn", angle, text: nm ? `${w}、${nm}` : w, road: nm, rank: 1 + Math.abs(angle) / 1000 });
      return;
    }
    cands.push({ m, kind: "turn", angle, text: nm ? `${turnWord(angle)}、${nm}` : turnWord(angle), road: nm, rank: 1 + Math.abs(angle) / 1000 });
  });

  // 近い案内をまとめる(強いほうを残す)
  cands.sort((a, b) => a.m - b.m);
  const kept: Cand[] = [];
  for (const c of cands) {
    if (c.m < 1) continue; // 出発の点
    const last = kept[kept.length - 1];
    if (last && c.m - last.m < MERGE) {
      if (c.rank > last.rank) kept[kept.length - 1] = c;
      continue;
    }
    kept.push(c);
  }
  kept.push({ m: acc[end], kind: "arrive", angle: 0, text: "目的地", road: "", rank: 9 });

  // 線を間引く(案内・区間の境目の点は残す)
  const mIdx = kept.map((c) => indexAt(acc, c.m));
  const roadIdx = spans.map((s) => indexAt(acc, s.from));
  const spanIdx = (list: { from: number; to: number }[]) => list.map((s) => [indexAt(acc, s.from), indexAt(acc, s.to)] as [number, number]);
  const freeIdx = spanIdx(plan.freeSpans);
  const expIdx = spanIdx(plan.expSpans);
  const keep = new Set<number>([...mIdx, ...roadIdx, ...freeIdx.flat(), ...expIdx.flat()]);
  const idx = simplify(path, SIMPLIFY, keep);
  const remap = new Map<number, number>();
  idx.forEach((orig, k) => remap.set(orig, k));
  const r = (i: number) => remap.get(i) ?? 0;
  const r5 = (v: number) => Math.round(v * 1e5) / 1e5;

  const roads: { i: number; name: string }[] = [];
  spans.forEach((s, k) => {
    const nm = s.ref === FREE_REF ? "一般道" : routeName(s.ref);
    if (roads[roads.length - 1]?.name !== nm) roads.push({ i: r(roadIdx[k]), name: nm });
  });

  // 案内の交差点の手前の車線(データの道の終わりに着く辺にだけある)
  const lanesAt = (m: number): string | undefined => {
    if (!plan.edgeLanes) return undefined;
    const i = indexAt(acc, m);
    if (i < 1 || Math.abs(acc[i] - m) > 2) return undefined;
    return plan.edgeLanes[i - 1];
  };

  return {
    v: 1,
    name,
    length: Math.round(acc[end]),
    pts: idx.flatMap((i) => [r5(path[i][1]), r5(path[i][0])]),
    man: kept.map((c, k) => {
      const lanes = c.kind === "arrive" || c.kind === "free" ? undefined : lanesAt(c.m);
      return {
        i: r(mIdx[k]),
        at: Math.round(c.m),
        kind: c.kind,
        angle: Math.round(c.angle),
        text: c.text,
        road: c.road,
        ...(lanes ? { lanes, use: laneUse(lanes, c.kind, c.angle) } : {}),
      };
    }),
    roads,
    free: freeIdx.map(([a, b]) => [r(a), r(b)]),
    exp: expIdx.map(([a, b]) => [r(a), r(b)]),
    ...(times && times.length === path.length ? { ts: idx.map((i) => Math.round(times[i])), total: Math.round(times[end]) } : {}),
  };
}
