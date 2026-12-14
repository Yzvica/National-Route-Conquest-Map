#!/usr/bin/env node
// 車窓スポット案内の確認: 走行ログ(iPhone ロガーの走行フォルダ・location.csv・GPX)に沿って、
// どこで・どちらの窓に・どの山や建物が見えたはずかを計算し、報告(Markdown・CSV・地図の HTML)を作る。
//
//   node scripts/scenic_check.mjs --log <走行フォルダ|location.csv|track.gpx> [--log ...] --out <出力フォルダ>
//        [--mode car|ride|train] [--every 15] [--cache <キャッシュフォルダ>] [--spots spots.json] [--write-jsonl]
//
// --write-jsonl: 走行フォルダに scenic.jsonl(アプリが記録中に残すのと同じ形)を作る。車窓スポット案内が入る前の
//   アプリで記録した走行でも、DriveLog → AviUtl の動画に車窓スポットを出せるようにするため。
//   アプリの記録が既にある走行フォルダには書かない(scenic.jsonl を消せば作り直せる)
//
// - スポットは OpenStreetMap(Overpass API)から取る: 山(名前と標高があり Wikipedia/Wikidata のあるもの・1500m 以上)、
//   城・寺社・塔・ダム・湖・滝・展望地(Wikipedia のあるもの中心)。取ったものは キャッシュ/spots-*.json に残す
// - 標高は国土地理院の標高タイル(dem_png)。遠くは z11(約60m)、ログから 5km 以内は z13(約15m)。キャッシュ/dem に残す
// - 出力: report.md(見えた順の一覧と案内の文)、windows.csv、announce.csv(案内を流した場合のタイミング)、map.html
//
// 計算は server/scenic.mjs。必要なのは Node 18 以上だけ(追加のパッケージは不要)。
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { KIND_INFO, visibilityWindows, visibleSpots, trackHeading, announceText, mergePeaks, sunAltitude, DAYLIGHT_SUN_ALT, Announcer } from "../server/scenic.mjs";

const args = process.argv.slice(2);
const opt = { log: [], every: 15, mode: null, out: "scenic-out", cache: null, spots: null, writeJsonl: false };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--log") opt.log.push(args[++i]);
  else if (a === "--out") opt.out = args[++i];
  else if (a === "--mode") opt.mode = args[++i];
  else if (a === "--every") opt.every = Number(args[++i]);
  else if (a === "--cache") opt.cache = args[++i];
  else if (a === "--spots") opt.spots = args[++i];
  else if (a === "--write-jsonl") opt.writeJsonl = true;
  else throw new Error(`知らない引数: ${a}`);
}
if (!opt.log.length) {
  console.error("使い方: node scripts/scenic_check.mjs --log <走行フォルダ|location.csv|track.gpx> --out <出力フォルダ>");
  process.exit(1);
}
const here = path.dirname(fileURLToPath(import.meta.url));
opt.cache ??= path.join(here, "..", "data", "scenic-cache");
fs.mkdirSync(path.join(opt.cache, "dem"), { recursive: true });
fs.mkdirSync(opt.out, { recursive: true });
const UA = { "User-Agent": "scenic-check/0.1 (personal route log tool)" };

