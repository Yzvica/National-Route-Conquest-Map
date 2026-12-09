// 車窓スポット案内の計算(地図サーバー・確認用スクリプト・アプリ移植の元)
//
// - 進行方向とスポットの方位の差から、左右・何時の方向・距離を出す
// - 標高データ(国土地理院 DEM)で、今いる所からスポットの頂(建物なら屋根の高さ)まで
//   間に山が挟まっていないかを調べる。地球の丸みと大気の屈折(係数 0.13)も入れる
// - 小さい建物は遠くだと見えないので、見かけの高さ(角度)が小さすぎるものは数えない
//
// 標高は sampler(lat, lon) => 標高 m(海・不明は 0 か null)で渡す。DEM の読み方は使う側に任せる。

export const EARTH_R = 6371008.8;
const REFRACTION_K = 0.13;
const R_EFF = EARTH_R / (1 - REFRACTION_K);
const RAD = Math.PI / 180;

/** 目の高さ(地面から m)。電車は床が高く、高架も多いので少し高め */
export const EYE_HEIGHT = { car: 1.2, ride: 1.5, train: 2.5, other: 1.5 };

/** 種類ごとの既定(高さが分からない建物の高さ m・最大距離 km・見かけの高さの下限 度) */
export const KIND_INFO = {
  peak: { label: "山", height: 0, maxKm: 150, minAngle: 0.1 },
  volcano: { label: "山", height: 0, maxKm: 150, minAngle: 0.1 },
  castle: { label: "城", height: 25, maxKm: 15, minAngle: 0.15 },
  pagoda: { label: "塔", height: 30, maxKm: 15, minAngle: 0.15 },
  temple: { label: "寺", height: 15, maxKm: 1, minAngle: 0.5 },
  shrine: { label: "神社", height: 12, maxKm: 1, minAngle: 0.5 },
  tower: { label: "塔", height: 50, maxKm: 80, minAngle: 0.1 },
  dam: { label: "ダム", height: 40, maxKm: 10, minAngle: 0.15 },
  lake: { label: "湖", height: 0, maxKm: 8, minAngle: 0 },
  waterfall: { label: "滝", height: 30, maxKm: 4, minAngle: 0.15 },
  viewpoint: { label: "名所", height: 10, maxKm: 2, minAngle: 0.3 },
};

