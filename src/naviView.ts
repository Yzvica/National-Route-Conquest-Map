// ナビの画面。地図を押して点を並べると、国道(と都道府県道・一般道)を通る道筋と Google マップのリンクを作る(計算は navi.ts)。
// 作ったリンクは Google(Routes API。MiniPC が中継)で確かめられ、Google が道筋から外れる所に経由地を足して直せる(naviCheck.ts)。
// 点の並びは名前を付けて「コース」として MiniPC に保存できる(iPhone からも呼び出せる)。
import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource } from "maplibre-gl";
import { muteRoadClicks } from "./map";
import { EXP_PREFIX, FREE_REF, FRESH_BONUS, RoadGraph, avoidTollWeight, bboxOf, tollsOnPath, roadKey, type RoadInfo, freshWeight, roadWeight, type FreshLevel, expBboxOf, isExpRef, linksText, planNavi, segmentsIn, type ExpresswayExtras, type NaviPlan, type NaviPoint } from "./navi";
import { buildGuide } from "./naviGuide";
import { compareRoute, decodePolyline, fixPoint, originOf, type RouteCheck } from "./naviCheck";
import { prefRouteLabel } from "./prefroads";
import { cardFileName, composeCard, openCardModal, renderRouteMap, type CardInfo, type CardLine } from "./shareCard";
import { splitLoaderOf } from "./splitData";
import { BAND_LABELS, clockText, durationText, planTimes, scaleTimes, timeBand, withBreaks, type PlanTimes, type SpeedProfile } from "./travelTime";
import type { Coverage, LonLat, PrefRoadIndex, RouteData, Segment } from "./types";
import { closedWeight, closuresOn, closuresOnPath, type WinterClosure } from "./winterClosures";

export interface NaviContext {
  map: maplibregl.Map;
  /** 国道のデータ(まだ読んでいなければ undefined) */
  kokudo: () => RouteData | undefined;
  /** 高速道路のデータ(まだ読んでいなければ undefined) */
  expressway: () => RouteData | undefined;
  /** 都道府県道の一覧(読み込み前は undefined、データがなければ null) */
  prefIndex: () => PrefRoadIndex | null | undefined;
  loadPref: (code: number) => Promise<RouteData | undefined>;
  prefName: (code: number) => string;
  toast: (lines: string[]) => void;
  /** 走行の記録(区間ID → 走った割合)。「未走行を優先」で使う */
  coverage: () => Coverage;
}

/** 道の選び方: 国道だけ / 国道→都道府県道 / 国道→都道府県道→一般道 / それに高速道路も */
export type NaviMode = "kokudo" | "pref" | "free" | "exp";
const MODE_LABELS: Record<NaviMode, string> = {
  kokudo: "国道だけ",
  pref: "国道 → 都道府県道",
  free: "国道 → 都道府県道 → 一般道",
  exp: "高速も使う(+ 国道 → 都道府県道 → 一般道)",
};
/** 「未走行を優先」の強さ */
const FRESH_LABELS: Record<FreshLevel, string> = {
  off: "しない",
  some: "少し(未走行の道を約3割近いとみなす)",
  strong: "強く(未走行の道を約半分の距離とみなす)",
};

interface Course {
  name: string;
  points: NaviPoint[];
  mode: NaviMode;
  /** 未走行を優先する強さ(ないときは優先しない) */
  fresh?: FreshLevel;
  /** 同じ道の行き帰りを避けるか(ないときは避ける) */
  avoidReuse?: boolean;
  extra?: NaviPoint[];
  savedAt?: string;
  /** アプリの音声案内のデータがあるか(MiniPC に保存したとき) */
  guide?: { length: number; maneuvers: number };
  /** 出発日時(datetime-local の値。ないときは「今」) */
  depart?: string;
  /** 休憩(BREAKS のキー) */
  breaks?: BreakKey;
}

/** 休憩: 走った時間ごとに休む時間(分) */
const BREAKS = {
  none: { label: "入れない", every: 0, min: 0 },
  b2h10: { label: "2時間ごとに10分", every: 120, min: 10 },
  b2h20: { label: "2時間ごとに20分", every: 120, min: 20 },
  b90m15: { label: "1時間半ごとに15分", every: 90, min: 15 },
} as const;
type BreakKey = keyof typeof BREAKS;

const POINTS_KEY = "kokudo-navi-points";
const EXTRA_KEY = "kokudo-navi-extra";
const MODE_KEY = "kokudo-navi-mode";
const PER_LINK_KEY = "kokudo-navi-per-link";
const FRESH_KEY = "kokudo-navi-fresh";
const REUSE_KEY = "kokudo-navi-avoid-reuse";
const DEPART_KEY = "kokudo-navi-depart";
const BREAKS_KEY = "kokudo-navi-breaks";
/** MiniPC に保存できないとき(静的な公開版など)のコースの置き場所 */
const COURSES_KEY = "kokudo-navi-courses";
const API = "/api";
/** リンクごとの経由地の色 */
const COLORS = ["#1a73e8", "#e8710a", "#188038", "#a142f4", "#d01884", "#12b5cb"];

let ctx: NaviContext | null = null;
let panel: HTMLElement | null = null;
let points: NaviPoint[] = [];
let labels: string[] = [];
let markers: maplibregl.Marker[] = [];
let plan: NaviPlan | null = null;
/** 次に地図を押したとき、点をこの位置に入れる(null なら最後に足す) */
let insertAt: number | null = null;
let message = "";
let busy = false;
/** 開いたときに、道筋が見えるよう地図を動かす */
let fitNext = false;
let timer = 0;
let graphCache: { data: RouteData; box: string; mode: NaviMode; fresh: FreshLevel; cov: Coverage | null; closed: string; graph: RoadGraph } | null = null;
/** Google が道筋から外れた所に足した経由地 */
let extra: NaviPoint[] = [];
/** Google で確かめた結果(リンクごと)。道筋が変わったら消す */
let checks: (RouteCheck | { error: string } | null)[] = [];
let checking = false;
let courses: Course[] = [];
let coursesOnServer = true;
/** 自分のログの区間ごとの速さ(MiniPC。なければ null、まだ読んでいなければ undefined) */
let speedProfile: SpeedProfile | null | undefined;
/** 道筋の所要時間(出発日時と休憩を入れたもの) */
let times: PlanTimes | null = null;
/** 道筋のうち、自分の走った速さがある区間の長さ(m) */
let ownLength = 0;
/** Google で確かめたときの出発時刻(ms)。出発日時を変えたら、その Google の時間は使わない */
let checkedDepart: number | null = null;
/** 所要時間を Google の渋滞予測に合わせたか */
let timesFromGoogle = false;
/** 「コース」「使い方」の欄を開くか(描き直しても保つ。まだ操作していなければ null で、点の数などで決める) */
let coursesOpen: boolean | null = null;
let helpOpen: boolean | null = null;
/** コースの選択欄で選んでいるコースの名前 */
let pickedCourse = "";
/** コースを開く・保存・消すの操作をしたときの「コース」欄の位置。描き直しで動かさない(ほかの所を操作するまで) */
let coursesTop: number | null = null;
/** 道筋に出てくる都道府県道の名前 */
const prefNames = new Map<string, string>();

const readJson = <T,>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const writeJson = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    // 保存できなくても使える
  }
};
const perLink = () => readJson<number>(PER_LINK_KEY, 9);
const mode = (): NaviMode => {
  const m = readJson<string>(MODE_KEY, "kokudo");
  return m === "pref" || m === "free" || m === "exp" ? m : "kokudo";
};

const freshLevel = (): FreshLevel => {
  const f = readJson<string>(FRESH_KEY, "off");
  return f === "some" || f === "strong" ? f : "off";
};

