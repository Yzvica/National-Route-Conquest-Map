// 保存したログの判定し直しを、この端末で何本か並べて行う(速い PC で開いているときに MiniPC より速く終わる)。
// 判定は Web Worker(src/browserJudgeWorker.ts)で行うので、判定中も画面は固まらない
import type { BrowserJudgeRequest, BrowserJudgeResponse } from "./browserJudgeWorker";
import type { Trip } from "./trips";

/** この端末で並べて動かす判定の数。論理 CPU の半分(最大 6)、メモリの少ない端末は 2 まで */
export function browserJudgeThreads(cores = navigator.hardwareConcurrency || 2, memGB = (navigator as { deviceMemory?: number }).deviceMemory): number {
  let n = Math.max(1, Math.min(6, Math.floor(cores / 2)));
  if (memGB !== undefined && memGB < 8) n = Math.min(n, 2);
  return n;
}

/**
 * この端末で判定し直すのを勧めるか。並べて 3 本以上動かせる(論理 CPU 6 以上)、マウスで操作する端末(PC)なら勧める。
 * MiniPC(4 コア)より速く終わる見込みのとき
 */
export function browserJudgeRecommended(threads = browserJudgeThreads(), coarse = matchMedia("(pointer: coarse)").matches): boolean {
  return threads >= 3 && !coarse;
}

export interface JudgedSaved {
  points: number;
  day: string;
  trip: Trip;
  tripKey: string;
  coverage: Map<string, number>;
}

export interface LogSource {
  id: string;
  name: string;
}

/**
 * ログをすべて判定する。load でログの中身を読み、1 本終わるごとに onResult を呼ぶ(終わった順)。
 * 読めなかったログは onError を呼んで続ける
 */
export async function judgeInBrowser(
  logs: LogSource[],
  load: (id: string) => Promise<string>,
  onResult: (log: LogSource, r: JudgedSaved) => void | Promise<void>,
  onError: (log: LogSource, message: string) => void,
  threads = browserJudgeThreads(),
): Promise<void> {
  const workers = Array.from({ length: Math.min(threads, logs.length) }, () => new Worker(new URL("./browserJudgeWorker.ts", import.meta.url), { type: "module" }));
  let next = 0;
  let seq = 0;
  const ask = (w: Worker, req: BrowserJudgeRequest) =>
    new Promise<BrowserJudgeResponse>((ok) => {
      const onMessage = (ev: MessageEvent<BrowserJudgeResponse>) => {
        if (ev.data.seq !== req.seq) return;
        w.removeEventListener("message", onMessage);
        w.removeEventListener("error", onFail);
        ok(ev.data);
      };
      const onFail = (ev: ErrorEvent) => {
        w.removeEventListener("message", onMessage);
        w.removeEventListener("error", onFail);
        ok({ seq: req.seq, error: ev.message || "判定の処理が止まりました" });
      };
      w.addEventListener("message", onMessage);
      w.addEventListener("error", onFail);
      w.postMessage(req);
    });
  const run = async (w: Worker) => {
    while (next < logs.length) {
      const log = logs[next++];
      try {
        const text = await load(log.id);
        const res = await ask(w, { seq: ++seq, text, name: log.name, fallback: Number(log.id.split("-")[0]) || Date.now() });
        if (res.error || !res.result) throw new Error(res.error ?? "判定できませんでした");
        const r = res.result;
        await onResult(log, { points: r.points, day: r.day, trip: r.trip, tripKey: r.tripKey, coverage: new Map(r.coverage) });
      } catch (e) {
        onError(log, (e as Error).message);
      }
    }
  };
  try {
    await Promise.all(workers.map(run));
  } finally {
    for (const w of workers) w.terminate();
  }
}
