// 場所ごとの道の酔いやすさ(評価の版 5 から)。gbowl-log-formatter の drive_eval.road_sections が
// 約 1 km ごとに出す区間を、ログ詳細の一覧と地図の色分けにする
import type { DriveRoadSection } from "./store";

/** 地図の色分けの種類。stars = 道の酔いやすさ(★)、score = 道の分を差し引いた酔いやすさの点 */
export type RoadColorMode = "stars" | "score";

/** 今の色分け(ログを切り替えても同じ種類のまま) */
export const roadColor: { mode: RoadColorMode } = { mode: "stars" };

/** ★1〜5 の色(緑 → 赤) */
export const ROAD_STAR_COLORS = ["#2e7d32", "#9ccc65", "#fbc02d", "#fb8c00", "#d32f2f"];
/** 点数の色(80点以上・50点以上・それ未満。運転評価の棒と同じ区切り) */
export const ROAD_SCORE_COLORS = { good: "#2e7d32", fair: "#fbc02d", poor: "#d32f2f" };

export function roadSectionColor(s: Pick<DriveRoadSection, "stars" | "score">, mode: RoadColorMode): string {
  if (mode === "stars") return ROAD_STAR_COLORS[Math.max(1, Math.min(5, Math.round(s.stars))) - 1];
  return s.score >= 80 ? ROAD_SCORE_COLORS.good : s.score >= 50 ? ROAD_SCORE_COLORS.fair : ROAD_SCORE_COLORS.poor;
}

const fmt = (v: number, d: number) => v.toFixed(d);
const stars = (n: number) => {
  const k = Math.max(0, Math.min(5, Math.round(n)));
  return "★".repeat(k) + "☆".repeat(5 - k);
};

/** 区間の説明(地図のポップアップと一覧の title に使う) */
export function roadSectionLabel(s: DriveRoadSection): string {
  return (
    `${fmt(s.from_km, 1)}〜${fmt(s.from_km + s.dist_m / 1000, 1)} km 道 ${stars(s.stars)}\n` +
    `酔いやすさ ${Math.round(s.score)} 点(実測 ${fmt(s.sick_raw, 2)} − 道の分 ${fmt(s.road, 2)} → ${fmt(s.sick, 2)} m/s²)\n` +
    `曲がり ${Math.round(s.curv_deg_km)} 度/km`
  );
}

/** 地図に出す線(区間ごとに1本。色はプロパティに入れる) */
export function roadSectionFeatures(sections: DriveRoadSection[], mode: RoadColorMode) {
  return sections
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.coords.length > 1)
    .map(({ s, i }) => ({
      type: "Feature" as const,
      properties: { i, color: roadSectionColor(s, mode), label: roadSectionLabel(s) },
      geometry: { type: "LineString" as const, coordinates: s.coords },
    }));
}

/** 区間の範囲 [[西, 南], [東, 北]]。形が無ければ null */
export function roadSectionBox(s: DriveRoadSection): [[number, number], [number, number]] | null {
  if (s.coords.length === 0) return null;
  let w = Infinity, so = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of s.coords) {
    w = Math.min(w, x);
    e = Math.max(e, x);
    so = Math.min(so, y);
    n = Math.max(n, y);
  }
  return [[w, so], [e, n]];
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** ログ詳細の運転評価に入れる「場所ごとの道の酔いやすさ」。区間が無ければ空 */
export function roadSectionsView(sections: DriveRoadSection[] | undefined, logId: string, mode: RoadColorMode): string {
  if (!sections || sections.length === 0) return "";
  const legend =
    mode === "stars"
      ? ROAD_STAR_COLORS.map((c, i) => `<span><i style="background:${c}"></i>★${i + 1}</span>`).join("")
      : `<span><i style="background:${ROAD_SCORE_COLORS.good}"></i>80点以上</span><span><i style="background:${ROAD_SCORE_COLORS.fair}"></i>50点以上</span><span><i style="background:${ROAD_SCORE_COLORS.poor}"></i>50点未満</span>`;
  const rows = sections
    .map(
      (s, i) => `<tr data-road-sec="${i}" data-log-id="${esc(logId)}" title="${esc(roadSectionLabel(s))}">
        <td><i class="road-swatch" style="background:${roadSectionColor(s, mode)}"></i>${fmt(s.from_km, 1)}</td>
        <td class="road-stars">${stars(s.stars)}</td>
        <td>${fmt(s.sick_raw, 2)} → ${fmt(s.sick, 2)}</td>
        <td>${Math.round(s.score)}</td></tr>`,
    )
    .join("");
  // 地図で目立つ所(★の高い区間・点の低い区間)を先に知らせる
  const hard = sections.filter((s) => s.stars >= 4).length;
  const low = sections.filter((s) => s.score < 50).length;
  return `<div class="road-sections">
    <h4>場所ごとの道の酔いやすさ <span class="muted">約 1 km ごと・${sections.length} 区間${hard ? `・★4以上 ${hard}` : ""}${low ? `・50点未満 ${low}` : ""}</span></h4>
    <div class="road-color-toggle" role="group" aria-label="地図の色分け">
      <button type="button" data-road-color="stars" class="${mode === "stars" ? "on" : ""}">道の★で色分け</button>
      <button type="button" data-road-color="score" class="${mode === "score" ? "on" : ""}">差し引いた点で色分け</button>
    </div>
    <div class="road-legend">${legend}</div>
    <div class="road-table-wrap"><table class="table road-table"><thead><tr><th>km</th><th>道</th><th>実測 → 差し引き(m/s²)</th><th>点</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <p class="muted">道の曲がりによる揺れ(道の分)は場所ごとに違うので、区間ごとに差し引いてから合わせて採点しています。行を押すとその区間を地図に出します。</p>
  </div>`;
}