/** 出発日時(datetime-local の値。空なら今) */
const departValue = (): string => readJson<string>(DEPART_KEY, "");
/** 出発時刻(UNIX ミリ秒)。datetime-local の値は端末の時刻帯で読む */
function departMs(): number {
  const v = departValue();
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isFinite(t) ? t : Date.now();
}
const breakKey = (): BreakKey => {
  const b = readJson<string>(BREAKS_KEY, "none");
  return b in BREAKS ? (b as BreakKey) : "none";
};

async function loadSpeeds() {
  if (speedProfile !== undefined) return;
  speedProfile = null;
  try {
    const r = await fetch(`${API}/navi/speeds`);
    if (r.ok && r.headers.get("content-type")?.includes("json")) {
      const p = (await r.json()) as SpeedProfile;
      if (p?.v === 1 && p.seg && p.cls) speedProfile = p;
    }
  } catch {
    // 速さがなくても、道の種類の目安で出せる
  }
  updateTimes();
  render();
}

/** 道筋の所要時間を出し直す(道筋・出発日時・休憩・速さが変わったとき) */
function updateTimes() {
  if (!plan) {
    times = null;
    ownLength = 0;
    return;
  }
  let t = planTimes(plan.acc, plan.edgeKinds, departMs(), speedProfile);
  // どのリンクも Google(渋滞予測)で確かめてあれば、リンクごとの時間を Google に合わせる
  const p = plan;
  timesFromGoogle =
    checkedDepart !== null &&
    Math.abs(checkedDepart - departMs()) < 60_000 &&
    checks.length === p.links.length &&
    checks.every((c) => c && "line" in c && c.duration > 0);
  if (timesFromGoogle) t = scaleTimes(p.acc, t, p.links.map((l, i) => ({ from: l.from, to: l.to, sec: (checks[i] as RouteCheck).duration })));
  const b = BREAKS[breakKey()];
  times = b.every ? withBreaks(t, b.every * 60, b.min * 60) : t;
  ownLength = 0;
  if (speedProfile)
    plan.edgeKinds.forEach((e, k) => {
      if (typeof e !== "string" && speedProfile!.seg[e.id]?.length) ownLength += plan!.acc[k + 1] - plan!.acc[k];
    });
}

/** 前の区間で通った道を、後の区間でなるべく通らない(既定は避ける) */
const avoidReuse = (): boolean => readJson<boolean>(REUSE_KEY, true) !== false;

/** 区間のまだ通っていない割合(上下線が別の道は、どちらかを走れば走ったことにする) */
function freshOf(cov: Coverage): (s: Segment) => number {
  return (s) => 1 - Math.max(cov.get(s.id) ?? 0, s.pair ? (cov.get(s.pair) ?? 0) : 0);
}

function routeName(ref: string): string {
  if (ref === FREE_REF) return "一般道";
  if (isExpRef(ref)) return ref.slice(EXP_PREFIX.length);
  if (ref.includes("-")) return prefRouteLabel(ref, prefNames.get(ref), ctx?.prefName ?? String);
  return `国道${ref}号`;
}

export const naviOpen = () => !!panel && !panel.hidden;

export function openNavi(c: NaviContext) {
  ctx = c;
  if (!panel) {
    panel = document.createElement("section");
    panel.id = "navi";
    panel.className = "navi";
    c.map.getContainer().append(panel);
    panel.addEventListener("click", onPanelClick);
    // 地図の操作(押す・ドラッグ・ズーム)として扱わない
    for (const t of ["mousedown", "touchstart", "dblclick", "wheel", "pointerdown"]) panel.addEventListener(t, (e) => e.stopPropagation());
    for (const t of ["pointerdown", "wheel", "keydown"]) panel.addEventListener(t, () => (coursesTop = null), { passive: true });
    panel.addEventListener("change", onPanelChange);
    c.map.on("click", onMapClick);
    c.map.on("styledata", keepOnTop);
    points = readJson<NaviPoint[]>(POINTS_KEY, []);
    extra = readJson<NaviPoint[]>(EXTRA_KEY, []);
    void loadCourses();
    void loadSpeeds();
  }
  panel.hidden = false;
  fitNext = true;
  muteRoadClicks(true);
  drawMarkers();
  render();
  schedule();
}

/** ナビを閉じたあとに呼ぶもの(スマホで一覧の枠と地図の余白を戻す) */
let onClose: (() => void) | null = null;
export const setNaviCloseHook = (f: () => void) => (onClose = f);

export function closeNavi() {
  if (!panel || !ctx) return;
  panel.hidden = true;
  muteRoadClicks(false);
  for (const m of markers) m.remove();
  markers = [];
  drawPlan(null);
  onClose?.();
}

function onMapClick(e: maplibregl.MapMouseEvent) {
  if (!naviOpen() || !ctx) return;
  // 経由地の丸を押したときは、その説明を出すだけ
  if (ctx.map.getLayer("navi-wp") && ctx.map.queryRenderedFeatures(e.point, { layers: ["navi-wp"] }).length) return;
  coursesTop = null;
  const p = { lon: round5(e.lngLat.lng), lat: round5(e.lngLat.lat) };
  if (insertAt !== null && insertAt <= points.length) {
    points.splice(insertAt, 0, p);
    insertAt = null;
  } else points.push(p);
  changed();
}

const nf = (p: NaviPoint) => ({ lon: p.lon, lat: p.lat });

const round5 = (v: number) => Math.round(v * 1e5) / 1e5;

function changed() {
  writeJson(POINTS_KEY, points);
  writeJson(EXTRA_KEY, extra);
  drawMarkers();
  render();
  schedule();
}

function schedule() {
  clearTimeout(timer);
  timer = window.setTimeout(() => void compute(), 250);
}

function pointLabel(i: number) {
  if (i === 0) return "出発";
  if (i === points.length - 1 && points.length > 1) return "到着";
  return `${i}`;
}

function drawMarkers() {
  if (!ctx) return;
  for (const m of markers) m.remove();
  markers = points.map((p, i) => {
    const el = document.createElement("div");
    el.className = "navi-pin";
    el.textContent = i === 0 ? "S" : i === points.length - 1 && points.length > 1 ? "G" : String(i);
    const m = new maplibregl.Marker({ element: el, draggable: true }).setLngLat([p.lon, p.lat]).addTo(ctx!.map);
    m.on("dragend", () => {
      const ll = m.getLngLat();
      coursesTop = null;
      points[i] = { lon: round5(ll.lng), lat: round5(ll.lat) };
      changed();
    });
    // 地図の押下として扱わない(点が増えないように)
    el.addEventListener("click", (e) => e.stopPropagation());
    return m;
  });
}

/** 範囲にかかる都道府県道のファイル(都道府県のコード) */
function prefsInBox(idx: PrefRoadIndex, box: [number, number, number, number]): number[] {
  const [w, s, e, n] = box;
  const cells = new Set<number>();
  for (let x = Math.floor(w / idx.cell); x <= Math.floor(e / idx.cell); x++)
    for (let y = Math.floor(s / idx.cell); y <= Math.floor(n / idx.cell); y++) cells.add(x * 1000 + y);
  return Object.entries(idx.prefs)
    .filter(([, info]) => info.cells.some((c) => cells.has(c)))
    .map(([code]) => Number(code));
}

/** 高速道路の区間を、路線に EXP_PREFIX を付けた区間にしたもの(作り直さないよう覚えておく) */
const expSegCache = new WeakMap<Segment, Segment>();
const expSegment = (s: Segment): Segment => {
  let e = expSegCache.get(s);
  if (!e) expSegCache.set(s, (e = { ...s, routes: s.routes.map((r) => EXP_PREFIX + r) }));
  return e;
};

