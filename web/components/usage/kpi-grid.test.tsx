import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/ui/count-up", () => ({
  default: function MockCountUp({
    to,
    format,
  }: {
    to: number;
    format: (n: number) => string;
  }) {
    return <span>{format(to)}</span>;
  },
}));

vi.mock("next-intl/server", () => ({
  getTranslations:
    async () => (key: string, values?: Record<string, string | number>) => {
      if (key === "deltaVsPrevious") {
        return `${values?.delta ?? ""} vs previous ${values?.previous ?? ""}`;
      }
      if (key === "pricedModelsSummary") {
        return `${values?.priced}/${values?.total} models priced`;
      }
      if (key === "tokenCompositionInline") {
        return `Input ${values?.input} · Output ${values?.output} · Cache ${values?.cache}`;
      }
      if (key === "inlineInput") {
        return `Input ${values?.value}`;
      }
      if (key === "inlineOutput") {
        return `Output ${values?.value}`;
      }
      if (key === "inlineCache") {
        return `Cache ${values?.value}`;
      }
      if (key === "inlineCacheWithHitRate") {
        return `Cache ${values?.value} (${values?.hitRate} hit)`;
      }
      if (key === "totalTimeInline") {
        return `Total span ${values?.value}`;
      }
      if (key === "messagesInline") {
        return `${values?.total} msgs (${values?.user} user)`;
      }

      return (
        {
          estimatedCost: "Est. Cost",
          totalTokens: "Total Tokens",
          tokenCompositionOpen: "View token breakdown",
          tokenCompositionTitle: "Token Breakdown",
          inputTokens: "Input Tokens",
          outputTokens: "Output Tokens",
          reasoningTokens: "Reasoning Tokens",
          cachedTokens: "Cached Tokens",
          cacheCreationTokens: "Cache Write Tokens",
          cacheHitRate: "Cache Hit Rate",
          cacheHitRateFormula:
            "Cache hit rate = cache read / (input + cache write + cache read).",
          activeTime: "Active Time",
          totalTime: "Total Time",
          "definitions.activeTime.open": "What is active time?",
          "definitions.activeTime.title": "Active Time",
          "definitions.activeTime.summary":
            "Counts only the time when AI is actively generating a reply.",
          "definitions.activeTime.details":
            "Queueing, TTFT, and idle gaps between prompts are excluded.",
          "definitions.totalTime.open": "What is total time?",
          "definitions.totalTime.title": "Total Time",
          "definitions.totalTime.summary":
            "Sums each session from the first message to the last message.",
          "definitions.totalTime.details":
            "Idle time inside a session is included, but gaps between sessions are not.",
          sessions: "Sessions",
        }[key] ?? key
      );
    },
}));

vi.mock("./pricing-match-dialog", () => ({
  PricingMatchDialog: () => <div data-slot="pricing-match-dialog" />,
}));

import { KpiGrid } from "./kpi-grid";

