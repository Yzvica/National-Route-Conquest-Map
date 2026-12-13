// ログタブの「まとめ画像」: 旅行(期間)や1本のログの経路を地図に描き、距離・通った国道などのサマリーを添えた1枚の画像を作る。
// 画像はその場で作って見せるだけ(MiniPC には保存しない)。iPhone では長押しか「共有」で写真に保存できる
import * as maplibregl from "maplibre-gl";
import { km, num, roadStars } from "./gameView";
import type { PassedRoute, TripStats } from "./logView";
import type { PeriodItem } from "./period";
import type { RoadKm } from "./roadKm";
import type { DriveEvent, SavedLog } from "./store";
import { PANEL_MODES, TRIP_MODES, type ShowMode, type TravelTrip } from "./travel";
import { DATASET_LABELS, type DatasetKind } from "./types";

/** 画像の地図に描く線 */
export interface CardLine {
  coords: [number, number][];
  color: string;
  /** 記録が途切れた間(点線) */
  dashed?: boolean;
  /** 新規開拓した区間(自分用の画像で、ほかの線より太く上に描く) */
  fresh?: boolean;
}

/** 新規開拓した区間の色(経路の線の色と見分けやすい橙) */
export const FRESH_COLOR = "#ff9100";

/** 画像の文字の部分 */
export interface CardInfo {
  title: string;
  subtitle: string;
  /** 大きく出す数字 */
  tiles: { label: string; value: string; unit?: string }[];
  /** 手段ごとの内訳など(色の印つき) */
  rows: { color?: string; text: string }[];
  /** 表(自分用の道路の種類ごとの距離など)。なければ出さない */
  table?: { head: string[]; rows: string[][] };
  /** 通った道路(種別ごと) */
  routes: { label: string; count: number; names: string[] }[];
  footer: string;
}

/**
 * まとめ画像の種類。share: 人に見せる用(点数・制覇率を出さない)、
 * self: 自分の振り返り用(道路の種類ごとの距離・新規開拓・急な操作の回数などを足す)
 */
export type CardVariant = "share" | "self";

/** 自分用に足すもの */
export interface CardExtras {
  /** 道路の種類ごとの走った距離と新規開拓 */
  roadKm?: RoadKm[] | null;
  /** 運転評価の出来事(急な操作)。評価のないログは入れない */
  events?: DriveEvent[][];
  /** 道の酔いやすさ ★ */
  roadStars?: number;
  /** 地図に新規開拓の区間を強調して描いたか(凡例を出す) */
  fresh?: boolean;
}

const WD = "日月火水木金土";
/** "2026-11-07" → "2026/11/7(土)"。year=false なら年を付けない */
export function dayLabel(day: string, year = true): string {
  const wd = WD[new Date(`${day}T00:00:00Z`).getUTCDay()];
  const md = `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}(${wd})`;
  return year ? `${day.slice(0, 4)}/${md}` : md;
}

/** 期間の表示と日数。同じ年なら2つめの日付に年を付けない */
export function rangeLabel(from: string, to: string): string {
  if (from === to) return dayLabel(from);
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  return `${dayLabel(from)}〜${dayLabel(to, from.slice(0, 4) !== to.slice(0, 4))}・${days}日間`;
}

const pad = (n: number) => String(n).padStart(2, "0");
/** 日本時間の時:分(ブラウザの時間帯によらない) */
const hmJst = (ms: number) => {
  const d = new Date(ms + 9 * 3600_000);
  return `${d.getUTCHours()}:${pad(d.getUTCMinutes())}`;
};
const duration = (ms: number) => {
  const min = Math.round(ms / 60_000);
  return min >= 60 ? `${Math.floor(min / 60)}時間${pad(min % 60)}分` : `${min}分`;
};
const kmText = (m: number) => km(m, m >= 100_000 ? 0 : 1);

/** 何本ものログで通った路線を、路線ごとに足し合わせる(長い順) */
export function mergeRoutes(lists: PassedRoute[][]): PassedRoute[] {
  const by = new Map<string, PassedRoute>();
  for (const list of lists) {
    for (const r of list) {
      const k = `${r.kind}:${r.ref}`;
      const cur = by.get(k);
      by.set(k, cur ? { ...cur, m: cur.m + r.m } : { ...r });
    }
  }
  return [...by.values()].sort((a, b) => b.m - a.m);
}