/** 範囲にかかる高速道路の区間と、ランプなど */
async function expresswayIn(box: [number, number, number, number]): Promise<{ segs: Segment[]; extras: ExpresswayExtras }> {
  const ex = ctx?.expressway();
  if (!ex) throw new Error("高速道路のデータを読み込み中です。少しお待ちください");
  const loader = splitLoaderOf(ex);
  if (loader) await loader.load(loader.cellsIn(...box));
  const [w, s, e, n] = box;
  const inBox = ([x, y]: LonLat) => x >= w && x <= e && y >= s && y <= n;
  const lines = (ls: LonLat[][] | undefined) => (ls ?? []).filter((c) => c.some(inBox));
  return {
    segs: segmentsIn(ex.segments, box).map(expSegment),
    extras: { ramps: (ex.ramps ?? []).filter((r) => r.c.some(inBox)), jct: lines(ex.jct), uncounted: lines(ex.uncounted), access: (ex.access ?? []).filter(inBox) },
  };
}

const closureKey = (list: WinterClosure[]) => list.map((c) => c.ref + c.from).join(",");

/** 冬の通行止めを避けるときに読む範囲を広げる幅(度)。迂回路は選んだ点から離れた所を通る(ウトロ→羅臼は根北峠まわり) */
const DETOUR_MARGIN = 0.5;

async function graphFor(data: RouteData, m: NaviMode, f: FreshLevel, closures: WinterClosure[], margin?: number): Promise<RoadGraph> {
  const box = bboxOf(points, margin);
  const closed = closureKey(closures);
  const key = box.map((v) => v.toFixed(2)).join(",");
  // 未走行を優先するときは、走行の記録が変わったら作り直す
  const cov = f === "off" || !ctx ? null : ctx.coverage();
  // 前に作った範囲に収まっていれば作り直さない
  if (graphCache?.data === data && graphCache.mode === m && graphCache.fresh === f && graphCache.cov === cov && graphCache.closed === closed) {
    const [w, s, e, n] = graphCache.box.split(",").map(Number);
    if (box[0] >= w && box[1] >= s && box[2] <= e && box[3] <= n) return graphCache.graph;
  }
  const loader = splitLoaderOf(data);
  if (loader) await loader.load(loader.cellsIn(...box));
  // 点線国道(歩道・山道のことがある)・海上区間・旧道は通らない
  let segs = segmentsIn(data.segments, box).filter((s) => !s.cats.some((c) => c === "dotted" || c === "ferry" || c === "old"));
  let expressway: ExpresswayExtras | undefined;
  // 交わる所が点を共有しているデータ(読んだ全部が topology のとき)なら、交差点とランプでだけ曲がる
  let topo = !!data.topology;
  const links: number[][] = [...(data.links ?? [])];
  const bends: number[][] = [...(data.bends ?? [])];
  if (m === "exp") {
    const ex = await expresswayIn(expBboxOf(points));
    // 国道の自動車専用道路(高速道路のデータにもある同じ道)は、高速道路として扱う(ランプでだけ乗り降りする)
    const ids = new Set(ex.segs.map((s) => s.id));
    segs = segs.filter((s) => !ids.has(s.id));
    segs.push(...ex.segs);
    expressway = ex.extras;
  }
  if (m !== "kokudo" && ctx) {
    const idx = ctx.prefIndex();
    if (!idx) throw new Error(idx === null ? "都道府県道のデータがまだありません(国道だけで作れます)" : "都道府県道の一覧を読み込み中です。少しお待ちください");
    const seen = new Set<string>();
    for (const code of prefsInBox(idx, box)) {
      const d = await ctx.loadPref(code);
      if (!d) continue;
      topo &&= !!d.topology;
      for (const l of d.links ?? []) links.push(l);
      for (const b of d.bends ?? []) bends.push(b);
      for (const [ref, r] of Object.entries(d.routes)) if (r.name) prefNames.set(ref, r.name);
      // 県境の道は両方のファイルにある
      for (const s of segmentsIn(d.segments, box))
        if (!seen.has(s.id)) {
          seen.add(s.id);
          segs.push(s);
        }
    }
  }
  // 「高速も使う」以外では、国道の番号が付いた有料道路(横浜横須賀道路など)も避ける
  const avoid = (w: typeof roadWeight) => closedWeight(m === "exp" ? w : avoidTollWeight(w), closures);
  const weight = avoid(cov ? freshWeight(roadWeight, freshOf(cov), FRESH_BONUS[f]) : roadWeight);
  const graph = new RoadGraph(segs, {
    free: m === "free" || m === "exp",
    expressway,
    weight,
    baseWeight: avoid(roadWeight),
    topology: topo ? { links, bends } : undefined,
  });
  graphCache = { data, box: key, mode: m, fresh: f, cov, closed, graph };
  return graph;
}

/** 一般道の実際の道のり(roadKey → 道。null は道が見つからなかった)。増えるたびに作り直す(RoadGraph.useRoads が別物かで見分ける) */
let roads = new Map<string, RoadInfo | null>();
/** 今の道筋を作ったときの、出発日に冬の通行止めになる道(出発日が変わって中身が変わったら作り直す) */
let closures: WinterClosure[] = [];
/** そのうち、道筋がどうしても通る所 */
let closedOnPlan: WinterClosure[] = [];
/** 一般道の道のりを調べられなかったときの知らせ */
let roadsNote = "";
/** 経路サーバーにつながらない(この画面を開いている間は聞き直さない) */
let roadsDown = false;
/** 道のりを調べて作り直す回数の上限 */
const ROAD_ROUNDS = 3;
/** 計算の番号(待っている間に点が変わったら、古い計算の結果は捨てる) */
let computeSeq = 0;

/** 一般道の区間の道のりを、地図サーバー経由で OSRM に聞く(server/roads.mjs)。新しくわかったものがあれば true */
async function fetchRoads(legs: { a: [number, number]; b: [number, number] }[]): Promise<boolean> {
  if (roadsDown) return false;
  const todo = legs.filter((l) => !roads.has(roadKey(l.a, l.b)));
  if (!todo.length) return false;
  const next = new Map(roads);
  let added = false;
  for (let i = 0; i < todo.length; i += 30) {
    const part = todo.slice(i, i + 30);
    try {
      const res = await fetch(`${API}/navi/roads`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pairs: part.map((l) => [l.a, l.b]) }),
      });
      if (!res.ok) {
        // 古いサーバー(この機能がない)や、頼み方の誤り
        if (res.status === 404 || res.status === 405) roadsDown = true;
        roadsNote = `一般道の道のりを調べられませんでした(${res.status})`;
        break;
      }
      const j = (await res.json()) as { routes: ({ dist: number; coords: [number, number][] } | null)[]; error?: string };
      part.forEach((l, k) => {
        const got = j.routes?.[k];
        // 調べられなかったもの(混んでいた・上限)は覚えない(次に計算するときに聞き直す)
        if (got) next.set(roadKey(l.a, l.b), { dist: got.dist, coords: got.coords });
        else if (!j.error) next.set(roadKey(l.a, l.b), null);
        if (got || !j.error) added = true;
      });
      if (j.error) {
        roadsNote = j.error;
        break;
      }
    } catch {
      roadsDown = true;
      roadsNote = "一般道の道のりを調べられませんでした(地図サーバーにつながりません)";
      break;
    }
  }
  if (added) roads = next;
  return added;
}

