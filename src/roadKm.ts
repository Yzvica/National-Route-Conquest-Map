// ログ1本で、高速道路・国道・都道府県道をそれぞれ何 km 走ったか(走った距離)と、
// そのうち初めて通った距離(新規開拓)を出す。振り返りのログ詳細とまとめ画像(自分用)で使う。
import { firstDateOf } from "./game";
import { effectiveCoverage, isSeparate, segmentWeight } from "./stats";
import type { PassDates } from "./store";
import type { Coverage, DatasetKind, RouteData } from "./types";

/** 種類ごとの距離(m) */
export interface RoadKm {
  kind: DatasetKind;
  /** そのログで走った距離。上下線の分かれた道は道の長さ1本ぶん(片側だけ走っても両側が判定に入っても同じ) */
  m: number;
  /** そのうち初めて通った距離。調べられないときは undefined */
  newM?: number;
}

/** 新規開拓かもしれない区間(初めて通った日がこのログの日のもの) */
export interface NewCandidate {
  kind: DatasetKind;
  id: string;
  pair?: string;
  m: number;
  /** 区間の形。このログで実際に通った側だけ(上下線の反対側は距離にだけ入れ、地図には描かない) */
  coords?: [number, number][];
}

/** ログ1本の判定結果からの集計(同じ日の前のログを引く前) */
export interface RoadKmBase {
  km: { kind: DatasetKind; m: number }[];
  candidates: NewCandidate[];
}

/** 表に並べる順 */
export const ROAD_KM_ORDER: DatasetKind[] = ["expressway", "kokudo", "prefroad"];

/**
 * cov: このログだけで判定した通った区間(区間 ID → 通った割合)。
 * dates: 記録全体の区間ごとの通った日。day: このログの日付。
 * 点線国道・旧道は、制覇率や振り返りの開拓距離と同じく数えない。
 * 新規開拓は振り返りの開拓距離と同じ考え方(上下線はどちらかを走れば両方、区間を初めて通った日)で、
 * 初めて通った日がこのログの日の区間だけを候補にする(同じ日の前のログで通ったものは roadKm で除く)
 */
export function roadKmBase(cov: Coverage, sets: [DatasetKind, RouteData][], dates: Map<string, PassDates>, day: string | undefined): RoadKmBase {
  const driven = new Map<DatasetKind, number>();
  const candidates: NewCandidate[] = [];
  const seen = new Set<string>();
  for (const [kind, d] of sets) {
    const eff = effectiveCoverage(d, cov);
    for (const s of d.segments) {
      // 都道府県道は県のファイルを並べるので、県境の区間が2つのファイルにあっても1回だけ数える
      if (seen.has(s.id) || isSeparate(s)) continue;
      const r = eff.get(s.id) ?? 0;
      if (r <= 0) continue;
      seen.add(s.id);
      // 上下線の組は両側を半分ずつ数える(片側だけ走っても、並んだ両側が判定に入っても、道の長さ1本ぶん)
      const m = s.len * segmentWeight(s) * r;
      driven.set(kind, (driven.get(kind) ?? 0) + m);
      if (day && firstDateOf(dates, s.id, s.pair) === day) {
        const drove = (cov.get(s.id) ?? 0) > 0;
        candidates.push({ kind, id: s.id, ...(s.pair ? { pair: s.pair } : {}), m, ...(drove ? { coords: s.coords as [number, number][] } : {}) });
      }
    }
  }
  return { km: [...driven].map(([kind, m]) => ({ kind, m })), candidates };
}

/**
 * 種類ごとの走った距離と新規開拓。earlier: 同じ日にこのログより前に走ったログで通った区間 ID
 * (それらで通った区間は、このログの新規開拓には数えない)。earlier が null なら新規開拓は出さない
 */
export function roadKm(base: RoadKmBase, earlier: Set<string>[] | null): RoadKm[] {
  const fresh = new Map<DatasetKind, number>();
  if (earlier) {
    for (const c of base.candidates) {
      if (earlier.some((e) => e.has(c.id) || (c.pair !== undefined && e.has(c.pair)))) continue;
      fresh.set(c.kind, (fresh.get(c.kind) ?? 0) + c.m);
    }
  }
  return ROAD_KM_ORDER.flatMap((kind) => {
    const m = base.km.find((k) => k.kind === kind)?.m ?? 0;
    const newM = earlier ? (fresh.get(kind) ?? 0) : undefined;
    if (m < 1 && !newM) return [];
    return [{ kind, m, ...(newM !== undefined ? { newM } : {}) }];
  });
}

/** 新規開拓した区間の形(まとめ画像の地図で強調する)。earlier は roadKm と同じ */
export function newRoadLines(base: RoadKmBase, earlier: Set<string>[]): [number, number][][] {
  return base.candidates.flatMap((c) =>
    c.coords && !earlier.some((e) => e.has(c.id) || (c.pair !== undefined && e.has(c.pair))) ? [c.coords] : [],
  );
}

/** 何本ものログの分を種類ごとに足す(新規開拓は、どれか1本でも調べられなかったら出さない) */
export function sumRoadKm(lists: RoadKm[][]): RoadKm[] {
  const known = lists.every((l) => l.every((k) => k.newM !== undefined));
  return ROAD_KM_ORDER.flatMap((kind) => {
    const all = lists.flatMap((l) => l.filter((k) => k.kind === kind));
    if (!all.length) return [];
    const m = all.reduce((s, k) => s + k.m, 0);
    return [{ kind, m, ...(known ? { newM: all.reduce((s, k) => s + (k.newM ?? 0), 0) } : {}) }];
  });
}
