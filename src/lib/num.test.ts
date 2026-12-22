import { describe, expect, it } from "vitest";
import { clampNumStr, formatTokens } from "./num";

describe("formatTokens（Token 统一格式）", () => {
  it("小于 1000 原样整数", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(600)).toBe("600");
    expect(formatTokens(999)).toBe("999");
  });
  it("≥1000 用 K，一位小数去尾零", () => {
    expect(formatTokens(1000)).toBe("1K");
    expect(formatTokens(12300)).toBe("12.3K");
    expect(formatTokens(128000)).toBe("128K");
    expect(formatTokens(200000)).toBe("200K");
  });
  it("≥100万用 M", () => {
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_200_000)).toBe("1.2M");
    expect(formatTokens(12_340_000)).toBe("12.3M");
  });
  it("进位边界不显示 1000K / 1000", () => {
    expect(formatTokens(999_999)).toBe("1M");
    expect(formatTokens(999_949)).toBe("999.9K");
    expect(formatTokens(999.6)).toBe("1K");
  });
  it("空值与负数", () => {
    expect(formatTokens(null)).toBe("—");
    expect(formatTokens(undefined)).toBe("—");
    expect(formatTokens(-1500)).toBe("-1.5K");
  });
});

describe("clampNumStr", () => {
  it("越界夹取、非法回空", () => {
    expect(clampNumStr("0", 1, 10)).toBe("1");
    expect(clampNumStr("99", 1, 10)).toBe("10");
    expect(clampNumStr("x", 1, 10)).toBe("");
    expect(clampNumStr("", 1, 10)).toBe("");
  });
});
