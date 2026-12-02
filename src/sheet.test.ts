import { describe, expect, it } from "vitest";
import { nextOnTap, sheetHeights, snapState } from "./sheet";

describe("sheetHeights", () => {
  it("iPhone の高さで 低い < 半分 < 高い になる", () => {
    const h = sheetHeights(844, 47);
    expect(h.peek).toBe(132);
    expect(h.half).toBe(422);
    expect(h.full).toBe(844 - 47 - 56);
  });
  it("横向きなど低い画面でも段が逆転しない", () => {
    const h = sheetHeights(300);
    expect(h.peek).toBeLessThanOrEqual(h.half);
    expect(h.half).toBeLessThanOrEqual(h.full);
  });
});

describe("snapState", () => {
  const h = { peek: 132, half: 422, full: 741 };
  it("離した高さに一番近い段にする", () => {
    expect(snapState(150, h)).toBe("peek");
    expect(snapState(500, h)).toBe("half");
    expect(snapState(700, h)).toBe("full");
  });
  it("速く払ったら、その向きの次の段にする", () => {
    expect(snapState(440, h, 1.2)).toBe("full");
    expect(snapState(400, h, -1.2)).toBe("peek");
  });
});

describe("nextOnTap", () => {
  it("半分 ↔ 低い、高いは半分へ", () => {
    expect(nextOnTap("half")).toBe("peek");
    expect(nextOnTap("peek")).toBe("half");
    expect(nextOnTap("full")).toBe("half");
  });
});