async function compute() {
  if (!ctx || !naviOpen()) return;
  const data = ctx.kokudo();
  if (!data) {
    message = "国道のデータを読み込み中です。少しお待ちください";
    render();
    return;
  }
  if (points.length < 2) {
    plan = null;
    message = "";
    labels = [];
    drawPlan(null);
    render();
    return;
  }
  busy = true;
  checks = [];
  render();
  try {
    const m = mode();
    const f = freshLevel();
    closures = closuresOn(departMs());
    let graph = await graphFor(data, m, f, closures);
    const free = m === "free" || m === "exp";
    labels = points.map((p) => (free && graph.distanceTo(p) > 80 ? "一般道" : graph.routesNear(p).map(routeName).join(" / ")));
    // 未走行の道の長さは、優先しないときも数えて出す
    const seq = ++computeSeq;
    const opts = { perLink: perLink(), free, extra, fresh: freshOf(ctx.coverage()), avoidReuse: avoidReuse() };
    let r = planNavi(graph, points, { ...opts, roads });
    // 通行止めの道や有料の道を通るしかないときは、範囲を広げてほかの道を探す
    const blocked = "error" in r ? closures.length > 0 : closuresOnPath(r, closures).length > 0 || (m !== "exp" && tollsOnPath(r).length > 0);
    if (blocked) {
      graph = await graphFor(data, m, f, closures, DETOUR_MARGIN);
      if (seq !== computeSeq) return;
      r = planNavi(graph, points, { ...opts, roads });
    }
    // 一般道(点線)の区間は、実際の道のりを調べて道筋を作り直す(道のりで遠回りとわかれば別の道になることがあるので、何回か)
    roadsNote = "";
    for (let round = 0; round < ROAD_ROUNDS && free && !("error" in r) && r.freeLegs.length; round++) {
      if (!(await fetchRoads(r.freeLegs))) break;
      if (seq !== computeSeq) return;
      r = planNavi(graph, points, { ...opts, roads });
    }
    if (seq !== computeSeq) return;
    closedOnPlan = "error" in r ? [] : closuresOnPath(r, closures);
    if ("error" in r) {
      plan = null;
      message = r.error;
    } else {
      plan = r;
      message = "";
    }
  } catch (e) {
    plan = null;
    message = (e as Error).message;
  }
  busy = false;
  updateTimes();
  drawPlan(plan);
  render();
  if (plan && fitNext) {
    fitNext = false;
    fitPlan(plan);
  }
}

function fitPlan(p: NaviPlan) {
  if (!ctx || !panel) return;
  const lons = p.path.map((c) => c[0]);
  const lats = p.path.map((c) => c[1]);
  const mobile = window.matchMedia("(max-width: 720px)").matches;
  const pad = mobile
    ? { top: 30, right: 30, left: 30, bottom: panel.offsetHeight + 30 }
    : { top: 40, right: 40, bottom: 40, left: panel.offsetWidth + 40 };
  ctx.map.fitBounds(
    [
      [Math.min(...lons), Math.min(...lats)],
      [Math.max(...lons), Math.max(...lats)],
    ],
    { padding: pad, duration: 0 },
  );
}

function drawPlan(p: NaviPlan | null) {
  if (!ctx) return;
  const map = ctx.map;
  const path = { type: "FeatureCollection" as const, features: p ? pathFeatures(p) : [] };
  const glines = {
    type: "FeatureCollection" as const,
    features: p
      ? checks.flatMap((c) =>
          c && "line" in c
            ? [
                { type: "Feature" as const, properties: { off: 0 }, geometry: { type: "LineString" as const, coordinates: c.line } },
                ...c.offs.map((o) => ({ type: "Feature" as const, properties: { off: 1 }, geometry: { type: "LineString" as const, coordinates: o.line } })),
              ]
            : [],
        )
      : [],
  };
  const wps = {
    type: "FeatureCollection" as const,
    features: p
      ? p.links.flatMap((l, li) =>
          [...l.waypoints, l.dest].map((w, wi) => ({
            type: "Feature" as const,
            properties: { color: COLORS[li % COLORS.length], label: wi === l.waypoints.length ? `リンク${li + 1} の目的地` : `リンク${li + 1} の経由地${wi + 1}`, dest: wi === l.waypoints.length ? 1 : 0 },
            geometry: { type: "Point" as const, coordinates: [w.lon, w.lat] },
          })),
        )
      : [],
  };
  const pathSrc = map.getSource("navi-path") as GeoJSONSource | undefined;
  if (pathSrc) {
    pathSrc.setData(path);
    (map.getSource("navi-google") as GeoJSONSource).setData(glines);
    (map.getSource("navi-wp") as GeoJSONSource).setData(wps);
    keepOnTop();
    return;
  }
  map.addSource("navi-path", { type: "geojson", data: path });
  map.addSource("navi-google", { type: "geojson", data: glines });
  map.addSource("navi-wp", { type: "geojson", data: wps });
  map.addLayer({
    id: "navi-path",
    type: "line",
    source: "navi-path",
    filter: ["==", ["get", "kind"], 0],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#7b1fa2", "line-width": ["interpolate", ["linear"], ["zoom"], 6, 3, 14, 8], "line-opacity": 0.75 },
  });
  // まだ通っていない道は、線の真ん中を明るい橙にする
  map.addLayer({
    id: "navi-path-fresh",
    type: "line",
    source: "navi-path",
    filter: ["==", ["get", "fresh"], 1],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ffab00", "line-width": ["interpolate", ["linear"], ["zoom"], 6, 1.5, 14, 3.5], "line-opacity": 0.95 },
  });
  // 一般道のうち、道のりを調べて実際の道の形にした所は細い実線(案内は Google マップ・アプリに任せる)
  map.addLayer({
    id: "navi-path-road",
    type: "line",
    source: "navi-path",
    filter: ["==", ["get", "kind"], 3],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#9c27b0", "line-width": ["interpolate", ["linear"], ["zoom"], 6, 2, 14, 5], "line-opacity": 0.7 },
  });
  // 一般道(Google に任せる区間)で、道のりがわからず直線の所は点線
  map.addLayer({
    id: "navi-path-free",
    type: "line",
    source: "navi-path",
    filter: ["==", ["get", "kind"], 1],
    paint: { "line-color": "#7b1fa2", "line-width": ["interpolate", ["linear"], ["zoom"], 6, 2, 14, 5], "line-opacity": 0.75, "line-dasharray": [1.5, 1.5] },
  });
  // 高速道路(Google に任せる区間)は緑
  map.addLayer({
    id: "navi-path-exp",
    type: "line",
    source: "navi-path",
    filter: ["==", ["get", "kind"], 2],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#0b8043", "line-width": ["interpolate", ["linear"], ["zoom"], 6, 3, 14, 8], "line-opacity": 0.75 },
  });
  // Google が引いた道(灰色)と、道筋から外れた所(赤)
  map.addLayer({
    id: "navi-google",
    type: "line",
    source: "navi-google",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": ["case", ["==", ["get", "off"], 1], "#d93025", "#202124"],
      "line-width": ["case", ["==", ["get", "off"], 1], 5, 2],
      "line-opacity": ["case", ["==", ["get", "off"], 1], 0.9, 0.5],
    },
  });
  map.addLayer({
    id: "navi-wp",
    type: "circle",
    source: "navi-wp",
    paint: {
      "circle-radius": ["case", ["==", ["get", "dest"], 1], 8, 5],
      "circle-color": ["get", "color"],
      "circle-stroke-color": "#fff",
      "circle-stroke-width": 2,
    },
  });
  map.on("click", "navi-wp", (e) => {
    const f = e.features?.[0];
    if (f) new maplibregl.Popup().setLngLat(e.lngLat).setText(String(f.properties.label)).addTo(map);
  });
}

/** 道路の線を描き直しても、ナビの線が上に来るように */
function keepOnTop() {
  if (!ctx) return;
  const map = ctx.map;
  const layers = map.getStyle()?.layers ?? [];
  if (!map.getLayer("navi-wp") || layers[layers.length - 1]?.id === "navi-wp") return;
  for (const id of ["navi-path", "navi-path-road", "navi-path-free", "navi-path-exp", "navi-path-fresh", "navi-google", "navi-wp"]) map.moveLayer(id);
}