// ---------- ログの読み込み ----------
function readLog(p) {
  let file = p;
  let mode = null;
  if (fs.statSync(p).isDirectory()) {
    const meta = path.join(p, "meta.json");
    if (fs.existsSync(meta)) {
      try { mode = JSON.parse(fs.readFileSync(meta, "utf8")).mode ?? null; } catch { /* なくてもよい */ }
    }
    file = fs.existsSync(path.join(p, "location.csv")) ? path.join(p, "location.csv") : path.join(p, "track.gpx");
  }
  const text = fs.readFileSync(file, "utf8");
  const pts = [];
  if (file.endsWith(".gpx")) {
    const re = /<trkpt[^>]*lat="([-\d.]+)"[^>]*lon="([-\d.]+)"[^>]*>([\s\S]*?)<\/trkpt>/g;
    let m;
    while ((m = re.exec(text))) {
      const t = /<time>([^<]+)<\/time>/.exec(m[3]);
      pts.push({ t: t ? Date.parse(t[1]) / 1000 : pts.length, lat: +m[1], lon: +m[2], acc: 10 });
    }
  } else {
    const lines = text.split(/\r?\n/);
    const head = lines[0].split(",");
    const ix = (n) => head.indexOf(n);
    const [it, ila, ilo, iacc, isp, ico] = ["unix_s", "lat", "lon", "h_acc_m", "speed_ms", "course_deg"].map(ix);
    for (const l of lines.slice(1)) {
      if (!l) continue;
      const c = l.split(",");
      pts.push({ t: +c[it], lat: +c[ila], lon: +c[ilo], acc: iacc >= 0 ? +c[iacc] : 10, speed: isp >= 0 ? +c[isp] : -1, course: ico >= 0 ? +c[ico] : -1 });
    }
  }
  return { name: path.basename(p), dir: fs.statSync(p).isDirectory() ? p : null, mode, pts: pts.filter((q) => Number.isFinite(q.lat) && q.acc >= 0 && q.acc < 100) };
}

// 一定間隔(秒)に間引き、向きを付ける。止まっている間(時速5km未満)は向きなし
function sample(pts, every) {
  const out = [];
  let last = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.t - last < every) continue;
    last = p.t;
    let heading = null;
    // 遅いと向きがぶれるので、時速15km 以上のときだけ。向きは前後 300m の動きから(GPS の course は揺れる)
    if (p.speed == null || p.speed < 0 || p.speed > 4) heading = trackHeading(pts, i, 300);
    out.push({ t: p.t, lat: p.lat, lon: p.lon, heading });
  }
  return out;
}

// ---------- 標高タイル(国土地理院 dem_png) ----------
function decodePng(buf) {
  let pos = 8, w = 0, h = 0, ct = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); ct = data[9]; }
    else if (type === "IDAT") idat.push(data);
    pos += 12 + len;
  }
  const bpp = ct === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 255;
    }
  }
  const out = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const r = px[i * bpp], g = px[i * bpp + 1], bl = px[i * bpp + 2];
    const v = r * 65536 + g * 256 + bl;
    out[i] = v === 8388608 ? NaN : v < 8388608 ? v * 0.01 : (v - 16777216) * 0.01;
  }
  return out;
}
const tiles = new Map();
const tileKey = (z, x, y) => `${z}/${x}/${y}`;
function lonLatToTile(lat, lon, z) {
  const n = 2 ** z;
  const x = ((lon + 180) / 360) * n;
  const r = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  return [x, y];
}
async function loadTile(z, x, y) {
  const key = tileKey(z, x, y);
  if (tiles.has(key)) return;
  const file = path.join(opt.cache, "dem", `${z}-${x}-${y}.png`);
  let buf = null;
  if (fs.existsSync(file)) buf = fs.readFileSync(file);
  else if (fs.existsSync(file + ".none")) buf = null;
  else {
    for (let tries = 0; tries < 3; tries++) {
      try {
        const r = await fetch(`https://cyberjapandata.gsi.go.jp/xyz/dem_png/${z}/${x}/${y}.png`, { headers: UA });
        if (r.status === 404) { fs.writeFileSync(file + ".none", ""); break; }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        buf = Buffer.from(await r.arrayBuffer());
        fs.writeFileSync(file, buf);
        break;
      } catch (e) {
        if (tries === 2) console.warn(`標高タイル ${key} が取れません: ${e.message}`);
        await new Promise((res) => setTimeout(res, 1000 * (tries + 1)));
      }
    }
  }
  tiles.set(key, buf ? decodePng(buf) : null);
}
async function loadTiles(list) {
  let i = 0, done = 0;
  const work = async () => {
    while (i < list.length) {
      const [z, x, y] = list[i++];
      await loadTile(z, x, y);
      if (++done % 100 === 0) console.log(`  標高タイル ${done}/${list.length}`);
    }
  };
  await Promise.all([work(), work(), work(), work()]);
}
function sampleZoom(z, lat, lon) {
  const [fx, fy] = lonLatToTile(lat, lon, z);
  const tx = Math.floor(fx), ty = Math.floor(fy);
  const t = tiles.get(tileKey(z, tx, ty));
  if (t === undefined) return undefined; // 読んでいない
  if (t === null) return 0; // 海
  const px = Math.min(255, Math.floor((fx - tx) * 256)), py = Math.min(255, Math.floor((fy - ty) * 256));
  const v = t[py * 256 + px];
  return Number.isNaN(v) ? 0 : v;
}
const NEAR_Z = 13, FAR_Z = 11;
function sampler(lat, lon) {
  const v = sampleZoom(NEAR_Z, lat, lon);
  if (v !== undefined) return v;
  const f = sampleZoom(FAR_Z, lat, lon);
  return f === undefined ? null : f;
}

