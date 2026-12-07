import { describe, expect, it } from "vitest";
import {
  buildActivitySvgUrl,
  renderActivityHeatmapSvg,
  resolveActivityHeatmapSvgTheme,
} from "./heatmap-svg";

const days = [
  {
    date: "2026-03-01",
    activeSeconds: 3600,
    sessions: 2,
    totalTokens: 12000,
    level: 2 as const,
  },
  {
    date: "2026-03-02",
    activeSeconds: 7200,
    sessions: 4,
    totalTokens: 36000,
    level: 4 as const,
  },
];

describe("heatmap svg renderer", () => {
  it("renders a compact svg heatmap", () => {
    const svg = renderActivityHeatmapSvg({
      locale: "en-US",
      title: "AI Coding Activity",
      username: "poco",
      days,
      lessLabel: "Less",
      moreLabel: "More",
    });

    expect(svg).toContain("<svg");
    expect(svg).toContain('role="img"');
    expect(svg).toContain("Mar");
    expect(svg).toContain("Less");
    expect(svg).toContain("More");
    expect(svg).toContain("#10b981");
    expect(svg).toContain("#6ee7b7");
    // 图例标出每档门槛；这些天都很少，所以是绝对下限。
    expect(svg).toContain("<title>&lt; 100K tokens</title>");
    expect(svg).toContain("<title>≥ 50M tokens</title>");
  });

  it("builds a stable share url", () => {
    expect(
      buildActivitySvgUrl({
        baseUrl: "https://token.yishiguji.com",
        locale: "zh",
        username: "poco",
      }),
    ).toBe("https://token.yishiguji.com/zh/u/poco/activity.svg");

    expect(
      buildActivitySvgUrl({
        baseUrl: "https://token.yishiguji.com",
        locale: "zh",
        username: "poco",
        theme: "light",
      }),
    ).toBe("https://token.yishiguji.com/zh/u/poco/activity.svg?theme=light");
  });

  it("normalizes theme query params", () => {
    expect(resolveActivityHeatmapSvgTheme(undefined)).toBe("dark");
    expect(resolveActivityHeatmapSvgTheme("light")).toBe("light");
    expect(resolveActivityHeatmapSvgTheme("oops")).toBe("dark");
  });

  it("strips XML 1.0 illegal control characters from rendered text", () => {
    const svg = renderActivityHeatmapSvg({
      locale: "en-US",
      title: "AI\u0000Coding\u0008Activity\u001F",
      username: "poco",
      days,
      lessLabel: "Less\u000B",
      moreLabel: "More\u000C",
    });

    expect(svg).toContain('aria-label="AICodingActivity"');
    expect(svg).toContain(">Less<");
    expect(svg).toContain(">More<");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting XML 1.0 illegal control characters are absent
    expect(svg).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  });
});