/** 道筋を、データの道(kind 0)・一般道の直線(1)・高速道路(2)・一般道の実際の道(3)の部分に分けた線。fresh はまだ通っていない道か */
function pathFeatures(p: NaviPlan) {
  const inSpans = (spans: { from: number; to: number }[], i: number) => spans.some((f) => p.acc[i] >= f.from - 0.01 && p.acc[i + 1] <= f.to + 0.01);
  const out: { type: "Feature"; properties: { kind: number; fresh: number }; geometry: { type: "LineString"; coordinates: [number, number][] } }[] = [];
  for (let i = 0; i + 1 < p.path.length; i++) {
    const kind = inSpans(p.freeSpans, i) ? (inSpans(p.straightSpans ?? p.freeSpans, i) ? 1 : 3) : inSpans(p.expSpans, i) ? 2 : 0;
    const fresh = inSpans(p.freshSpans, i) ? 1 : 0;
    const last = out[out.length - 1];
    if (last && last.properties.kind === kind && last.properties.fresh === fresh) last.geometry.coordinates.push(p.path[i + 1]);
    else out.push({ type: "Feature", properties: { kind, fresh }, geometry: { type: "LineString", coordinates: [p.path[i], p.path[i + 1]] } });
  }
  return out;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const kmText = (m: number) => (m / 1000).toFixed(1);

/** 道筋の点 i(選んだ点)に着く時刻 */
function arriveAt(i: number): string {
  if (!plan || !times || i === 0) return "";
  const k = plan.stops[i - 1];
  if (k === undefined) return "";
  const dep = departMs();
  return ` <span class="navi-eta">${clockText(dep + times.t[k] * 1000, dep)}着</span>`;
}

/** リンクの区間にかかる時間 */
function linkTime(from: number, to: number): string {
  if (!plan || !times) return "";
  const a = plan.acc.findIndex((m) => m >= from - 0.5);
  const b = plan.acc.findIndex((m) => m >= to - 0.5);
  if (a < 0 || b < 0) return "";
  return `・約${durationText(times.t[b] - times.t[a])}`;
}

/** 所要時間のまとめ(道筋の下に出す) */
function timeSummary(): string {
  if (!plan || !times) return "";
  const dep = departMs();
  const b = BREAKS[breakKey()];
  const ownPct = plan.length > 0 ? Math.round((ownLength / plan.length) * 100) : 0;
  const how = timesFromGoogle
    ? "Google の渋滞予測に合わせた時間"
    : speedProfile
      ? `道の種類の目安を自分の走行ログ ${speedProfile.logs} 本の速さで直した時間(道筋の${ownPct}%は走ったときの速さ)`
      : "道の種類の目安の時間(自分のログの速さはまだありません)";
  const stale = checkedDepart !== null && Math.abs(checkedDepart - dep) >= 60_000 && checks.some((c) => c && "line" in c);
  return (
    `<br><span class="navi-eta-total">所要 約${durationText(times.total)}${b.every ? `(休憩込み)` : ""}・` +
    `${clockText(dep)}発 → ${clockText(dep + times.total * 1000, dep)}着</span>` +
    `<br><span class="muted">${esc(how)}。出発は${BAND_LABELS[timeBand(dep)]}の速さ。` +
    `その日の渋滞・事故・工事は入っていないので目安です${stale ? "。出発日時を変えたので、Google の時間は使っていません(もう一度確かめてください)" : ""}</span>`
  );
}

/** 冬の通行止めを通ってしまうときの知らせ(ほかに道がない・点が通行止めの中にある) */
function closureNote(): string {
  if (!closedOnPlan.length) return "";
  const md = (v: string) => v.split("-").map(Number).join("/");
  return (
    `<p class="navi-error">冬の通行止めの道を通っています。点を動かしてください: ` +
    closedOnPlan.map((c) => esc(`${c.name}(${c.section}、${md(c.from)}〜${md(c.to)}ごろ${c.approx ? "、位置は推定" : ""})`)).join("、") +
    `</p>`
  );
}

/** 「高速も使う」でないのに有料の道を通るときの知らせ(ほかに道がない・点が有料の道の上にある) */
function tollNote(): string {
  if (!plan || mode() === "exp") return "";
  const tolls = tollsOnPath(plan);
  if (!tolls.length) return "";
  return (
    `<p class="navi-error">有料の道を通っています。避けるには、近くの点を下道に動かしてください: ` +
    tolls.map((t) => esc(`${t.name || "名前のない有料の道"}(約${kmText(t.len)}km)`)).join("、") +
    `</p>`
  );
}

/** 「コース」欄の、ナビの枠の上端からの位置 */
function coursesOffset(): number | null {
  const d = panel?.querySelector(".navi-courses");
  return panel && d ? d.getBoundingClientRect().top - panel.getBoundingClientRect().top : null;
}

/** コースを操作したあとも「コース」欄を開いたまま、同じ位置に見せる */
function keepCourses() {
  coursesOpen = true;
  coursesTop = coursesOffset();
}

function render() {
  if (!panel || !ctx) return;
  const name = routeName;
  const m = mode();
  const fresh = freshLevel();
  const pts = points
    .map(
      (_, i) =>
        (insertAt === i ? `<li class="navi-insert-here">ここに入れます: 地図を押してください</li>` : "") +
        `<li><span class="navi-no">${pointLabel(i)}</span><span class="navi-road">${esc(labels[i] || "")}${arriveAt(i)}</span>` +
        `<button type="button" data-up="${i}" aria-label="前へ動かす" title="前へ"${i === 0 ? " disabled" : ""}>↑</button>` +
        `<button type="button" data-down="${i}" aria-label="後ろへ動かす" title="後ろへ"${i === points.length - 1 ? " disabled" : ""}>↓</button>` +
        `<button type="button" data-insert="${i + 1}" aria-label="この後に点を入れる" title="この後に点を入れる"${i === points.length - 1 ? " disabled" : ""}>＋</button>` +
        `<button type="button" data-remove="${i}" aria-label="この点を消す">×</button></li>`,
    )
    .join("");
  const per = perLink();
  const dv = departValue();
  const bk = breakKey();
  const timeForm =
    `<div class="navi-row navi-time"><label>出発 <input type="datetime-local" data-act="depart" value="${esc(dv)}"></label>` +
    (dv ? `<button type="button" data-act="depart-now">今にする</button>` : `<span class="muted">(空なら今)</span>`) +
    `<label>休憩 <select data-act="breaks">` +
    (Object.keys(BREAKS) as BreakKey[]).map((k) => `<option value="${k}"${bk === k ? " selected" : ""}>${BREAKS[k].label}</option>`).join("") +
    `</select></label></div>`;
  let result = "";
  if (busy) result = `<p class="muted">道筋を計算中…</p>`;
  else if (message) result = `<p class="navi-error">${esc(message)}</p>`;
  else if (plan) {
    const freeLen = (plan.straightSpans ?? plan.freeSpans).reduce((s, f) => s + f.to - f.from, 0);
    const roadLen = plan.freeSpans.reduce((s, f) => s + f.to - f.from, 0) - freeLen;
    const expLen = plan.expSpans.reduce((s, f) => s + f.to - f.from, 0);
    const allChecked = checks.length === plan.links.length && checks.every((c) => c && "line" in c);
    const offCount = checks.reduce((s, c) => s + (c && "offs" in c ? c.offs.length : 0), 0);
    result =
      closureNote() +
      tollNote() +
      `<p class="navi-summary">${plan.routes.map((r) => esc(name(r))).join(" → ")}<br>` +
      `約${kmText(plan.length)}km・経由地 ${plan.waypoints.length - 1} 個・リンク ${plan.links.length} 本` +
      timeSummary() +
      `<br>まだ通っていない道 約${kmText(plan.freshLength)}km(${plan.length > 0 ? Math.round((plan.freshLength / plan.length) * 100) : 0}%)` +
      (plan.freshSpans.length ? `<span class="muted">・線の真ん中が橙の所</span>` : "") +
      (expLen > 0 ? `<br><span class="muted">緑は高速道路(約${kmText(expLen)}km。経由地は置かず、どの高速道路を通るかは Google マップに任せる)</span>` : "") +
      (roadLen > 0.5
        ? `<br><span class="muted">細い線は一般道(データにない道。約${kmText(roadLen)}km。道の形は OSRM の経路 © OpenStreetMap contributors、案内は Google マップに任せる)</span>`
        : "") +
      (freeLen > 0 ? `<br><span class="muted">点線は一般道(Google マップに道を任せる。長さは直線で約${kmText(freeLen)}km)</span>` : "") +
      (roadsNote ? `<br><span class="muted">${esc(roadsNote)}</span>` : "") +
      `</p>` +
      `<ol class="navi-links">` +
      plan.links
        .map((l, i) => {
          const c = checks[i];
          const check = !c
            ? ""
            : "error" in c
              ? `<br><span class="navi-error">${esc(c.error)}</span>`
              : `<br><span class="${c.offs.length ? "navi-error" : "navi-ok"}">Google ${kmText(c.googleLength)}km` +
                (c.duration > 0 ? `・${durationText(c.duration)}(渋滞予測)` : "") +
                (c.offs.length ? `・道筋から外れる所 ${c.offs.length} か所` : "・道筋どおり") +
                `</span>`;
          return (
            `<li><span class="navi-dot" style="background:${COLORS[i % COLORS.length]}"></span>` +
            `<span class="navi-link-text">${l.routes.map((r) => esc(name(r))).join(" → ")}<br><span class="muted">${kmText(l.from)}〜${kmText(l.to)}km・経由地 ${l.waypoints.length} 個${linkTime(l.from, l.to)}</span>${check}</span>` +
            `<a class="button" href="${esc(l.url)}" target="_blank" rel="noopener">開く</a>` +
            `<button type="button" data-copy="${i}">コピー</button></li>`
          );
        })
        .join("") +
      `</ol>` +
      `<div class="navi-row"><button type="button" data-act="copy-all">まとめてコピー</button>` +
      `<button type="button" data-act="image">コースの画像</button>` +
      (typeof navigator.share === "function" ? `<button type="button" data-act="share">共有</button>` : "") +
      `</div>` +
      `<div class="navi-row">` +
      `<button type="button" data-act="check"${checking ? " disabled" : ""}>${checking ? "Google に問い合わせ中…" : `Google で確かめる・渋滞予測(${plan.links.length} 回)`}</button>` +
      (offCount ? `<button type="button" data-act="fix">外れた所に経由地を足す</button>` : "") +
      (extra.length ? `<button type="button" data-act="clear-extra">足した経由地 ${extra.length} 個を消す</button>` : "") +
      `</div>` +
      (allChecked && !offCount ? `<p class="navi-ok">Google の道は、どのリンクも道筋どおりでした</p>` : "") +
      (checks.length ? `<p class="muted">灰色の線が Google の道、赤は道筋から外れた所です。</p>` : "") +
      `<p class="muted">どのリンクも出発地は現在地です。前のリンクの目的地に着いたら次のリンクを開いてください。` +
      `経由地に着くたびに「到着」と出ることがありますが、そのまま進めば大丈夫です。` +
      `有料道路を避けたいときは、Google マップの経路オプションで「有料道路を使用しない」にしてください。</p>`;
  }
  const courseList = courses
    .map((c, i) => `<option value="${i}"${c.name === pickedCourse ? " selected" : ""}>${c.guide ? "📱 " : ""}${esc(c.name)}(${esc(MODE_LABELS[c.mode] ?? "")}${c.fresh && c.fresh !== "off" ? "・未走行優先" : ""})</option>`)
    .join("");
  panel.innerHTML =
    `<div class="navi-head"><h2>🧭 ナビ・コース</h2><button type="button" data-act="close" aria-label="閉じる">×</button></div>` +
    `<details class="navi-help"${(helpOpen ?? (points.length < 2 && !window.matchMedia("(max-width: 720px)").matches)) ? " open" : ""}><summary>使い方</summary><p class="muted">地図を押して、出発 → 通りたい道の上 → … → 到着 の順に点を置きます(点はドラッグで動かせます)。` +
    `点の ↑↓ で順番を入れ替え、＋ を押してから地図を押すとその後ろに点を入れられます。` +
    `道を乗り換えるところでは、乗り換えた先の道の上に点を置くと確実です。選んだ道の選び方で道筋を作り、Google マップのナビ用リンクにします。` +
    `都道府県道は国道より少し遠回りとみなして国道を優先します。「一般道」まで使うと、データの道の切れ目や道から離れた点を、Google マップに任せる区間(点線)でつなぎます。` +
    `「高速も使う」にすると、速い高速道路(緑)も使って、遠くの点の間は高速道路で移動します。高速道路には経由地を置かず、降りた少し先に経由地を置きます。` +
    `高速道路を走りたくない区間は、その区間の下の道の上に点を置いてください。` +
    `「まだ通っていない道を優先」にすると、走行の記録でまだ通っていない国道・都道府県道・高速道路を近いとみなして選び、少し遠回りでも未走行の道を通ります(線の真ん中が橙の所)。` +
    `「同じ道の行き帰りを避ける」にすると、前の区間で通った道を後の区間では遠回り(2倍の長さ)とみなし、行きと帰りで別の道を選びます。</p></details>` +
    `<label class="navi-per">道の選び方 <select data-act="mode">` +
    (Object.keys(MODE_LABELS) as NaviMode[]).map((k) => `<option value="${k}"${m === k ? " selected" : ""}>${MODE_LABELS[k]}</option>`).join("") +
    `</select></label>` +
    `<label class="navi-per">まだ通っていない道を優先 <select data-act="fresh">` +
    (Object.keys(FRESH_LABELS) as FreshLevel[]).map((k) => `<option value="${k}"${fresh === k ? " selected" : ""}>${FRESH_LABELS[k]}</option>`).join("") +
    `</select></label>` +
    `<label class="navi-per"><input type="checkbox" data-act="reuse"${avoidReuse() ? " checked" : ""}> 同じ道の行き帰りを避ける(周回コース)</label>` +
    (pts ? `<ol class="navi-points">${pts}</ol>` : "") +
    (insertAt !== null ? `<div class="navi-row"><button type="button" data-act="cancel-insert">点を入れるのをやめる(最後に足す)</button></div>` : "") +
    `<div class="navi-row">` +
    `<button type="button" data-act="undo"${points.length ? "" : " disabled"}>最後の点を消す</button>` +
    `<button type="button" data-act="back"${points.length >= 2 ? "" : " disabled"}>出発に戻る</button>` +
    `<button type="button" data-act="clear" class="danger"${points.length ? "" : " disabled"}>全部消す</button>` +
    `</div>` +
    timeForm +
    `<label class="navi-per">1本のリンクの経由地 <select data-act="per">` +
    `<option value="9"${per === 9 ? " selected" : ""}>9 個(Google マップのアプリ)</option>` +
    `<option value="3"${per === 3 ? " selected" : ""}>3 個(スマホのブラウザ)</option>` +
    `</select></label>` +
    result +
    `<details class="navi-courses"${(coursesOpen ?? (courses.length > 0 && points.length < 2)) ? " open" : ""}><summary>コース(${courses.length})</summary>` +
    (courseList
      ? `<div class="navi-row"><select data-act="course">${courseList}</select>` +
        `<button type="button" data-act="load-course">開く</button><button type="button" data-act="delete-course" class="danger">消す</button></div>`
      : `<p class="muted">保存したコースはまだありません</p>`) +
    `<div class="navi-row"><input type="text" data-course-name maxlength="60" placeholder="コースの名前" value="${esc(courseName)}">` +
    `<button type="button" data-act="save-course"${points.length >= 2 ? "" : " disabled"}>保存</button></div>` +
    `<p class="muted">${coursesOnServer ? "コースは MiniPC に保存するので、ほかの端末からも開けます。道筋ができてから保存すると、iPhone の走行ロガーの「ナビ」で音声案内できます(📱 の付いたコース)。" : "MiniPC に保存できないので、この端末のブラウザに保存します。"}</p>` +
    `</details>`;
  // 道筋の計算で上の中身の高さが変わっても、「コース」欄を操作したときの位置に保つ
  const top = coursesTop === null ? null : coursesOffset();
  if (top !== null) panel.scrollTop += top - coursesTop!;
}

/** 今のコースの名前(保存欄に入れたもの・開いたもの) */
let courseName = "";

async function loadCourses() {
  try {
    const r = await fetch(`${API}/navi/courses`);
    if (!r.ok || !r.headers.get("content-type")?.includes("json")) throw new Error(String(r.status));
    courses = (await r.json()) as Course[];
    coursesOnServer = true;
  } catch {
    courses = readJson<Course[]>(COURSES_KEY, []);
    coursesOnServer = false;
  }
  render();
}

async function saveCourse() {
  if (!panel || points.length < 2) return;
  const input = panel.querySelector<HTMLInputElement>("[data-course-name]");
  const nm = (input?.value ?? "").trim();
  if (!nm) {
    ctx?.toast(["コースの名前を入れてください"]);
    input?.focus();
    return;
  }
  courseName = nm;
  pickedCourse = nm;
  const course: Course = { name: nm, points: points.map(nf), mode: mode(), fresh: freshLevel(), avoidReuse: avoidReuse(), extra: extra.map(nf), depart: departValue() || undefined, breaks: breakKey() };
  if (coursesOnServer) {
    try {
      // iPhone アプリの音声案内のデータも一緒に送る(道筋ができているとき)
      const guide = plan ? buildGuide(plan, nm, routeName, times?.t) : undefined;
      const r = await fetch(`${API}/navi/courses`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...course, guide }) });
      if (!r.ok) throw new Error(String(r.status));
      courses = (await r.json()) as Course[];
      const laned = guide ? guide.man.filter((m) => m.lanes).length : 0;
      ctx?.toast([guide ? `コース「${nm}」を保存しました(アプリで音声案内できます。案内 ${guide.man.length} か所${laned ? `・うち車線つき ${laned} か所` : ""})` : `コース「${nm}」を保存しました`]);
      render();
      return;
    } catch {
      coursesOnServer = false;
    }
  }
  courses = [{ ...course, savedAt: new Date().toISOString() }, ...courses.filter((c) => c.name !== nm)];
  writeJson(COURSES_KEY, courses);
  ctx?.toast([`コース「${nm}」をこの端末に保存しました`]);
  render();
}