// ---------- スポット(Overpass) ----------
function kindOf(t) {
  if (t.natural === "volcano") return "volcano";
  if (t.natural === "peak") return "peak";
  if (t.historic === "castle") return "castle";
  if (t.building === "pagoda" || t["tower:type"] === "pagoda") return "pagoda";
  if (t.amenity === "place_of_worship") return t.religion === "shinto" ? "shrine" : t.religion === "buddhist" ? "temple" : null;
  if (t.man_made === "tower") return "tower";
  if (t.waterway === "dam") return "dam";
  if (t.waterway === "waterfall") return "waterfall";
  if (t.natural === "water") return "lake";
  if (t.tourism === "viewpoint") return "viewpoint";
  return null;
}
async function fetchSpots(bboxNear, bboxFar) {
  const key = [...bboxNear, ...bboxFar].map((v) => v.toFixed(2)).join("_");
  const file = path.join(opt.cache, `spots-${key}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  const bn = bboxNear.join(","), bf = bboxFar.join(",");
  const q = `[out:json][timeout:300];
(
  node["natural"~"^(peak|volcano)$"]["name"]["ele"](${bf});
  nwr["historic"="castle"]["name"](${bn});
  nwr["amenity"="place_of_worship"]["name"]["wikipedia"](${bn});
  nwr["building"="pagoda"](${bn});
  nwr["tower:type"="pagoda"](${bn});
  nwr["man_made"="tower"]["name"]["height"](${bf});
  nwr["waterway"="dam"]["name"]["wikipedia"](${bn});
  nwr["waterway"="waterfall"]["name"]["wikipedia"](${bn});
  nwr["natural"="water"]["name"]["wikipedia"](${bn});
  nwr["tourism"="viewpoint"]["name"]["wikipedia"](${bn});
);
out center tags;`;
  console.log("Overpass からスポットを取得中…");
  // overpass-api.de は混んでつながらないことがあるので、ほかのサーバーも順に試す(OVERPASS_URL で先頭を変えられる)
  const servers = [process.env.OVERPASS_URL, "https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass.kumi.systems/api/interpreter"].filter(Boolean);
  let js = null;
  for (let round = 0; round < 2 && !js; round++) {
    for (const url of servers) {
      try {
        const r = await fetch(url, { method: "POST", headers: { ...UA, "Content-Type": "application/x-www-form-urlencoded" },
          body: "data=" + encodeURIComponent(q), signal: AbortSignal.timeout(240000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        js = await r.json();
        console.log(`  ${new URL(url).host} から取得しました`);
        break;
      } catch (e) {
        console.log(`  ${new URL(url).host} は失敗(${e.cause?.code ?? e.message})。次を試します`);
      }
    }
  }
  if (!js) throw new Error("Overpass のどのサーバーからも取れませんでした。時間をおいて試してください");
  const spots = [];
  for (const e of js.elements) {
    const t = e.tags ?? {};
    const kind = kindOf(t);
    if (!kind) continue;
    const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
    if (lat == null) continue;
    const name = t["name:ja"] ?? t.name;
    if (!name) continue;
    const ele = parseFloat(t.ele);
    const height = parseFloat(t.height);
    const wiki = t.wikipedia ?? null;
    if (kind === "peak" || kind === "volcano") {
      if (!Number.isFinite(ele)) continue;
      // 有名な山に絞る: Wikipedia があるか、1500m 以上で Wikidata があるか、2500m 以上
      if (!(wiki || (ele >= 1500 && t.wikidata) || ele >= 2500)) continue;
    }
    if (kind === "castle" && (t.ruins === "yes" || t.castle_type === "fortress" || /跡$/.test(name)) && !t.building) continue;
    if (kind === "tower" && !(height >= 60)) continue;
    // 「砂防」のような名前だけのダムは除く(前に取ったキャッシュにもあるので、ここでも見る)
    if (kind === "dam" && !wiki) continue;
    spots.push({ id: `${e.type[0]}${e.id}`, name, kind, lat, lon, ele: Number.isFinite(ele) ? ele : undefined, height: Number.isFinite(height) ? height : undefined, wiki });
  }
  fs.writeFileSync(file, JSON.stringify(spots));
  return spots;
}

// ---------- 案内の流し方(アプリと同じ Announcer を、15秒ごとの地点で動かす) ----------
// records に、アプリの scenic.jsonl と同じ行(見えた上位 8 つ・案内したものに said)を入れる
function simulateAnnounce(samples, mode, wins, records = []) {
  const a = new Announcer();
  const out = [];
  let lastT = -Infinity;
  for (const p of samples) {
    if (p.heading == null) continue;
    if (sunAltitude(p.t, p.lat, p.lon) < DAYLIGHT_SUN_ALT) continue;
    if (p.t - lastT < 14) continue;
    lastT = p.t;
    const hits = visibleSpots(sampler, spots, { ...p, mode });
    const said = new Set();
    for (const h of a.update(p.t, hits)) {
      said.add(h.spot.id);
      const w = wins.find((x) => x.spot.id === h.spot.id && x.from <= p.t && p.t <= x.to) ?? { from: p.t, to: p.t, best: h };
      out.push({ t: p.t, text: announceText(h), h, at: [p.lat, p.lon], w });
    }
    for (const h of hits.slice(0, 8)) {
      const o = { t: Math.round(p.t * 10) / 10, lat: p.lat, lon: p.lon, id: h.spot.id, name: h.spot.name, kind: h.spot.kind,
        side: h.side, clock: h.clock, window: h.window, km: Math.round(h.d / 100) / 10, visible_m: Math.round(h.visibleM) };
      if (h.spot.ele != null) o.ele = h.spot.ele;
      if (h.spot.wiki) o.wiki = h.spot.wiki;
      if (said.has(h.spot.id)) o.said = true;
      o.slat = Math.round(h.spot.lat * 1e6) / 1e6;
      o.slon = Math.round(h.spot.lon * 1e6) / 1e6;
      records.push(JSON.stringify(o));
    }
  }
  return out;
}

// ---------- 本体 ----------
const jst = (t) => new Date((t + 9 * 3600) * 1000).toISOString().slice(11, 19);
const jstDate = (t) => new Date((t + 9 * 3600) * 1000).toISOString().slice(0, 10);
const logs = opt.log.map(readLog);
const all = logs.flatMap((l) => l.pts);
if (!all.length) throw new Error("ログに位置がありません");
let [minLa, maxLa, minLo, maxLo] = [90, -90, 180, -180];
for (const p of all) { minLa = Math.min(minLa, p.lat); maxLa = Math.max(maxLa, p.lat); minLo = Math.min(minLo, p.lon); maxLo = Math.max(maxLo, p.lon); }
const near = [minLa - 0.15, minLo - 0.18, maxLa + 0.15, maxLo + 0.18];
const far = [minLa - 1.2, minLo - 1.5, maxLa + 1.2, maxLo + 1.5];
// 前に取ったキャッシュに今は扱わない種類(橋など)があれば除く
let spots = mergePeaks((opt.spots ? JSON.parse(fs.readFileSync(opt.spots, "utf8")) : await fetchSpots(near, far)).filter((s) => KIND_INFO[s.kind] && !(s.kind === "dam" && !s.wiki)));
console.log(`スポット ${spots.length} 件(${Object.entries(spots.reduce((m, s) => ((m[s.kind] = (m[s.kind] ?? 0) + 1), m), {})).map(([k, n]) => `${k} ${n}`).join("・")})`);

// 標高タイル: 遠く用 z11 は、ログの各点から 150km の範囲(スポットのある所までで足りる)
const need = new Map();
const addTile = (z, x, y) => need.set(tileKey(z, x, y), [z, x, y]);
{
  const [x0, y0] = lonLatToTile(far[2], far[1], FAR_Z).map(Math.floor);
  const [x1, y1] = lonLatToTile(far[0], far[3], FAR_Z).map(Math.floor);
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) addTile(FAR_Z, x, y);
  // 近く用 z13 は、ログの点から 5km 以内
  for (let i = 0; i < all.length; i += 20) {
    const p = all[i];
    const d = 5 / 111;
    const [a0, b0] = lonLatToTile(p.lat + d, p.lon - d * 1.25, NEAR_Z).map(Math.floor);
    const [a1, b1] = lonLatToTile(p.lat - d, p.lon + d * 1.25, NEAR_Z).map(Math.floor);
    for (let x = a0; x <= a1; x++) for (let y = b0; y <= b1; y++) addTile(NEAR_Z, x, y);
  }
}
console.log(`標高タイル ${need.size} 枚を読み込み中(初回は取得するので時間がかかります)`);
await loadTiles([...need.values()]);

const md = [];
const csvW = ["log,spot,kind,from_jst,to_jst,sec,first_side,first_clock,first_km,best_km,best_visible_m,lat,lon,wiki"];
const csvA = ["log,t_jst,text,lat,lon"];
const mapData = [];
for (const log of logs) {
  const mode = opt.mode ?? log.mode ?? "car";
  const samples = sample(log.pts, opt.every);
  console.log(`${log.name}: 点 ${log.pts.length}・調べる地点 ${samples.length}・手段 ${mode}`);
  const t0 = Date.now();
  const wins = visibilityWindows(sampler, spots, samples, mode);
  console.log(`  見えた区間 ${wins.length} 件(${((Date.now() - t0) / 1000).toFixed(1)} 秒)`);
  const records = [];
  const ann = simulateAnnounce(samples, mode, wins, records);
  if (opt.writeJsonl) {
    const dst = log.dir && path.join(log.dir, "scenic.jsonl");
    if (!dst) console.log("  --write-jsonl は走行フォルダを --log に渡したときだけ書きます");
    else if (fs.existsSync(dst)) console.log(`  ${dst} はもうあるので書きません(アプリの記録を残すため)`);
    else {
      fs.writeFileSync(dst, records.map((r) => r + "\n").join(""));
      console.log(`  ${dst} に ${records.length} 行を書きました(DriveLog に通すと動画に出ます)`);
    }
  }
  const first = log.pts[0], lastP = log.pts[log.pts.length - 1];
  md.push(`## ${log.name}(${mode}・${jstDate(first.t)} ${jst(first.t)}〜${jst(lastP.t)})`, "");
  const dark = samples.filter((p) => sunAltitude(p.t, p.lat, p.lon) < DAYLIGHT_SUN_ALT).length;
  md.push(`見えたはずのスポット ${new Set(wins.map((w) => w.spot.id)).size} 件・案内 ${ann.length} 回${dark ? `(暗い間 ${Math.round((dark * opt.every) / 60)}分ほどは案内なし)` : ""}`, "");
  md.push("| 時刻 | 案内の文 | 見えていた時間 | 一番よく見えた所 |", "|---|---|---|---|");
  for (const a of ann) {
    const w = a.w;
    md.push(`| ${jst(a.t)} | ${a.text} | ${Math.round((w.to - w.from) / 60)}分 | ${w.best.side}・${(w.best.d / 1000).toFixed(1)}km・頂から${Math.round(w.best.visibleM)}m |`);
  }
  md.push("");
  for (const w of wins) {
    csvW.push([log.name, w.spot.name, w.spot.kind, jst(w.from), jst(w.to), Math.round(w.to - w.from), w.first.side, w.first.clock, (w.first.d / 1000).toFixed(1), (w.best.d / 1000).toFixed(1), Math.round(w.best.visibleM), w.first.lat.toFixed(5), w.first.lon.toFixed(5), w.spot.wiki ?? ""].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","));
  }
  for (const a of ann) csvA.push([log.name, jst(a.t), a.text, a.at[0].toFixed(5), a.at[1].toFixed(5)].map((v) => `"${v}"`).join(","));
  mapData.push({
    name: log.name,
    track: samples.map((s) => [+s.lat.toFixed(5), +s.lon.toFixed(5)]),
    ann: ann.map((a) => ({ t: jst(a.t), text: a.text, at: a.at, spot: [a.h.spot.lat, a.h.spot.lon], name: a.h.spot.name, kind: a.h.spot.kind, side: a.h.window })),
  });
}
const head = [
  "# 車窓スポット案内の確認",
  "",
  "- 標高: 国土地理院 標高タイル(遠く z11 約60m・ログの近く z13 約15m)、地球の丸みと屈折(0.13)込み",
  "- スポット: OpenStreetMap(山は Wikipedia/Wikidata のあるもの・1500m 以上、建物は Wikipedia のあるもの中心)",
  "- 木・建物・防音壁・トンネルは標高データにないので、実際には見えないことがあります(ログから150m 以内の地形は見ていません)",
  "- 左右は進行方向に対して。時計は正面=12時・右=3時・左=9時",
  "",
];
fs.writeFileSync(path.join(opt.out, "report.md"), [...head, ...md].join("\n"));
fs.writeFileSync(path.join(opt.out, "windows.csv"), "﻿" + csvW.join("\n"));
fs.writeFileSync(path.join(opt.out, "announce.csv"), "﻿" + csvA.join("\n"));
const color = { left: "#e5484d", right: "#3e63dd", front: "#30a46c", back: "#888" };
fs.writeFileSync(path.join(opt.out, "map.html"), `<!doctype html><meta charset="utf-8"><title>車窓スポット案内の確認</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>html,body,#m{height:100%;margin:0}.lg{background:#fff;padding:6px 8px;font:13px sans-serif;border-radius:6px}</style><div id="m"></div><script>
const D=${JSON.stringify(mapData)};const C=${JSON.stringify(color)};
const m=L.map('m');L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png',{attribution:'国土地理院',maxZoom:18}).addTo(m);
let b=[];for(const l of D){const pl=L.polyline(l.track,{color:'#222',weight:3}).addTo(m);b.push(...l.track);
for(const a of l.ann){L.polyline([a.at,a.spot],{color:C[a.side],weight:1.5,dashArray:'4 4'}).addTo(m);
L.circleMarker(a.at,{radius:4,color:C[a.side]}).bindPopup(a.t+' '+a.text).addTo(m);
L.circleMarker(a.spot,{radius:5,color:'#000',fillColor:C[a.side],fillOpacity:.9}).bindTooltip(a.name).addTo(m);}}
m.fitBounds(b);const lg=L.control({position:'topright'});lg.onAdd=()=>{const d=L.DomUtil.create('div','lg');d.innerHTML='<b style=color:#e5484d>左の窓</b> / <b style=color:#3e63dd>右の窓</b> / <b style=color:#30a46c>正面</b><br>点線=案内した所→スポット';return d};lg.addTo(m);
</script>`);
console.log(`出力: ${path.resolve(opt.out)}`);
