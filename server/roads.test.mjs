import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoads, pairKey } from "./roads.mjs";

const osrm = (coords, distance = 1234) => new Response(JSON.stringify({ code: "Ok", routes: [{ distance, duration: 100, geometry: { coordinates: coords } }] }), { status: 200 });

describe("一般道の経路(OSRM)の中継", () => {
  afterEach(() => vi.unstubAllGlobals());
  const a = [140.87, 38.26];
  const b = [140.88, 38.27];

  it("1本ずつ間をあけて問い合わせ、結果を覚えて同じ区間は聞き直さない", async () => {
    const dir = mkdtempSync(join(tmpdir(), "roads-"));
    const calls = [];
    vi.stubGlobal("fetch", async (url, init) => {
      calls.push({ url, init });
      return osrm([[140.870001, 38.260001], [140.875, 38.265], [140.875, 38.265], [140.88, 38.27]]);
    });
    const waits = [];
    const r = createRoads(dir, { wait: async (ms) => waits.push(ms), interval: 1000 });
    const [code, out] = await r.route({ pairs: [[a, b], [b, a]] });
    expect(code).toBe(200);
    expect(calls.length).toBe(2);
    expect(calls[0].url).toBe(`https://routing.openstreetmap.de/routed-car/route/v1/driving/${a[0]},${a[1]};${b[0]},${b[1]}?overview=full&geometries=geojson&steps=false`);
    expect(calls[0].init.headers["User-Agent"]).toMatch(/national-route-conquest-map/);
    // 2本目は前の問い合わせから間をあける
    expect(waits.length).toBe(1);
    expect(waits[0]).toBeGreaterThan(900);
    // 点は5桁に丸めて、同じ点の続きは除く
    expect(out.routes[0]).toEqual({ dist: 1234, duration: 100, coords: [[140.87, 38.26], [140.875, 38.265], [140.88, 38.27]] });
    expect(out.source).toMatch(/OpenStreetMap/);
    // 覚えたものはファイルにも残り、作り直しても聞き直さない
    expect(JSON.parse(readFileSync(join(dir, "road-routes.json"), "utf8"))[pairKey(a, b)].d).toBe(1234);
    const again = await createRoads(dir, { wait: async () => {} }).route({ pairs: [[a, b]] });
    expect(again[1].routes[0].dist).toBe(1234);
    expect(calls.length).toBe(2);
    expect(r.status()).toMatchObject({ today: 2, cached: 2 });
  });

  it("道がなければ null を返し(しばらく聞き直さない)、サーバーの不調は覚えずに知らせる", async () => {
    const dir = mkdtempSync(join(tmpdir(), "roads-"));
    let mode = "noroute";
    let n = 0;
    vi.stubGlobal("fetch", async () => {
      n++;
      if (mode === "noroute") return new Response(JSON.stringify({ code: "NoRoute" }), { status: 200 });
      return new Response("busy", { status: 503 });
    });
    const r = createRoads(dir, { wait: async () => {} });
    expect((await r.route({ pairs: [[a, b]] }))[1].routes).toEqual([null]);
    expect((await r.route({ pairs: [[a, b]] }))[1].routes).toEqual([null]);
    expect(n).toBe(1);
    mode = "busy";
    const [, out] = await r.route({ pairs: [[b, a]] });
    expect(out.routes).toEqual([null]);
    expect(out.error).toMatch(/混んで/);
    expect(JSON.parse(readFileSync(join(dir, "road-routes.json"), "utf8"))[pairKey(b, a)]).toBeUndefined();
  });

  it("頼み方の誤り・止めてあるとき・1日の上限", async () => {
    const dir = mkdtempSync(join(tmpdir(), "roads-"));
    let n = 0;
    vi.stubGlobal("fetch", async () => {
      n++;
      return osrm([a, b]);
    });
    const r = createRoads(dir, { wait: async () => {} });
    expect((await r.route({}))[0]).toBe(400);
    expect((await r.route({ pairs: [[a, [200, 0]]] }))[0]).toBe(400);
    expect((await r.route({ pairs: [[a, [a[0] + 1, a[1]]]] }))[0]).toBe(400); // 90km 先
    writeFileSync(join(dir, "road-routing.json"), JSON.stringify({ disabled: true }));
    expect((await r.route({ pairs: [[a, b]] }))[1].error).toMatch(/止めて/);
    writeFileSync(join(dir, "road-routing.json"), JSON.stringify({ dailyLimit: 1, url: "http://localhost:5000/" }));
    const [, out] = await r.route({ pairs: [[a, b], [b, a]] });
    expect(out.routes[0]).not.toBeNull();
    expect(out.routes[1]).toBeNull();
    expect(out.error).toMatch(/上限/);
    expect(n).toBe(1);
    expect(r.status().url).toBe("http://localhost:5000");
    expect(existsSync(join(dir, "road-routes.json"))).toBe(true);
  });
});
