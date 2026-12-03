import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { DimensionTrendTooltipContent } from "./dimension-trend-chart";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

describe("DimensionTrendTooltipContent", () => {
  it("renders date header, total, and sorted breakdown rows with shares", () => {
    const markup = renderToStaticMarkup(
      <DimensionTrendTooltipContent
        active
        label="2026-12-03"
        metric="tokens"
        locale="en"
        payload={[
          {
            payload: {
              label: "2026-12-03",
              start: "2026-12-03T00:00:00.000Z",
              total: 1_500_000,
              breakdown: [
                {
                  key: "zcode",
                  label: "zcode",
                  color: "var(--chart-1)",
                  value: 1_000_000,
                  share: 2 / 3,
                },
                {
                  key: "antigravity",
                  label: "Antigravity",
                  color: "var(--chart-2)",
                  value: 500_000,
                  share: 1 / 3,
                },
              ],
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("2026-12-03");
    expect(markup).toContain("1.5M");
    expect(markup).toContain("zcode");
    expect(markup).toContain("Antigravity");
    expect(markup).toContain("66.7%");
    expect(markup).toContain("33.3%");
  });

  it("renders empty message when the bucket has no breakdown items and hides when inactive", () => {
    expect(
      renderToStaticMarkup(
        <DimensionTrendTooltipContent metric="cost" locale="en" />,
      ),
    ).toBe("");

    const emptyBucket = renderToStaticMarkup(
      <DimensionTrendTooltipContent
        active
        metric="cost"
        locale="en"
        payload={[
          {
            payload: {
              label: "2026-12-03",
              start: "2026-12-03T00:00:00.000Z",
              total: 0,
              breakdown: [],
            },
          },
        ]}
      />,
    );
    expect(emptyBucket).toContain("emptySeries");
  });
});
