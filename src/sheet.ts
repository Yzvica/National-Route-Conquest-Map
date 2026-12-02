// スマホの下から引き出す枠(一覧と詳細を入れる)。地図は枠の上の残りに出す。
// 高さは「低い(地図を広く)」「半分」「高い」の3段。つまみをドラッグするか押して切り替える。
// 地図の下の余白(padding)で枠を避ける方法は、余白が画面の半分ほどあると上の方の線が
// 描かれないこと(2026-12-02、MapLibre 6.17 で確認)があったので使わず、地図の高さ(--map-bottom)を段に合わせて変える。
// ドラッグ中は地図の高さを変えず(毎回描き直すと重い)、離して段が決まったときに合わせる。
import type { Map as MlMap } from "maplibre-gl";

export type SheetState = "peek" | "half" | "full";

/** つまみの高さ(px)。一覧と詳細の枠はこの下から始まる */
export const HANDLE_H = 36;
/** 「低い」のときの高さ(つまみ込み)。詳細の見出し(‹ › と名前)かタブが見える程度 */
const PEEK_H = 132;
const STATE_KEY = "kokudo-sheet";

/** 画面の高さ(px)から、それぞれの段の高さ(つまみ込み)を出す */
export function sheetHeights(viewH: number, topInset = 0): Record<SheetState, number> {
  const full = Math.max(PEEK_H, viewH - topInset - 56);
  const half = Math.min(full, Math.max(PEEK_H + 60, Math.round(viewH * 0.5)));
  return { peek: Math.min(PEEK_H, full), half, full };
}

/** ドラッグを離した高さに一番近い段。速く払ったときはその向きの次の段にする */
export function snapState(h: number, heights: Record<SheetState, number>, velocity = 0): SheetState {
  const order: SheetState[] = ["peek", "half", "full"];
  if (Math.abs(velocity) > 0.6) {
    // velocity は上向き(高くする向き)が正、px/ms
    const above = order.filter((s) => heights[s] > h + 1);
    const below = order.filter((s) => heights[s] < h - 1);
    if (velocity > 0 && above.length) return above[0];
    if (velocity < 0 && below.length) return below[below.length - 1];
  }
  let best: SheetState = "half";
  for (const s of order) if (Math.abs(heights[s] - h) < Math.abs(heights[best] - h)) best = s;
  return best;
}

/** つまみを押したときの次の段(低い → 半分 → 低い、高い → 半分) */
export const nextOnTap = (s: SheetState): SheetState => (s === "half" ? "peek" : "half");

interface SheetOptions {
  map: MlMap;
  mobile: MediaQueryList;
}

let opts: SheetOptions | null = null;
let state: SheetState = "half";
let handle: HTMLElement | null = null;

export const sheetState = () => state;

function readState(): SheetState {
  try {
    const s = localStorage.getItem(STATE_KEY);
    if (s === "peek" || s === "half" || s === "full") return s;
  } catch {
    // 保存できない(プライベートモードなど)ときは半分で始める
  }
  return "half";
}

function topInset(): number {
  const app = document.getElementById("app");
  return app ? parseFloat(getComputedStyle(app).paddingTop) || 0 : 0;
}

const heights = () => sheetHeights(window.innerHeight, topInset());

/** 枠の高さと地図の高さを CSS に渡す。地図は大きさが変わっても中心を保つ */
function apply(h: number) {
  const root = document.documentElement;
  root.style.setProperty("--sheet-h", `${Math.round(h)}px`);
  // 地図は角の丸いつまみの下まで少し伸ばす(すき間に背景が見えないように)
  root.style.setProperty("--map-bottom", `${Math.max(0, Math.round(h) - 14)}px`);
  opts?.map.resize();
}

function updateLabel() {
  const btn = document.getElementById("sheet-toggle");
  if (!btn) return;
  btn.textContent = state === "peek" ? "☰ 一覧を表示" : "🗺 地図を広く";
  btn.setAttribute("aria-expanded", String(state !== "peek"));
  document.body.dataset.sheet = state;
  // 詳細の見出しの ▴/▾(地図を広く/詳細を開く)も合わせる
  const fold = document.getElementById("detail-fold");
  if (fold) {
    const low = state === "peek";
    fold.textContent = low ? "▾" : "▴";
    fold.setAttribute("aria-label", low ? "詳細を開く" : "地図を広く表示");
  }
}

/** 段を変える(PC では何もしない) */
export function setSheet(s: SheetState) {
  state = s;
  try {
    localStorage.setItem(STATE_KEY, s);
  } catch {
    // 覚えられなくても動く
  }
  updateLabel();
  apply(heights()[s]);
  document.body.classList.toggle("map-only", s === "peek" && !!opts?.mobile.matches);
}

/** 地図の余白を今の段に合わせ直す(ナビやリプレイを閉じたあと・画面の向きが変わったときなど) */
export function refreshSheet() {
  if (!opts) return;
  if (!opts.mobile.matches) {
    document.body.classList.remove("map-only");
    return;
  }
  apply(heights()[state]);
}

export function initSheet(o: SheetOptions) {
  opts = o;
  handle = document.getElementById("sheet-handle");
  state = readState();
  updateLabel();
  if (handle) bindDrag(handle);
  window.addEventListener("resize", () => refreshSheet());
  o.mobile.addEventListener("change", () => {
    if (o.mobile.matches) setSheet(state);
    else document.body.classList.remove("map-only");
  });
  setSheet(state);
}

function bindDrag(el: HTMLElement) {
  let startY = 0;
  let startH = 0;
  let lastY = 0;
  let lastT = 0;
  let velocity = 0;
  let moved = false;
  let dragging = false;
  el.addEventListener("pointerdown", (e) => {
    // つまみの中のボタン(一覧を表示/地図を広く)はボタンとして押させる
    if ((e.target as HTMLElement).closest("button")) return;
    dragging = true;
    moved = false;
    startY = lastY = e.clientY;
    lastT = e.timeStamp;
    velocity = 0;
    startH = heights()[state];
    el.setPointerCapture(e.pointerId);
    document.body.classList.add("sheet-dragging");
  });
  el.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dy = startY - e.clientY;
    if (Math.abs(dy) > 6) moved = true;
    if (!moved) return;
    const hs = heights();
    const h = Math.max(hs.peek - 40, Math.min(hs.full, startH + dy));
    const dt = e.timeStamp - lastT;
    if (dt > 0) velocity = (lastY - e.clientY) / dt;
    lastY = e.clientY;
    lastT = e.timeStamp;
    // ドラッグ中は枠だけ動かし、地図の余白は離したときに合わせる(毎回動かすと重い)
    document.documentElement.style.setProperty("--sheet-h", `${Math.round(h)}px`);
  });
  const end = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove("sheet-dragging");
    if (!moved) {
      setSheet(nextOnTap(state));
      return;
    }
    const h = startH + (startY - e.clientY);
    setSheet(snapState(h, heights(), velocity));
  };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", end);
  document.getElementById("sheet-toggle")?.addEventListener("click", () => setSheet(state === "peek" ? "half" : "peek"));
}
