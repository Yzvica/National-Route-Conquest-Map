// ナビ・コースの「一般道」(手持ちの道路データにない道)の区間を、実際の道でつなぐための経路の問い合わせ。
// OSRM の経路(OpenStreetMap の道。既定は FOSSGIS の公開サーバー routing.openstreetmap.de の車)を、このサーバーが中継する。
// 公開サーバーの決まり(1秒に1回まで・アプリがわかる User-Agent・大量に使わない・OpenStreetMap と OSRM の表示)を守るため、
//   - 問い合わせは1本ずつ、前の問い合わせから INTERVAL ミリ秒あける
//   - 結果は data/road-routes.json に覚えて、同じ区間は二度と問い合わせない(OpenStreetMap のデータは ODbL で保存してよい)
//   - 1回に頼める区間の数と、1日の回数に上限を設ける
// Google の Routes API は、Google の地図以外の上に経路を描くこと・経路を保存することが規約で禁止なので、ここでは使わない。
//
// data/road-routing.json で変えられる(なくてもよい):
//   { "url": "https://routing.openstreetmap.de/routed-car", "dailyLimit": 300, "disabled": false }
// 自分で OSRM を立てたときは url をそこにする(例 "http://localhost:5000")。
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_URL = "https://routing.openstreetmap.de/routed-car";
const DEFAULT_DAILY = 300;
/** 問い合わせの間隔(ミリ秒)。公開サーバーは1秒に1回まで */
const INTERVAL = 1100;
const TIMEOUT = 15_000;
/** 1回に頼める区間の数 */
export const MAX_PAIRS = 30;
/** 覚えておく区間の数の上限(古いものから消す) */
const MAX_CACHE = 20_000;
/** 区間の長さの上限(直線 m)。一般道でつなぐのは 2.5km までなので、長すぎるものは頼みとして変 */
const MAX_PAIR_DIST = 30_000;
const USER_AGENT = "national-route-conquest-map (personal route planner; https://github.com/Yzvica/National-Route-Conquest-Map)";

const RAD = Math.PI / 180;
const distM = (a, b) => {
  const x = (b[0] - a[0]) * RAD * Math.cos(((a[1] + b[1]) / 2) * RAD);
  const y = (b[1] - a[1]) * RAD;
  return Math.hypot(x, y) * 6371008.8;
};
const isLonLat = (p) => Array.isArray(p) && p.length === 2 && p.every((v) => Number.isFinite(v)) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
const r5 = (v) => Math.round(v * 1e5) / 1e5;
/** 区間の印(src/navi.ts の roadKey と同じ形) */
export const pairKey = (a, b) => `${a[0].toFixed(5)},${a[1].toFixed(5)}>${b[0].toFixed(5)},${b[1].toFixed(5)}`;