export function dist(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * RAD, p2 = lat2 * RAD;
  const dp = p2 - p1, dl = (lon2 - lon1) * RAD;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** 方位(北=0、時計回り、度) */
export function bearing(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * RAD, p2 = lat2 * RAD, dl = (lon2 - lon1) * RAD;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

/** 大円上で start から brg 方向へ d m 進んだ点 */
export function destination(lat, lon, brg, d) {
  const p1 = lat * RAD, l1 = lon * RAD, th = brg * RAD, dr = d / EARTH_R;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(dr) + Math.cos(p1) * Math.sin(dr) * Math.cos(th));
  const l2 = l1 + Math.atan2(Math.sin(th) * Math.sin(dr) * Math.cos(p1), Math.cos(dr) - Math.sin(p1) * Math.sin(p2));
  return [p2 / RAD, l2 / RAD];
}

/** -180〜180 に直す */
export function wrap180(a) {
  return ((((a + 180) % 360) + 360) % 360) - 180;
}

/**
 * 進行方向から見たスポットの向き。
 * rel: 右が+ の角度、clock: 1〜12 時、side: 前/右前/右/右後ろ/後ろ/左後ろ/左/左前
 */
export function relativeDirection(heading, brg) {
  const rel = wrap180(brg - heading);
  let clock = Math.round(rel / 30);
  clock = ((clock % 12) + 12) % 12;
  if (clock === 0) clock = 12;
  const a = Math.abs(rel);
  let side;
  if (a <= 15) side = "正面";
  else if (a >= 165) side = "真後ろ";
  else {
    const lr = rel > 0 ? "右" : "左";
    side = a <= 67.5 ? `${lr}前方` : a < 112.5 ? `${lr}` : `${lr}後方`;
  }
  return { rel, clock, side, window: a <= 15 ? "front" : a >= 165 ? "back" : rel > 0 ? "right" : "left" };
}

/**
 * 見通しの判定。
 * 観測点(標高 + 目の高さ)からスポットの頂(top m)を見て、間の地形がそれより上に出ていないか。
 * 戻り値 visibleM: 頂から何 m 下まで見えるか(0 以下なら隠れている)、clearM: 頂の上の余裕、angle: 頂の見上げ角(度)、
 * blocker: 一番邪魔をした所(距離 m・標高)
 */
export function lineOfSight(sampler, obs, target, opts = {}) {
  const d = dist(obs.lat, obs.lon, target.lat, target.lon);
  if (d < 1) return { d, visibleM: target.top - obs.h, angle: 90, blocker: null };
  const step = Math.max(opts.minStep ?? 30, Math.min(opts.maxStep ?? 200, d / (opts.samples ?? 400)));
  // 近くの土手・切り通し・防音壁は DEM で分からないので、近すぎる所は見ない(車から見て数十 m)
  const skipNear = opts.skipNear ?? 150;
  // 頂のすぐ手前(100m)は DEM のずれで頂そのものに当たるので見ない
  const skipFar = opts.skipFar ?? 100;
  // スポット自身の山体(頂から ownR 以内)。「どれだけ見えるか」は、これより手前の地形と比べる
  const ownR = opts.ownR ?? Math.min(3000, d * 0.15);
  const drop = (x) => (x * x) / (2 * R_EFF);
  const tAngle = (target.top - obs.h - drop(d)) / d;
  const brg = bearing(obs.lat, obs.lon, target.lat, target.lon);
  let maxAll = -Infinity;
  let maxFore = -Infinity;
  let blocker = null;
  for (let x = skipNear; x < d - skipFar; x += step) {
    const [la, lo] = destination(obs.lat, obs.lon, brg, x);
    const h = sampler(la, lo);
    if (h == null || !Number.isFinite(h)) continue;
    const ang = (h - obs.h - drop(x)) / x;
    if (ang > maxAll) maxAll = ang;
    if (x < d - ownR && ang > maxFore) {
      maxFore = ang;
      blocker = { x, h };
    }
  }
  // clearM: 頂がさえぎられずに見えている余裕(0 未満なら頂は隠れている)
  const clearM = maxAll === -Infinity ? Infinity : (tAngle - maxAll) * d;
  // visibleM: 手前の地形の線より上に出ている山体の高さ(頂から何 m 下まで見えるか)
  const visibleM = clearM < 0 ? clearM : maxFore === -Infinity ? target.top - obs.h : (tAngle - maxFore) * d;
  return { d, visibleM, clearM, angle: Math.atan(tAngle) / RAD, blocker };
}

/**
 * 有名さ(案内の優先度)。山は高いほど・Wikipedia があるほど上(富士山 ≒ 14、2000m 級 ≒ 4、1000m 級 ≒ 1)。
 * 小さな山や近くの寺社が、大きな山の案内の枠を取らないようにする
 */
export function fame(s) {
  const w = s.wiki ? 1 : 0.4;
  if (s.kind === "peak" || s.kind === "volcano") return w * Math.max(0.3, ((s.ele ?? 0) / 1000) ** 2);
  const base = { castle: 3, pagoda: 2, tower: 2, lake: 2, dam: 1, waterfall: 1, viewpoint: 0.8, temple: 0.5, shrine: 0.5 }[s.kind] ?? 0.5;
  return w * base;
}

/** スポットの頂の標高(DEM と OSM の値・建物の高さから) */
export function spotTop(spot, sampler) {
  const info = KIND_INFO[spot.kind] ?? KIND_INFO.viewpoint;
  if (spot.kind === "peak" || spot.kind === "volcano") {
    const dem = sampler(spot.lat, spot.lon);
    return Math.max(spot.ele ?? 0, dem ?? 0);
  }
  const ground = sampler(spot.lat, spot.lon) ?? 0;
  return ground + (spot.height ?? info.height);
}

/**
 * ある地点・向きで見えるスポットを調べる。
 * spots: [{id, name, kind, lat, lon, ele?, height?, wiki?}]
 * pos: {lat, lon, heading, mode}
 * 戻り値: 見えるもの(見かけの大きさ順)
 */
export function visibleSpots(sampler, spots, pos, opts = {}) {
  const eye = EYE_HEIGHT[pos.mode] ?? EYE_HEIGHT.car;
  const ground = sampler(pos.lat, pos.lon) ?? 0;
  const obs = { lat: pos.lat, lon: pos.lon, h: ground + eye + (opts.extraHeight ?? 0) };
  const out = [];
  for (const s of spots) {
    const info = KIND_INFO[s.kind] ?? KIND_INFO.viewpoint;
    const d = dist(pos.lat, pos.lon, s.lat, s.lon);
    const maxKm = s.maxKm ?? info.maxKm;
    if (d > maxKm * 1000) continue;
    const brg = bearing(pos.lat, pos.lon, s.lat, s.lon);
    const dir = relativeDirection(pos.heading, brg);
    if (s.kind === "lake") {
      // 湖は面なので見通しは見ず、近さだけで(形のない点データのため)
      out.push({ spot: s, d, brg, ...dir, visibleM: 0, angle: 0, score: (1 - d / (maxKm * 1000)) * fame(s) });
      continue;
    }
    const top = spotTop(s, sampler);
    // 頂が地平線の下なら山を見るまでもない
    if (top - obs.h - (d * d) / (2 * R_EFF) < 0) continue;
    const isPeak = s.kind === "peak" || s.kind === "volcano";
    const los = lineOfSight(sampler, obs, { lat: s.lat, lon: s.lon, top }, opts);
    // 山は頂から 30m 以上(遠いほど多く)、建物は高さの 1/3 以上が見えていること
    const need = isPeak ? Math.max(30, d / 1000) : (top - (sampler(s.lat, s.lon) ?? 0)) / 3;
    if (los.visibleM < need) continue;
    // 見かけの高さ: 山は見えている部分、建物は建物の高さ
    const shownM = isPeak ? los.visibleM : Math.min(los.visibleM, top - (sampler(s.lat, s.lon) ?? 0));
    const apparent = Math.atan(shownM / d) / RAD;
    if (apparent < info.minAngle) continue;
    // 並べる順: 見かけの大きさ × 有名さ
    const score = apparent * fame(s);
    out.push({ spot: s, d, brg, ...dir, visibleM: los.visibleM, angle: los.angle, apparent, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

/** 案内の文(音声と画面) */
/**
 * 読み上げる名前。同じ名前の山が多い(駒ヶ岳など)ので、Wikipedia の記事名が名前を含んでいて長ければそちらを使う
 * (ja:甲斐駒ヶ岳 → 甲斐駒ヶ岳)
 */
export function spokenName(s) {
  const w = typeof s.wiki === "string" && s.wiki.startsWith("ja:") ? s.wiki.slice(3).replace(/\s*\(.*\)$/, "").replace(/_/g, " ") : null;
  return w && w !== s.name && w.includes(s.name) && w.length <= s.name.length + 4 ? w : s.name;
}

export function announceText(v) {
  const s = { ...v.spot, name: spokenName(v.spot) };
  const km = v.d >= 10000 ? `${Math.round(v.d / 1000)}キロ` : v.d >= 1000 ? `${(v.d / 1000).toFixed(1)}キロ` : `${Math.round(v.d / 100) * 100}メートル`;
  const ele = (s.kind === "peak" || s.kind === "volcano") && s.ele ? `(${Math.round(s.ele)}m)` : "";
  return `${v.side} ${v.clock}時の方向に ${s.name}${ele}、${km}先`;
}

/**
 * 進行方向を軌跡から出す(GPS の course が使えないとき・止まっているとき用)。
 * pts: [{lat, lon}] の i 番目について、前後 span m ぶんの向き
 */
export function trackHeading(pts, i, span = 100) {
  let j = i, k = i;
  while (j > 0 && dist(pts[j].lat, pts[j].lon, pts[i].lat, pts[i].lon) < span / 2) j--;
  while (k < pts.length - 1 && dist(pts[k].lat, pts[k].lon, pts[i].lat, pts[i].lon) < span / 2) k++;
  if (j === k || dist(pts[j].lat, pts[j].lon, pts[k].lat, pts[k].lon) < 10) return null;
  return bearing(pts[j].lat, pts[j].lon, pts[k].lat, pts[k].lon);
}

/**
 * 軌跡を通して、スポットごとに見えていた区間をまとめる(走行後の振り返り・確認用)。
 * samples: [{t, lat, lon, heading}] (t は秒)
 * 戻り値: [{spot, from, to, best: その区間で一番よく見えた瞬間の結果}]
 */
export function visibilityWindows(sampler, spots, samples, mode, opts = {}) {
  const gap = opts.gapSec ?? 60;
  const minSec = opts.minSec ?? 15;
  const open = new Map();
  const done = [];
  for (const p of samples) {
    if (p.heading == null) continue;
    if (!opts.ignoreDark && sunAltitude(p.t, p.lat, p.lon) < DAYLIGHT_SUN_ALT) continue;
    const vis = visibleSpots(sampler, spots, { ...p, mode }, opts);
    for (const v of vis) {
      const w = open.get(v.spot.id);
      if (w && p.t - w.to <= gap) {
        w.to = p.t;
        w.n++;
        if (v.score > w.best.score) w.best = { ...v, t: p.t, lat: p.lat, lon: p.lon };
      } else {
        if (w) done.push(w);
        open.set(v.spot.id, { spot: v.spot, from: p.t, to: p.t, n: 1, first: { ...v, t: p.t, lat: p.lat, lon: p.lon }, best: { ...v, t: p.t, lat: p.lat, lon: p.lon } });
      }
    }
  }
  for (const w of open.values()) done.push(w);
  return done.filter((w) => w.to - w.from >= minSec).sort((a, b) => a.from - b.from);
}

/**
 * 太陽の高度(度)。t は UNIX 秒。暗いと山は見えないので、案内は太陽が -4 度(薄明)より上のときだけにする
 */
export function sunAltitude(t, lat, lon) {
  const d = t / 86400 + 2440587.5 - 2451545.0;
  const g = (357.529 + 0.98560028 * d) * RAD;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
  const e = (23.439 - 0.00000036 * d) * RAD;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const ha = ((gmst * 15 + lon) * RAD - ra);
  const alt = Math.asin(Math.sin(lat * RAD) * Math.sin(dec) + Math.cos(lat * RAD) * Math.cos(dec) * Math.cos(ha));
  return alt / RAD;
}
export const DAYLIGHT_SUN_ALT = -4;

/**
 * 同じ山の峰(富士山の剣ヶ峰・白山岳…、鹿島槍ヶ岳 北峰など)を1つにまとめる。
 * 1.2km 以内の峰は、Wikipedia があるもの → 名前が山・岳で終わるもの → 高いもの の順で1つ残す(名前・標高・位置はその峰のまま)。
 * 槍ヶ岳と南岳(約2km)のような別の山はまとめない
 */
export function mergePeaks(spots, radiusM = 1200) {
  const peaks = spots.filter((s) => s.kind === "peak" || s.kind === "volcano");
  const rest = spots.filter((s) => !(s.kind === "peak" || s.kind === "volcano"));
  const rank = (s) => (s.wiki ? 4 : 0) + (/(山|岳|富士)$/.test(s.name) ? 2 : 0) + (s.ele ?? 0) / 10000;
  peaks.sort((a, b) => rank(b) - rank(a));
  const kept = [];
  for (const p of peaks) {
    if (kept.some((q) => dist(q.lat, q.lon, p.lat, p.lon) < radiusM)) continue;
    kept.push(p);
  }
  return [...kept, ...rest];
}

/**
 * 声の案内の順番(アプリの ScenicCore.Announcer と同じ)。
 * - 3回続けて(15秒おきで30秒)見えたものだけ(一瞬だけ見えるものは言わない)
 * - 後ろ(進行方向から105度より後ろ。4時・8時より後ろ)は言わない
 * - 今見えているものの点数の上位 top 個(山)と、山以外の上位1個(寺社・城など。山に枠を取られないよう別に数える)から、まだ言っていないものを1つ
 * - 案内の間は gap 秒あける。同じスポットは前に言ってから repeat 秒(45分)たつまで言わない
 */
export class Announcer {
  constructor(o = {}) {
    this.gap = o.gap ?? 60;
    this.repeat = o.repeat ?? 2700;
    this.forget = o.forget ?? 60;
    this.top = o.top ?? 3;
    this.maxRel = o.maxRel ?? 105;
    this.lastSaid = -Infinity;
    this.saidAt = new Map();
    this.seenAt = new Map();
    this.firstSeen = new Map();
  }
  update(t, hits) {
    for (const [id, last] of this.seenAt) {
      if (t - last > this.forget) {
        this.seenAt.delete(id);
        this.firstSeen.delete(id);
      }
    }
    const fresh = [];
    let nPeak = 0, nOther = 0;
    hits.forEach((h) => {
      const peak = h.spot.kind === "peak" || h.spot.kind === "volcano";
      const i = peak ? nPeak++ : nOther++;
      const limit = peak ? this.top : 1;
      const id = h.spot.id;
      const last = this.seenAt.get(id);
      // 続けて見えているか(前の回 = 約15秒前にも見えていたか)
      if (last == null || t - last > 25) this.firstSeen.set(id, t);
      this.seenAt.set(id, t);
      if (i >= limit || Math.abs(h.rel) > this.maxRel) return;
      if (t - this.firstSeen.get(id) < 25) return;
      const said = this.saidAt.get(id);
      if (said != null && t - said < this.repeat) return;
      fresh.push(h);
    });
    if (t - this.lastSaid < this.gap || !fresh.length) return [];
    this.saidAt.set(fresh[0].spot.id, t);
    this.lastSaid = t;
    return [fresh[0]];
  }
}