function selectedCourse(): Course | undefined {
  const sel = panel?.querySelector<HTMLSelectElement>('[data-act="course"]');
  return sel ? courses[Number(sel.value)] : undefined;
}

function openCourse() {
  const c = selectedCourse();
  if (!c) return;
  points = c.points.map(nf);
  insertAt = null;
  extra = (c.extra ?? []).map(nf);
  courseName = c.name;
  pickedCourse = c.name;
  writeJson(MODE_KEY, c.mode);
  writeJson(FRESH_KEY, c.fresh ?? "off");
  writeJson(REUSE_KEY, c.avoidReuse !== false);
  writeJson(DEPART_KEY, c.depart ?? "");
  writeJson(BREAKS_KEY, c.breaks && c.breaks in BREAKS ? c.breaks : "none");
  fitNext = true;
  changed();
}

async function removeCourse() {
  const c = selectedCourse();
  if (!c) return;
  // 消したあとは、一覧で次のコース(最後なら前のコース)を選んでおく
  const i = courses.indexOf(c);
  pickedCourse = (courses[i + 1] ?? courses[i - 1])?.name ?? "";
  if (coursesOnServer) {
    try {
      const r = await fetch(`${API}/navi/courses?name=${encodeURIComponent(c.name)}`, { method: "DELETE" });
      if (!r.ok) throw new Error(String(r.status));
      courses = (await r.json()) as Course[];
      render();
      return;
    } catch {
      coursesOnServer = false;
    }
  }
  courses = courses.filter((x) => x.name !== c.name);
  writeJson(COURSES_KEY, courses);
  render();
}

