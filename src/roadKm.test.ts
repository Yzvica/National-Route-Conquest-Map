import { describe, expect, it } from "vitest";
import { newRoadLines, roadKm, roadKmBase, sumRoadKm } from "./roadKm";
import type { PassDates } from "./store";
import type { DatasetKind, RouteData, Segment } from "./types";

const seg = (id: string, len: number, extra: Partial<Segment> = {}): Segment => ({ id, routes: ["1"], cats: ["main"], len, coords: [[0, 0], [0, 0]], ...extra });
const data = (kind: DatasetKind, segments: Segment[]): RouteData => ({ version: 1, kind, generatedAt: "", routes: { "1": { name: "1" } }, tunnels: [], segments });

const kokudo = data("kokudo", [seg("k1", 1000), seg("k2", 2000), seg("k3", 500), seg("old", 800, { cats: ["old"] })]);
// 高速道路の上下線(各 3km)
const exp = data("expressway", [seg("up", 3000, { pair: "down" }), seg("down", 3000, { pair: "up" })]);
const pref13 = data("prefroad", [seg("p1", 1000), seg("p2", 400)]);
const pref14 = data("prefroad", [seg("p2", 400), seg("p3", 600)]);

const dates = new Map<string, PassDates>([
  ["k1", ["2026-12-01", "2026-12-13"]],
  ["k2", ["2026-12-13", "2026-12-13"]],
  ["k3", ["2026-12-13", "2026-12-13"]],
  ["old", ["2026-12-13", "2026-12-13"]],
  ["up", ["2026-12-13", "2026-12-13"]],
  ["p1", ["2026-12-13", "2026-12-13"]],
  ["p2", ["2026-12-13", "2026-12-13"]],
]);

describe("道路の種類ごとの距離", () => {
  const cov = new Map([
    ["k1", 1],
    ["k2", 0.5],
    ["k3", 1],
    ["old", 1],
    ["up", 1],
    ["p1", 1],
    ["p2", 1],
  ]);
  const base = roadKmBase(cov, [["kokudo", kokudo], ["expressway", exp], ["prefroad", pref13], ["prefroad", pref14]], dates, "2026-12-13");

  it("走った距離は種類ごと。旧道は数えず、県境の区間は1回だけ、上下線は走った側だけ", () => {
    const list = roadKm(base, null);
    expect(list.map((k) => [k.kind, k.m])).toEqual([
      ["expressway", 3000],
      ["kokudo", 1000 + 1000 + 500],
      ["prefroad", 1400],
    ]);
    expect(list.every((k) => k.newM === undefined)).toBe(true);
  });

  it("新規開拓は初めて通った日がこのログの日の区間だけ。上下線は片方で両方ぶん(振り返りの開拓距離と同じ)", () => {
    const list = roadKm(base, []);
    expect(list.map((k) => [k.kind, k.newM])).toEqual([
      ["expressway", 3000],
      ["kokudo", 1000 + 500],
      ["prefroad", 1400],
    ]);
  });

  it("同じ日の前のログで通った区間(上下線の反対側も)は新規開拓に数えない", () => {
    const list = roadKm(base, [new Set(["k3", "down"])]);
    expect(list.map((k) => [k.kind, k.newM])).toEqual([
      ["expressway", 0],
      ["kokudo", 1000],
      ["prefroad", 1400],
    ]);
  });

  it("新規開拓の区間の形は、実際に通った側だけ。同じ日の前のログで通った所は除く", () => {
    const ids = (lines: [number, number][][]) => lines.length;
    // k2・k3・up・p1・p2(県境で1回) = 5本。下り(down)は通っていないので描かない
    expect(ids(newRoadLines(base, []))).toBe(5);
    expect(ids(newRoadLines(base, [new Set(["k3", "down"])]))).toBe(3);
  });

  it("何本ものログを足す。1本でも新規開拓が分からなければ出さない", () => {
    const a = roadKm(base, []);
    expect(sumRoadKm([a, a]).find((k) => k.kind === "kokudo")).toEqual({ kind: "kokudo", m: 5000, newM: 3000 });
    expect(sumRoadKm([a, roadKm(base, null)])[0].newM).toBeUndefined();
  });

  it("高速と国道・県道の両方のデータにある道は、緑の標識の道なら高速、ほかの有料道路なら国道・県道にだけ数える", () => {
    const k = data("kokudo", [seg("w1-0", 1000, { cats: ["bypass"] }), seg("w2-0", 500, { cats: ["bypass"] }), seg("w3-0", 200)]);
    const e = data("expressway", [seg("w1-0", 1000, { cats: ["motorroad"] }), seg("w2-0", 500, { cats: ["toll"] }), seg("w4-0", 300, { cats: ["motorroad"] }), seg("w5-0", 70, { cats: ["toll"] })]);
    const p = data("prefroad", [seg("p4-0", 300)]);
    const all = new Map(["w1-0", "w2-0", "w3-0", "w4-0", "w5-0", "p4-0"].map((id) => [id, 1]));
    const day = new Map<string, PassDates>([...all.keys()].map((id) => [id, ["2026-12-13", "2026-12-13"]]));
    const list = roadKm(roadKmBase(all, [["kokudo", k], ["expressway", e], ["prefroad", p]], day, "2026-12-13"), []);
    expect(list).toEqual([
      { kind: "expressway", m: 1370, newM: 1370 },
      { kind: "kokudo", m: 700, newM: 700 },
    ]);
  });
});