const ROUTE_LABELS: [DatasetKind, string][] = [
  ["kokudo", "通った国道"],
  ["expressway", "通った高速道路"],
  ["prefroad", "通った都道府県道"],
];

/** 通った道路の欄。国道は番号の順、ほかは長い順に名前を並べる(多すぎる分は数だけ) */
export function routeSections(routes: PassedRoute[] | null, max = 40): CardInfo["routes"] {
  if (!routes) return [];
  return ROUTE_LABELS.flatMap(([kind, label]) => {
    let list = routes.filter((r) => r.kind === kind);
    if (!list.length) return [];
    if (kind === "kokudo") list = [...list].sort((a, b) => (Number(a.ref) || 9999) - (Number(b.ref) || 9999) || a.ref.localeCompare(b.ref));
    return [{ label, count: list.length, names: list.slice(0, max).map((r) => r.name) }];
  });
}

const footerText = (overall?: number) =>
  `国道制覇マップ${overall !== undefined ? `・いまの国道の総合制覇率 ${overall.toFixed(2)}%` : ""}`;

const modeOf = (id: ShowMode) => PANEL_MODES.find((m) => m.id === id) ?? PANEL_MODES[PANEL_MODES.length - 1];
const itemMode = (it: PeriodItem): ShowMode => (it.kind === "log" ? "car" : it.trip.mode);
const itemM = (it: PeriodItem) => (it.kind === "log" ? (it.log.m ?? 0) : it.trip.m);

/** 道路の種類ごとの距離の表(走ったものがなければ undefined) */
export function roadKmTable(list: RoadKm[] | null | undefined): CardInfo["table"] {
  if (!list?.length) return undefined;
  const known = list.every((k) => k.newM !== undefined);
  return {
    head: ["道路の種類", "走った距離", ...(known ? ["新規開拓"] : [])],
    rows: list.map((k) => [DATASET_LABELS[k.kind], `${kmText(k.m)} km`, ...(known ? [`${kmText(k.newM ?? 0)} km`] : [])]),
  };
}

/** 急な操作の回数の行。評価のあるログがなければ出さない */
function eventRow(events: DriveEvent[][] | undefined): CardInfo["rows"] {
  if (!events?.length) return [];
  const counts = new Map<string, number>();
  for (const e of events.flat()) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
  const total = [...counts.values()].reduce((s, n) => s + n, 0);
  const detail = [...counts].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join("・");
  return [{ text: `⚠️ 急な操作 ${total} 回${detail ? `(${detail})` : ""}` }];
}

/** 自分用に足す行と表 */
function selfParts(x: CardExtras): Pick<CardInfo, "rows" | "table"> {
  const rows: CardInfo["rows"] = x.fresh ? [{ color: FRESH_COLOR, text: "新しく走った道(新規開拓)" }] : [];
  rows.push(...eventRow(x.events));
  if (x.roadStars !== undefined) rows.push({ text: `〰️ 道の酔いやすさ ${roadStars(x.roadStars)}` });
  return { rows, table: roadKmTable(x.roadKm) };
}