/** リンクを1本ずつ Google に問い合わせて、道筋と比べる */
async function checkWithGoogle() {
  const p = plan;
  if (!p || checking) return;
  checking = true;
  checks = p.links.map(() => null);
  // 出発日時の渋滞予測で問い合わせる。2本目からは、前のリンクの目的地に着くころ(今の見積もり)を出発にする
  const dep = departMs();
  checkedDepart = dep;
  const est = times;
  render();
  for (let i = 0; i < p.links.length; i++) {
    const l = p.links[i];
    const k = p.acc.findIndex((m) => m >= l.from - 0.5);
    const legDepart = dep + (est && k >= 0 ? est.t[k] * 1000 : 0);
    try {
      const r = await fetch(`${API}/gmaps/route`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ origin: originOf(p, i), destination: nf(l.dest), waypoints: l.waypoints.map(nf), traffic: true, departureTime: new Date(legDepart).toISOString() }),
      });
      const body = (await r.json().catch(() => ({ error: `MiniPC の応答 ${r.status}` }))) as { distance?: number; duration?: number; polyline?: string; error?: string };
      if (plan !== p) break; // 問い合わせ中に道筋が変わった
      if (body.error || !body.polyline) {
        checks[i] = { error: body.error ?? "Google の道を受け取れませんでした" };
        if (r.status === 429 || r.status === 404) break;
      } else checks[i] = compareRoute(p, l, decodePolyline(body.polyline), body.distance ?? 0, body.duration ?? 0);
    } catch {
      checks[i] = { error: "MiniPC につながりません(Google で確かめるには MiniPC の地図サーバーが必要です)" };
      break;
    }
    drawPlan(p);
    render();
  }
  checking = false;
  if (plan === p) {
    updateTimes();
    drawPlan(p);
    render();
  }
}

/** Google が外れた所の真ん中に経由地を足して、道筋を作り直す */
function fixOffs() {
  const p = plan;
  if (!p) return;
  let added = 0;
  for (const c of checks)
    if (c && "offs" in c)
      for (const o of c.offs) {
        extra.push(fixPoint(p, o));
        added++;
      }
  if (!added) return;
  ctx?.toast([`経由地を ${added} 個足しました。もう一度「Google で確かめる」で確かめられます`]);
  changed();
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    ctx?.toast(["コピーしました"]);
  } catch {
    window.prompt("コピーしてください", text);
  }
}