export function createRoads(dataDir, opts = {}) {
  const configPath = join(dataDir, "road-routing.json");
  const cachePath = join(dataDir, "road-routes.json");
  const wait = opts.wait ?? ((ms) => new Promise((ok) => setTimeout(ok, ms)));
  const interval = opts.interval ?? INTERVAL;
  /** 区間の印 → { d: 道のり m, t: 秒, c: 点の列 } または { fail: 時刻 } */
  let cache = null;
  let dirty = false;
  let lastAt = 0;
  let queue = Promise.resolve();
  const usage = { day: "", count: 0 };

  function config() {
    let file = {};
    try {
      if (existsSync(configPath)) file = JSON.parse(readFileSync(configPath, "utf8").replace(/^﻿/, ""));
    } catch (e) {
      console.error(`data/road-routing.json を読めません: ${e.message}`);
    }
    const daily = Number(file.dailyLimit);
    return {
      url: String(file.url ?? DEFAULT_URL).replace(/\/+$/, ""),
      dailyLimit: Number.isFinite(daily) && daily >= 0 ? daily : DEFAULT_DAILY,
      disabled: !!file.disabled,
    };
  }

  function loadCache() {
    if (cache) return cache;
    cache = new Map();
    try {
      if (existsSync(cachePath)) for (const [k, v] of Object.entries(JSON.parse(readFileSync(cachePath, "utf8")))) cache.set(k, v);
    } catch (e) {
      console.error(`data/road-routes.json を読めません: ${e.message}`);
    }
    return cache;
  }

  function saveCache() {
    if (!dirty) return;
    dirty = false;
    const c = loadCache();
    while (c.size > MAX_CACHE) c.delete(c.keys().next().value);
    const tmp = `${cachePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(c)));
    renameSync(tmp, cachePath);
  }

  function countToday() {
    const day = new Date().toISOString().slice(0, 10);
    if (usage.day !== day) {
      usage.day = day;
      usage.count = 0;
    }
    return usage;
  }

  /** 1区間を OSRM に問い合わせる。道がなければ null */
  async function ask(url, a, b) {
    const gap = lastAt + interval - Date.now();
    if (gap > 0) await wait(gap);
    lastAt = Date.now();
    countToday().count++;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT);
    try {
      const q = `${url}/route/v1/driving/${a[0]},${a[1]};${b[0]},${b[1]}?overview=full&geometries=geojson&steps=false`;
      const res = await fetch(q, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: ctl.signal });
      if (res.status === 429 || res.status >= 500) throw new Error(`経路サーバーが混んでいます(${res.status})`);
      const j = await res.json().catch(() => null);
      const r = j?.code === "Ok" ? j.routes?.[0] : null;
      if (!r || !Array.isArray(r.geometry?.coordinates)) return null;
      // 点を間引く(5桁に丸めて、同じ点が続くものを除く)
      const c = [];
      for (const p of r.geometry.coordinates) {
        const q5 = [r5(p[0]), r5(p[1])];
        const last = c[c.length - 1];
        if (!last || last[0] !== q5[0] || last[1] !== q5[1]) c.push(q5);
      }
      return { d: Math.round(r.distance), t: Math.round(r.duration), c };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 区間 [[出る点, 入る点], …] の道のりと道の形。返り値は [ステータス, 本文]。
   * 本文の routes は区間ごとに { dist, duration, coords } か null(道がない・調べられなかった)
   */
  async function route(body) {
    const pairs = body?.pairs;
    if (!Array.isArray(pairs) || !pairs.length || pairs.length > MAX_PAIRS) return [400, { error: `pairs は1〜${MAX_PAIRS}個の [[経度,緯度],[経度,緯度]] にしてください` }];
    if (!pairs.every((p) => Array.isArray(p) && p.length === 2 && isLonLat(p[0]) && isLonLat(p[1]) && distM(p[0], p[1]) <= MAX_PAIR_DIST))
      return [400, { error: "pairs の点が正しくありません" }];
    const cfg = config();
    const c = loadCache();
    const out = new Array(pairs.length).fill(null);
    const todo = [];
    pairs.forEach(([a, b], i) => {
      const hit = c.get(pairKey(a, b));
      if (hit && !hit.fail) out[i] = { dist: hit.d, duration: hit.t, coords: hit.c };
      // 道がなかった区間は1日たつまで聞き直さない
      else if (!hit || Date.now() - hit.fail > 86_400_000) todo.push(i);
    });
    let error = "";
    if (todo.length && cfg.disabled) error = "一般道の経路の問い合わせは止めてあります(data/road-routing.json の disabled)";
    else if (todo.length) {
      // 問い合わせは1本ずつ(画面を2つ開いていても同時に投げない)
      const job = queue.then(async () => {
        for (const i of todo) {
          if (countToday().count >= cfg.dailyLimit) {
            error = `一般道の経路の問い合わせが今日の上限(${cfg.dailyLimit}回)に達しました`;
            break;
          }
          const [a, b] = pairs[i];
          try {
            const r = await ask(cfg.url, a, b);
            c.set(pairKey(a, b), r ?? { fail: Date.now() });
            dirty = true;
            if (r) out[i] = { dist: r.d, duration: r.t, coords: r.c };
          } catch (e) {
            error = `一般道の経路を調べられませんでした: ${e.name === "AbortError" ? "時間切れ" : e.message}`;
            break;
          }
        }
        saveCache();
      });
      queue = job.catch(() => {});
      await job;
    }
    return [200, { routes: out, source: "OSRM / © OpenStreetMap contributors", ...(error ? { error } : {}) }];
  }

  function status() {
    const cfg = config();
    return { url: cfg.url, disabled: cfg.disabled, dailyLimit: cfg.dailyLimit, today: countToday().count, cached: loadCache().size };
  }

  return { route, status };
}