/** 旅行(期間)や、チェックした何本かのログのまとめ */
export function periodCardInfo(opts: {
  variant?: CardVariant;
  extras?: CardExtras;
  title: string;
  /** 期間(なければ items の日付から) */
  from?: string;
  to?: string;
  items: PeriodItem[];
  routes: PassedRoute[] | null;
  overall?: number;
}): CardInfo {
  const { items } = opts;
  const days = items.map((i) => i.day).filter(Boolean).sort();
  const from = opts.from ?? days[0];
  const to = opts.to ?? days[days.length - 1];
  const total = items.reduce((s, i) => s + itemM(i), 0);
  const tiles: CardInfo["tiles"] = [{ label: "合計の距離", value: kmText(total), unit: "km" }];
  const cars = items.filter((i) => i.kind === "log");
  if (cars.length) tiles.push({ label: "運転", value: kmText(cars.reduce((s, i) => s + itemM(i), 0)), unit: "km" });
  const scored = cars.flatMap((i) => (i.kind === "log" && i.log.score !== undefined ? [i.log.score] : []));
  const self = opts.variant !== "share";
  if (self && scored.length) tiles.push({ label: "運転評価の平均", value: num(scored.reduce((s, x) => s + x, 0) / scored.length, 0), unit: "点" });
  const kokudo = opts.routes?.filter((r) => r.kind === "kokudo").length;
  if (kokudo) tiles.push({ label: "通った国道", value: String(kokudo), unit: "路線" });
  const rows: CardInfo["rows"] = [];
  for (const m of PANEL_MODES) {
    const list = items.filter((i) => itemMode(i) === m.id);
    if (!list.length) continue;
    const m2 = list.reduce((s, i) => s + itemM(i), 0);
    rows.push({ color: m.color, text: `${m.icon} ${m.label} ${list.length}${m.id === "car" ? "本" : "回"}・${kmText(m2)} km` });
  }
  const extra = self ? selfParts(opts.extras ?? {}) : { rows: [] };
  return {
    title: opts.title,
    subtitle: from && to ? rangeLabel(from, to) : "",
    tiles: tiles.slice(0, 4),
    rows: [...rows, ...extra.rows],
    ...(extra.table ? { table: extra.table } : {}),
    routes: routeSections(opts.routes),
    footer: footerText(self ? opts.overall : undefined),
  };
}

/** 1本の車のログのまとめ */
export function logCardInfo(
  log: SavedLog,
  stats: TripStats,
  routes: PassedRoute[] | null,
  opts: { variant?: CardVariant; overall?: number; extras?: CardExtras } = {},
): CardInfo {
  const self = opts.variant !== "share";
  const day = log.date;
  const time = stats.start !== undefined && stats.end !== undefined ? `${hmJst(stats.start)}〜${hmJst(stats.end)}` : "";
  const tiles: CardInfo["tiles"] = [{ label: "距離", value: kmText(stats.m), unit: "km" }];
  if (stats.movingMs !== undefined) tiles.push({ label: "走っていた時間", value: duration(stats.movingMs) });
  if (stats.avgKmh !== undefined) tiles.push({ label: "平均速度", value: num(stats.avgKmh, 0), unit: "km/h" });
  if (self && log.score !== undefined) tiles.push({ label: "運転評価", value: num(log.score, 0), unit: "点" });
  const rows: CardInfo["rows"] = [];
  if (stats.totalMs !== undefined) rows.push({ text: `⏱ かかった時間 ${duration(stats.totalMs)}${stats.maxKmh !== undefined ? `・最高 ${num(stats.maxKmh, 0)} km/h` : ""}` });
  const w = log.weather;
  if (w) rows.push({ text: `${w.icon} ${w.label}${w.tMin !== null && w.tMax !== null ? ` ${num(w.tMin, 0)}〜${num(w.tMax, 0)}℃` : ""}` });
  const extra = self ? selfParts(opts.extras ?? {}) : { rows: [] };
  return {
    title: `🚗 ${day ? dayLabel(day, false) + "の" : ""}ドライブ`,
    subtitle: [day ? dayLabel(day) : "", time, log.name].filter(Boolean).join("・"),
    tiles,
    rows: [...rows, ...extra.rows],
    ...(extra.table ? { table: extra.table } : {}),
    routes: routeSections(routes),
    footer: footerText(self ? opts.overall : undefined),
  };
}

/** 旅の記録(電車・飛行機など)の線 */
export function tripLines(t: TravelTrip): CardLine[] {
  const color = (TRIP_MODES.find((m) => m.id === t.mode) ?? TRIP_MODES[3]).color;
  return [...t.lines.map((coords) => ({ coords, color })), ...t.gaps.map((coords) => ({ coords, color, dashed: true }))];
}

export const carColor = () => modeOf("car").color;

// ---- 地図を描く ----

/** 線が全部入る範囲。線がなければ null */
export function linesBounds(lines: CardLine[]): [[number, number], [number, number]] | null {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const l of lines) {
    for (const [x, y] of l.coords) {
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    }
  }
  return w === Infinity ? null : [[w, s], [e, n]];
}