function onPanelClick(e: MouseEvent) {
  e.stopPropagation();
  const fold = (e.target as HTMLElement).closest("summary")?.parentElement as HTMLDetailsElement | null | undefined;
  if (fold) {
    // 押したときはまだ開閉の前
    if (fold.classList.contains("navi-courses")) coursesOpen = !fold.open;
    if (fold.classList.contains("navi-help")) helpOpen = !fold.open;
    return;
  }
  const el = (e.target as HTMLElement).closest<HTMLElement>("button, a");
  if (!el || !ctx) return;
  if (el.dataset.remove) {
    points.splice(Number(el.dataset.remove), 1);
    insertAt = null;
    changed();
    return;
  }
  if (el.dataset.up || el.dataset.down) {
    const i = Number(el.dataset.up ?? el.dataset.down);
    const j = el.dataset.up ? i - 1 : i + 1;
    if (j < 0 || j >= points.length) return;
    [points[i], points[j]] = [points[j], points[i]];
    insertAt = null;
    changed();
    return;
  }
  if (el.dataset.insert) {
    const i = Number(el.dataset.insert);
    insertAt = insertAt === i ? null : i;
    render();
    return;
  }
  if (el.dataset.copy && plan) {
    void copy(plan.links[Number(el.dataset.copy)].url);
    return;
  }
  switch (el.dataset.act) {
    case "close":
      closeNavi();
      break;
    case "cancel-insert":
      insertAt = null;
      render();
      break;
    case "image":
      void makeCourseImage();
      break;
    case "undo":
      insertAt = null;
      points.pop();
      changed();
      break;
    case "back":
      points.push({ ...points[0] });
      changed();
      break;
    case "clear":
      insertAt = null;
      points = [];
      extra = [];
      courseName = "";
      changed();
      break;
    case "copy-all":
      if (plan) void copy(linksText(plan, routeName));
      break;
    case "share":
      if (plan) void navigator.share({ title: courseName || "ナビ", text: linksText(plan, routeName) }).catch(() => undefined);
      break;
    case "check":
      void checkWithGoogle();
      break;
    case "fix":
      fixOffs();
      break;
    case "depart-now":
      writeJson(DEPART_KEY, "");
      departChanged();
      break;
    case "clear-extra":
      extra = [];
      changed();
      break;
    case "save-course":
      keepCourses();
      void saveCourse();
      break;
    case "load-course":
      keepCourses();
      openCourse();
      break;
    case "delete-course":
      keepCourses();
      void removeCourse();
      break;
  }
}

/** 出発日時・休憩が変わった: 冬の通行止めが変わるなら道筋から、そうでなければ時刻だけ直す */
function departChanged() {
  if (plan && closureKey(closuresOn(departMs())) !== closureKey(closures)) {
    schedule();
    return;
  }
  updateTimes();
  render();
}

function onPanelChange(e: Event) {
  const el = e.target as HTMLSelectElement;
  if (el.dataset.act === "course") pickedCourse = courses[Number(el.value)]?.name ?? "";
  if (el.dataset.act === "per") {
    writeJson(PER_LINK_KEY, Number(el.value));
    schedule();
  }
  if (el.dataset.act === "mode") {
    writeJson(MODE_KEY, el.value);
    schedule();
  }
  if (el.dataset.act === "reuse") {
    writeJson(REUSE_KEY, (el as unknown as HTMLInputElement).checked);
    schedule();
  }
  if (el.dataset.act === "fresh") {
    writeJson(FRESH_KEY, el.value);
    schedule();
  }
  if (el.dataset.act === "depart" || el.dataset.act === "breaks") {
    writeJson(el.dataset.act === "depart" ? DEPART_KEY : BREAKS_KEY, el.value);
    departChanged();
  }
}

/** 道筋の線の色: データの道 / 一般道(点線) / 高速道路 / まだ通っていない道 */
const CARD_COLORS = { road: "#7b1fa2", exp: "#0b8043", fresh: "#ef6c00" };

/** コースの道筋を、画像の線(色分け)にする */
export function courseLines(p: NaviPlan): CardLine[] {
  const inSpans = (spans: { from: number; to: number }[], i: number) => spans.some((f) => p.acc[i] >= f.from - 0.01 && p.acc[i + 1] <= f.to + 0.01);
  const out: (CardLine & { key: string })[] = [];
  for (let i = 0; i + 1 < p.path.length; i++) {
    const free = inSpans(p.straightSpans ?? p.freeSpans, i);
    const color = free ? CARD_COLORS.road : inSpans(p.freshSpans, i) ? CARD_COLORS.fresh : inSpans(p.expSpans, i) ? CARD_COLORS.exp : CARD_COLORS.road;
    const key = `${color}|${free}`;
    const last = out[out.length - 1];
    if (last?.key === key) last.coords.push(p.path[i + 1]);
    else out.push({ key, color, dashed: free, coords: [p.path[i], p.path[i + 1]] });
  }
  return out.map(({ key: _k, ...l }) => l);
}

/** コースの画像の文字の部分 */
export function courseCardInfo(
  p: NaviPlan,
  o: { title: string; mode: string; fresh: boolean; avoidReuse: boolean; points: number; routeName: (ref: string) => string },
): CardInfo {
  const sum = (spans: { from: number; to: number }[]) => spans.reduce((a, f) => a + f.to - f.from, 0);
  const km1 = (m: number) => (m / 1000).toFixed(1);
  const expLen = sum(p.expSpans);
  const freeLen = sum(p.straightSpans ?? p.freeSpans);
  const refs = [...new Set(p.spans.filter((sp) => sp.to - sp.from >= 300).map((sp) => sp.ref))];
  const kokudo = refs.filter((r) => r !== FREE_REF && !isExpRef(r) && !r.includes("-")).sort((a, b) => Number(a) - Number(b));
  const pref = refs.filter((r) => !isExpRef(r) && r.includes("-"));
  const exp = refs.filter(isExpRef);
  const sec = (label: string, list: string[]) => (list.length ? [{ label, count: list.length, names: list.slice(0, 40).map(o.routeName) }] : []);
  return {
    title: o.title,
    subtitle: [o.mode, o.fresh ? "未走行を優先" : "", o.avoidReuse ? "行き帰りの重複を避ける" : ""].filter(Boolean).join("・"),
    tiles: [
      { label: "距離", value: km1(p.length), unit: "km" },
      { label: "まだ通っていない道", value: km1(p.freshLength), unit: "km" },
      { label: "経由地", value: String(p.waypoints.length - 1), unit: "個" },
      { label: "リンク", value: String(p.links.length), unit: "本" },
    ],
    rows: [
      { color: CARD_COLORS.road, text: `国道・都道府県道(紫)` },
      ...(p.freshLength > 0 ? [{ color: CARD_COLORS.fresh, text: `まだ通っていない道(橙) 約${km1(p.freshLength)}km・${p.length > 0 ? Math.round((p.freshLength / p.length) * 100) : 0}%` }] : []),
      ...(expLen > 0 ? [{ color: CARD_COLORS.exp, text: `高速道路(緑) 約${km1(expLen)}km` }] : []),
      ...(freeLen > 0 ? [{ text: `点線は一般道(Google マップ任せ) 直線で約${km1(freeLen)}km` }] : []),
      { text: `選んだ点 ${o.points} か所(緑=出発・赤=到着)` },
    ],
    routes: [...sec("通る国道", kokudo), ...sec("通る都道府県道", pref), ...sec("通る高速道路", exp)],
    footer: "国道制覇マップ・ナビ・コース",
  };
}

/** 今のコースを画像にする(地図に道筋と点、距離・通る道など) */
async function makeCourseImage() {
  const p = plan;
  if (!p) return;
  const modal = openCardModal();
  try {
    const f = freshLevel();
    const info = courseCardInfo(p, {
      title: courseName || "ナビ・コース",
      mode: MODE_LABELS[mode()],
      fresh: f !== "off",
      avoidReuse: avoidReuse(),
      points: points.length,
      routeName,
    });
    const markers = points.map((q, i) => ({
      at: [q.lon, q.lat] as [number, number],
      color: i === 0 ? "#2e7d32" : i === points.length - 1 ? "#d32f2f" : CARD_COLORS.road,
    }));
    // 出発と到着が同じ周回コースは、出発の印を上に描く
    if (points.length > 1) markers.push(markers.shift()!);
    modal.status("地図を描いています…");
    const img = await renderRouteMap(courseLines(p), { width: 540, height: 560, markers });
    if (modal.closed) return;
    modal.show(composeCard(img, info), cardFileName(info.title));
  } catch (e) {
    modal.status(`画像を作れませんでした: ${(e as Error).message}`);
  }
}