describe("KpiGrid", () => {
  it("renders 4 hero cards with always-visible deltas and compact sub-metrics", async () => {
    const markup = renderToStaticMarkup(
      await KpiGrid({
        overview: {
          totalTokens: {
            current: 330800000,
            previous: 132900000,
            delta: 197900000,
          },
          inputTokens: {
            current: 18700000,
            previous: 4300000,
            delta: 14500000,
          },
          outputTokens: { current: 1800000, previous: 2350600, delta: -550600 },
          reasoningTokens: { current: 825500, previous: 825500, delta: 0 },
          cachedTokens: {
            current: 310300000,
            previous: 127400000,
            delta: 182900000,
          },
          activeSeconds: { current: 41400, previous: 21000, delta: 20400 },
          cacheCreationTokens: { current: 0, previous: 0, delta: 0 },
          totalSeconds: { current: 62160, previous: 37860, delta: 24300 },
          sessions: { current: 53, previous: 48, delta: 5 },
          messages: { current: 4600, previous: 3617, delta: 983 },
          userMessages: { current: 407, previous: 784, delta: -377 },
        },
        pricingSummary: {
          currentUsd: 123.456,
          previousUsd: 100.1,
          deltaUsd: 23.356,
          pricedTokens: 330800000,
          totalTokens: 330800000,
          coverage: 1,
          pricedModels: 4,
          totalModels: 4,
        },
      }),
    );

    expect(markup).toContain("Est. Cost");
    expect(markup).toContain("$123.46");
    expect(markup).toContain('title="+$23.36 vs previous $100.10"');
    expect(markup).toContain("4/4 models priced");
    expect(markup).toContain('data-slot="pricing-match-dialog"');

    expect(markup).toContain("Total Tokens");
    expect(markup).toContain("330.8M");
    expect(markup).toContain(">+197.9M</span>");
    expect(markup).toContain("Input 18.7M");
    expect(markup).toContain("Output 2.6M");
    expect(markup).toContain("Cache 310.3M (94.3% hit)");
    expect(markup).toContain("flex-wrap");
    expect(markup).not.toMatch(/truncate[^>]*>[^<]*Input 18\.7M/);
    expect(markup).toContain('aria-label="View token breakdown"');

    expect(markup).toContain("Active Time");
    expect(markup).toContain("11h 30m");
    expect(markup).toContain(">+5h40m</span>");
    expect(markup).toContain("Total span 17h 16m");
    expect(markup).toContain('aria-label="What is active time?"');
    expect(markup).toContain('aria-label="What is total time?"');

    expect(markup).toContain("Sessions");
    expect(markup).toContain("53");
    expect(markup).toContain("4.6K msgs (407 user)");

    expect(markup).toContain('data-delta-tone="positive"');
    expect(markup).not.toContain("opacity-0");
    expect(markup).not.toContain(">Input Tokens</div>");
    expect(markup).not.toContain(">Reasoning Tokens</div>");
  });

  it("includes cacheCreationTokens in the cache hit rate denominator", async () => {
    const markup = renderToStaticMarkup(
      await KpiGrid({
        overview: {
          totalTokens: { current: 1000, previous: 0, delta: 1000 },
          inputTokens: { current: 100, previous: 0, delta: 100 },
          outputTokens: { current: 0, previous: 0, delta: 0 },
          reasoningTokens: { current: 0, previous: 0, delta: 0 },
          cachedTokens: { current: 700, previous: 0, delta: 700 },
          cacheCreationTokens: { current: 200, previous: 0, delta: 200 },
          activeSeconds: { current: 60, previous: 0, delta: 60 },
          totalSeconds: { current: 60, previous: 0, delta: 60 },
          sessions: { current: 1, previous: 0, delta: 1 },
          messages: { current: 2, previous: 0, delta: 2 },
          userMessages: { current: 1, previous: 0, delta: 1 },
        },
      }),
    );

    expect(markup).toContain("Input 100");
    expect(markup).toContain("Output 0");
    expect(markup).toContain("Cache 900 (70.0% hit)");
  });

  it("omits cache hit rate suffix when input-side tokens are zero", async () => {
    const markup = renderToStaticMarkup(
      await KpiGrid({
        overview: {
          totalTokens: { current: 500, previous: 0, delta: 500 },
          inputTokens: { current: 0, previous: 0, delta: 0 },
          outputTokens: { current: 500, previous: 0, delta: 500 },
          reasoningTokens: { current: 0, previous: 0, delta: 0 },
          cachedTokens: { current: 0, previous: 0, delta: 0 },
          cacheCreationTokens: { current: 0, previous: 0, delta: 0 },
          activeSeconds: { current: 60, previous: 0, delta: 60 },
          totalSeconds: { current: 60, previous: 0, delta: 60 },
          sessions: { current: 1, previous: 0, delta: 1 },
          messages: { current: 2, previous: 0, delta: 2 },
          userMessages: { current: 1, previous: 0, delta: 1 },
        },
      }),
    );

    expect(markup).toContain("Input 0");
    expect(markup).toContain("Output 500");
    expect(markup).toContain(">Cache 0</span>");
    expect(markup).not.toContain("hit)");
  });
});
