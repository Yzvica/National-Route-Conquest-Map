// この端末(ブラウザ)で保存したログを判定し直す Web Worker(src/browserJudge.ts が何本か並べて動かす)。
// 判定のしかたは MiniPC のサーバー(src/judgeWorker.ts)と同じ judge.ts。道路データはこの worker が自分で読む
/// <reference lib="webworker" />
import { judgeLog, type JudgeData } from "./judge";
import { prefFileName } from "./prefroads";
import { isSplitIndex, openSplit } from "./splitData";
import type { PrefRoadIndex, RouteData } from "./types";

export interface BrowserJudgeRequest {
  seq: number;
  /** ログの中身・ファイル名・時刻がないときの日付に使う時刻(UNIX ミリ秒) */
  text: string;
  name: string;
  fallback: number;
}

export interface BrowserJudgeResponse {
  seq: number;
  error?: string;
  result?: {
    points: number;
    day: string;
    trip: { date: string; m: number; start?: number };
    tripKey: string;
    coverage: [string, number][];
  };
}

declare const self: DedicatedWorkerGlobalScope;
const BASE = import.meta.env.BASE_URL;

const getJson = <T>(url: string): Promise<T | undefined> =>
  fetch(url)
    .then((r) => (r.ok && r.headers.get("content-type")?.includes("json") ? (r.json() as Promise<T>) : undefined))
    .catch(() => undefined);

/** 国道・高速道路は分けたデータ(区間の形はログが通った場所の分だけ読む)、なければ全部を読む */
async function loadRoutes(kind: "kokudo" | "expressway", file: string): Promise<RouteData | undefined> {
  const dir = `${BASE}data/split/${kind}/`;
  const index = await getJson<unknown>(`${dir}index.json`);
  if (isSplitIndex(index)) return openSplit(index, dir);
  return getJson<RouteData>(`${BASE}data/${file}`);
}

// 都道府県ごとのファイルは、近いところを続けて走ったログで使い回せるよう少しだけ覚えておく(サーバーと同じ)
const PREF_CACHE = 6;
const prefCache = new Map<number, Promise<RouteData | undefined>>();

const dataReady: Promise<JudgeData> = (async () => {
  const [kokudo, expressway, prefIndex] = await Promise.all([
    loadRoutes("kokudo", "routes.json"),
    loadRoutes("expressway", "expressways.json"),
    getJson<PrefRoadIndex>(`${BASE}data/prefroads/index.json`),
  ]);
  return {
    kokudo,
    expressway,
    prefIndex: prefIndex ?? null,
    loadPref(code) {
      let p = prefCache.get(code);
      if (p) prefCache.delete(code);
      else p = getJson<RouteData>(`${BASE}data/${prefFileName(code)}`);
      prefCache.set(code, p);
      if (prefCache.size > PREF_CACHE) prefCache.delete(prefCache.keys().next().value!);
      return p;
    },
  };
})();

self.onmessage = async (ev: MessageEvent<BrowserJudgeRequest>) => {
  const { seq, text, name, fallback } = ev.data;
  const reply = (r: Omit<BrowserJudgeResponse, "seq">) => self.postMessage({ seq, ...r } satisfies BrowserJudgeResponse);
  try {
    const data = await dataReady;
    if (!data.kokudo) throw new Error("国道のデータを読めませんでした");
    const j = await judgeLog(text, name, fallback, data);
    reply({ result: { points: j.track.length, day: j.day, trip: j.trip, tripKey: j.tripKey, coverage: [...j.coverage] } });
  } catch (e) {
    reply({ error: (e as Error).message });
  }
};