const TILE_URLS: { [id: string]: string } = {
  pale: "pale/{z}/{x}/{y}.png",
  blank: "blank/{z}/{x}/{y}.png",
  std: "std/{z}/{x}/{y}.png",
  photo: "seamlessphoto/{z}/{x}/{y}.jpg",
};

/**
 * 画面に出していない地図で線を描き、画像(canvas)にする。
 * width・height は CSS の px。scale 倍の大きさで描く(文字やタイルの見た目は画面と同じ大きさ)
 */
export async function renderRouteMap(
  lines: CardLine[],
  opts: { width: number; height: number; scale?: number; basemap?: string; markers?: { at: [number, number]; color: string }[] },
): Promise<HTMLCanvasElement> {
  const box = linesBounds(lines);
  if (!box) throw new Error("地図に描く線がありません");
  const scale = opts.scale ?? 2;
  const container = document.createElement("div");
  container.style.cssText = `position:fixed;left:-${opts.width + 1000}px;top:0;width:${opts.width}px;height:${opts.height}px;`;
  document.body.appendChild(container);
  const tiles = TILE_URLS[opts.basemap ?? "pale"] ?? TILE_URLS.pale;
  const feature = (l: CardLine) => ({
    type: "Feature" as const,
    properties: { color: l.color, dashed: !!l.dashed, fresh: !!l.fresh },
    geometry: { type: "LineString" as const, coordinates: l.coords },
  });
  const width = Math.max(opts.width, opts.height) >= 500 ? 4 : 3;
  const map = new maplibregl.Map({
    container,
    style: {
      version: 8,
      sources: {
        base: { type: "raster", tiles: [`https://cyberjapandata.gsi.go.jp/xyz/${tiles}`], tileSize: 256, maxzoom: 18 },
        lines: { type: "geojson", data: { type: "FeatureCollection", features: lines.filter((l) => l.coords.length > 1).map(feature) } },
        marks: {
          type: "geojson",
          data: {
            type: "FeatureCollection",
            features: (opts.markers ?? []).map((m) => ({ type: "Feature" as const, properties: { color: m.color }, geometry: { type: "Point" as const, coordinates: m.at } })),
          },
        },
      },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": "#ffffff" } },
        { id: "base", type: "raster", source: "base" },
        { id: "casing", type: "line", source: "lines", filter: ["!", ["get", "dashed"]], layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": "#ffffff", "line-width": width + 3, "line-opacity": 0.9 } },
        { id: "gap", type: "line", source: "lines", filter: ["get", "dashed"], paint: { "line-color": ["get", "color"], "line-width": width - 1, "line-dasharray": [2, 2] } },
        { id: "line", type: "line", source: "lines", filter: ["all", ["!", ["get", "dashed"]], ["!", ["get", "fresh"]]], layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": ["get", "color"], "line-width": width } },
        { id: "fresh-casing", type: "line", source: "lines", filter: ["get", "fresh"], layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": "#ffffff", "line-width": width + 7 } },
        { id: "fresh", type: "line", source: "lines", filter: ["get", "fresh"], layout: { "line-cap": "round", "line-join": "round" },
          paint: { "line-color": ["get", "color"], "line-width": width + 3 } },
        { id: "marks", type: "circle", source: "marks", paint: { "circle-radius": 6, "circle-color": ["get", "color"], "circle-stroke-color": "#ffffff", "circle-stroke-width": 2 } },
      ],
    },
    bounds: box,
    fitBoundsOptions: { padding: Math.round(Math.min(opts.width, opts.height) * 0.08), maxZoom: 13 },
    interactive: false,
    attributionControl: false,
    fadeDuration: 0,
    pixelRatio: scale,
    canvasContextAttributes: { preserveDrawingBuffer: true },
  });
  try {
    await new Promise<void>((resolve) => {
      // タイルが読めない(オフラインなど)ときも、線だけで描けるように時間で打ち切る
      const timer = setTimeout(resolve, 20_000);
      map.once("idle", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    const src = map.getCanvas();
    const out = document.createElement("canvas");
    out.width = src.width;
    out.height = src.height;
    out.getContext("2d")!.drawImage(src, 0, 0);
    return out;
  } finally {
    map.remove();
    container.remove();
  }
}

// ---- 画像にまとめる ----

const W = 1080;
const PAD = 56;
const FONT = `"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Yu Gothic", Meiryo, "Noto Sans JP", "Noto Sans CJK JP", sans-serif`;
const C = { bg: "#ffffff", fg: "#1d1d1f", muted: "#6b6b70", line: "#e3e3e6", chip: "#f0f0f2", accent: "#c2185b" };

/** 文字を幅に収まるように折り返す(日本語は1文字ずつ、英数字はそのまま) */
function wrap(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const ch of [...text]) {
    if (ctx.measureText(cur + ch).width > maxW && cur) {
      out.push(cur);
      cur = ch.trim() ? ch : "";
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/** 長すぎる1行を「…」で切る */
function fit(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text;
  let s = text;
  while (s && ctx.measureText(s + "…").width > maxW) s = [...s].slice(0, -1).join("");
  return s + "…";
}

/**
 * 地図と文字を1枚にまとめる。高さは中身に合わせる。
 * draw を2回(高さを測る・描く)呼ぶ
 */
export function composeCard(mapImage: CanvasImageSource & { width: number; height: number }, info: CardInfo): HTMLCanvasElement {
  const mapH = Math.round((mapImage.height / mapImage.width) * W);
  const draw = (ctx: CanvasRenderingContext2D, paint: boolean): number => {
    const text = (s: string, x: number, y: number, size: number, color = C.fg, weight = 400, align: CanvasTextAlign = "left") => {
      ctx.font = `${weight} ${size}px ${FONT}`;
      ctx.fillStyle = color;
      ctx.textAlign = align;
      ctx.textBaseline = "alphabetic";
      if (paint) ctx.fillText(s, x, y);
    };
    if (paint) {
      ctx.fillStyle = C.bg;
      ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    }
    let y = PAD;
    // 見出し
    ctx.font = `700 52px ${FONT}`;
    const titleLines = wrap(ctx, info.title, W - PAD * 2).slice(0, 2);
    for (const t of titleLines) {
      y += 60;
      text(t, PAD, y, 52, C.fg, 700);
    }
    if (info.subtitle) {
      ctx.font = `400 30px ${FONT}`;
      y += 48;
      text(fit(ctx, info.subtitle, W - PAD * 2), PAD, y, 30, C.muted);
    }
    y += 32;
    // 地図
    if (paint) {
      ctx.drawImage(mapImage, 0, y, W, mapH);
      ctx.font = `400 20px ${FONT}`;
      const credit = "地図: 地理院タイル";
      const cw = ctx.measureText(credit).width;
      ctx.fillStyle = "rgba(255,255,255,0.8)";
      ctx.fillRect(W - cw - 24, y + mapH - 34, cw + 24, 34);
      text(credit, W - 12, y + mapH - 10, 20, C.muted, 400, "right");
    }
    y += mapH + 44;
    // 大きな数字
    if (info.tiles.length) {
      // 列幅は中身の長さに合わせて配る。全部が入らないときは数字ごと同じ割合で小さくする
      // (「1時間30分」のような長い値が隣の列に重ならないように)
      const n = info.tiles.length;
      const GAP = 32;
      const avail = W - PAD * 2 - GAP * (n - 1);
      const natural = info.tiles.map((t) => {
        ctx.font = `700 60px ${FONT}`;
        let w = ctx.measureText(t.value).width;
        if (t.unit) {
          ctx.font = `400 28px ${FONT}`;
          w += 8 + ctx.measureText(t.unit).width;
        }
        ctx.font = `400 26px ${FONT}`;
        return Math.max(w, ctx.measureText(t.label).width);
      });
      const sum = natural.reduce((s, w) => s + w, 0);
      const scale = Math.min(1, avail / sum);
      const extra = scale < 1 ? 0 : (avail - sum) / n;
      const vs = Math.floor(60 * scale);
      const us = Math.max(18, Math.floor(28 * scale));
      let x = PAD;
      info.tiles.forEach((t, i) => {
        const cw = natural[i] * scale + extra;
        ctx.font = `400 26px ${FONT}`;
        text(fit(ctx, t.label, cw), x, y + 28, 26, C.muted);
        ctx.font = `700 ${vs}px ${FONT}`;
        const vw = ctx.measureText(t.value).width;
        text(t.value, x, y + 100, vs, C.fg, 700);
        if (t.unit) text(t.unit, x + vw + Math.round(8 * scale), y + 100, us, C.muted);
        x += cw + GAP;
      });
      y += 132;
    }
    // 内訳
    for (const r of info.rows) {
      y += 46;
      let x = PAD;
      if (r.color) {
        if (paint) {
          ctx.fillStyle = r.color;
          ctx.fillRect(x, y - 24, 36, 10);
        }
        x += 52;
      }
      ctx.font = `400 32px ${FONT}`;
      text(fit(ctx, r.text, W - PAD - x), x, y, 32);
    }
    if (info.rows.length) y += 24;
    // 表(道路の種類ごとの距離)。1列めは左、数字の列は右にそろえる
    if (info.table) {
      const { head, rows } = info.table;
      const numCols = head.length - 1;
      const colW = 260;
      const right = (i: number) => W - PAD - (numCols - 1 - i) * colW;
      y += 28;
      if (paint) {
        ctx.fillStyle = C.line;
        ctx.fillRect(PAD, y - 4, W - PAD * 2, 2);
      }
      y += 44;
      head.forEach((h, i) => text(h, i === 0 ? PAD : right(i - 1), y, 26, C.muted, 400, i === 0 ? "left" : "right"));
      for (const r of rows) {
        y += 50;
        r.forEach((c, i) => text(c, i === 0 ? PAD : right(i - 1), y, 34, C.fg, i === 0 ? 400 : 700, i === 0 ? "left" : "right"));
      }
      y += 16;
    }
    // 通った道路(名前を札のように並べる)
    for (const sec of info.routes) {
      y += 28;
      if (paint) {
        ctx.fillStyle = C.line;
        ctx.fillRect(PAD, y - 4, W - PAD * 2, 2);
      }
      y += 48;
      text(`${sec.label}`, PAD, y, 32, C.fg, 700);
      ctx.font = `700 32px ${FONT}`;
      text(`${sec.count} 路線`, PAD + ctx.measureText(sec.label).width + 16, y, 28, C.muted);
      y += 20;
      const size = 28;
      const h = 48;
      let x = PAD;
      y += 8;
      ctx.font = `400 ${size}px ${FONT}`;
      const names = [...sec.names, ...(sec.count > sec.names.length ? [`ほか ${sec.count - sec.names.length} 路線`] : [])];
      for (const n of names) {
        const label = fit(ctx, n, W - PAD * 2 - 32);
        const w = ctx.measureText(label).width + 32;
        if (x + w > W - PAD && x > PAD) {
          x = PAD;
          y += h + 10;
        }
        if (paint) {
          ctx.fillStyle = C.chip;
          ctx.beginPath();
          ctx.roundRect(x, y, w, h, h / 2);
          ctx.fill();
        }
        text(label, x + 16, y + 34, size);
        x += w + 10;
      }
      y += h;
    }
    // 下の帯
    y += 44;
    if (paint) {
      ctx.fillStyle = C.accent;
      ctx.fillRect(0, y, W, 6);
    }
    y += 50;
    text(info.footer, PAD, y, 24, C.muted);
    return y + 32;
  };
  const measure = document.createElement("canvas").getContext("2d")!;
  const h = Math.ceil(draw(measure, false));
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = h;
  draw(canvas.getContext("2d")!, true);
  return canvas;
}

// ---- 画像を見せる枠 ----

export interface CardModal {
  /** 作っている途中の様子 */
  status(text: string): void;
  /** できた画像を出す */
  show(canvas: HTMLCanvasElement, fileName: string): void;
  /** できた画像を何種類か出し、上のボタンで切り替えられるようにする(最後に選んだ種類を覚える) */
  showVariants(list: { id: string; label: string; canvas: HTMLCanvasElement; fileName: string }[]): void;
  /** 閉じられたか(閉じたら作るのをやめる) */
  readonly closed: boolean;
}

const VARIANT_KEY = "nrcm:cardVariant:v1";
const readVariant = () => {
  try {
    return localStorage.getItem(VARIANT_KEY);
  } catch {
    return null;
  }
};
const writeVariant = (id: string) => {
  try {
    localStorage.setItem(VARIANT_KEY, id);
  } catch {
    // 保存できなくても切り替えはできる
  }
};

/** 画像を出す枠を開く。保存・共有のボタンつき */
export function openCardModal(): CardModal {
  let closed = false;
  let url: string | null = null;
  const el = document.createElement("div");
  el.className = "card-modal";
  el.innerHTML = `<div class="card-box" role="dialog" aria-label="まとめ画像">
      <div class="card-head"><strong>まとめ画像</strong><span class="spacer"></span><button type="button" class="card-close" aria-label="閉じる">×</button></div>
      <div class="card-variants" role="tablist" hidden></div>
      <p class="muted card-status">画像を作っています…</p>
      <div class="card-img"></div>
      <div class="card-actions" hidden>
        <a class="button card-save" download>画像を保存</a>
        <button type="button" class="secondary card-share" hidden>共有…</button>
      </div>
      <p class="muted card-hint" hidden>iPhone では画像を長押しして「写真に保存」もできます。</p>
    </div>`;
  const close = () => {
    closed = true;
    if (url) URL.revokeObjectURL(url);
    el.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
  el.addEventListener("click", (e) => {
    if (e.target === el || (e.target as HTMLElement).closest(".card-close")) close();
  });
  document.addEventListener("keydown", onKey);
  document.body.appendChild(el);
  const q = <T extends HTMLElement>(s: string) => el.querySelector<T>(s)!;
  /** 画像を出し、保存・共有のボタンをその画像にする */
  let shown = 0;
  const showOne = (canvas: HTMLCanvasElement, fileName: string) => {
    // 切り替えを続けて押したときは、最後に選んだ画像だけを出す
    const turn = ++shown;
    canvas.toBlob((blob) => {
      if (!blob || closed || turn !== shown) return;
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(blob);
      const img = document.createElement("img");
      img.src = url;
      img.alt = "まとめ画像";
      q(".card-img").replaceChildren(img);
      q(".card-status").hidden = true;
      const save = q<HTMLAnchorElement>(".card-save");
      save.href = url;
      save.download = fileName;
      q(".card-actions").hidden = false;
      q(".card-hint").hidden = false;
      const file = new File([blob], fileName, { type: "image/png" });
      const share = q<HTMLButtonElement>(".card-share");
      if (navigator.canShare?.({ files: [file] })) {
        share.hidden = false;
        share.onclick = () => void navigator.share({ files: [file] }).catch(() => undefined);
      }
    }, "image/png");
  };
  return {
    get closed() {
      return closed;
    },
    status(text) {
      q(".card-status").textContent = text;
    },
    show(canvas, fileName) {
      showOne(canvas, fileName);
    },
    showVariants(list) {
      if (closed || !list.length) return;
      const box = q(".card-variants");
      const pick = (id: string) => {
        const v = list.find((x) => x.id === id) ?? list[0];
        writeVariant(v.id);
        for (const b of box.querySelectorAll<HTMLButtonElement>("button")) b.setAttribute("aria-selected", String(b.dataset.variant === v.id));
        showOne(v.canvas, v.fileName);
      };
      box.innerHTML = list
        .map((v) => `<button type="button" role="tab" data-variant="${v.id}">${v.label}</button>`)
        .join("");
      box.hidden = list.length < 2;
      box.onclick = (e) => {
        const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-variant]");
        if (b) pick(b.dataset.variant!);
      };
      pick(readVariant() ?? list[0].id);
    },
  };
}

/** ファイル名に使えない文字を除く */
export const cardFileName = (title: string, suffix = "") => `${title.replace(/[\\/:*?"<>|\s]+/g, "_").replace(/^[_🚗🧳]+/u, "") || "まとめ"}${suffix}.png`;
