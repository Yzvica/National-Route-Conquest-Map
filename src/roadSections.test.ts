import { describe, expect, it } from "vitest";
import { roadSectionBox, roadSectionColor, roadSectionFeatures, roadSectionsView, ROAD_STAR_COLORS } from "./roadSections";
import { driveEvalView } from "./gameView";
import type { DriveEval, DriveRoadSection } from "./store";

const sec = (o: Partial<DriveRoadSection>): DriveRoadSection => ({
  start_unix: 0, end_unix: 90, from_km: 0, dist_m: 1000, moving_s: 80, sick_raw: 0.5, road: 0.3, sick: 0.4,
  score: 61.5, stars: 3, curv_deg_km: 300, coords: [[139, 35], [139.01, 35.005]], ...o,
});

describe("roadSections", () => {
  it("★と点で色を分ける", () => {
    expect(roadSectionColor(sec({ stars: 1 }), "stars")).toBe(ROAD_STAR_COLORS[0]);
    expect(roadSectionColor(sec({ stars: 5 }), "stars")).toBe(ROAD_STAR_COLORS[4]);
    expect(roadSectionColor(sec({ score: 85 }), "score")).not.toBe(roadSectionColor(sec({ score: 40 }), "score"));
  });

  it("形のない区間は線にしない", () => {
    const f = roadSectionFeatures([sec({}), sec({ coords: [[139, 35]] })], "stars");
    expect(f).toHaveLength(1);
    expect(f[0].properties.i).toBe(0);
    expect(f[0].properties.label).toContain("62 点");
  });

  it("区間の範囲を出す", () => {
    expect(roadSectionBox(sec({}))).toEqual([[139, 35], [139.01, 35.005]]);
    expect(roadSectionBox(sec({ coords: [] }))).toBeNull();
  });

  it("一覧は区間ごとの行と色分けの切り替えを出す。区間がなければ空", () => {
    const html = roadSectionsView([sec({}), sec({ from_km: 1, stars: 5, score: 20 })], "log1", "score");
    expect(html).toContain('data-road-sec="1"');
    expect(html).toContain('data-road-color="score" class="on"');
    expect(html).toContain("★4以上 1");
    expect(html).toContain("50点未満 1");
    expect(roadSectionsView(undefined, "log1", "stars")).toBe("");
  });

  it("運転評価の欄に、区間があるときだけ出す", () => {
    const ev: DriveEval = {
      score: 70, items: [], moving_s: 600, stops: 1, events: [],
      road: { sick: 0.3, sick_raw: 0.5, stars: 3, curv_deg_km: 300 },
    };
    expect(driveEvalView({ id: "a", ev })).not.toContain("場所ごとの道の酔いやすさ");
    ev.road!.sections = [sec({})];
    expect(driveEvalView({ id: "a", ev })).toContain("場所ごとの道の酔いやすさ");
  });
});
