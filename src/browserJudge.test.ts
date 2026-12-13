import { describe, expect, it } from "vitest";
import { browserJudgeRecommended, browserJudgeThreads } from "./browserJudge";

describe("この端末で判定し直すときの並べる数", () => {
  it("論理 CPU の半分(最大 6)、メモリの少ない端末は 2 まで", () => {
    expect(browserJudgeThreads(24, 8)).toBe(6);
    expect(browserJudgeThreads(8, undefined)).toBe(4);
    expect(browserJudgeThreads(4, 8)).toBe(2); // MiniPC(N95)
    expect(browserJudgeThreads(16, 4)).toBe(2);
    expect(browserJudgeThreads(1, undefined)).toBe(1);
  });

  it("3 本以上並べられる PC なら、この端末での判定を勧める(スマホと MiniPC は MiniPC)", () => {
    expect(browserJudgeRecommended(6, false)).toBe(true);
    expect(browserJudgeRecommended(2, false)).toBe(false);
    expect(browserJudgeRecommended(3, true)).toBe(false);
  });
});
