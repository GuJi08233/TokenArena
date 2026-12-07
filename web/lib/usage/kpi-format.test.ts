import { describe, expect, it } from "vitest";

import { formatKpiDelta, formatKpiMetricValue } from "./kpi-format";

describe("formatKpiMetricValue", () => {
  it("formats positive, zero, and negative duration metrics with sign", () => {
    expect(formatKpiMetricValue(4500, "duration")).toBe("1h 15m");
    expect(formatKpiMetricValue(4500, "duration", { compact: true })).toBe(
      "1h15m",
    );
    expect(formatKpiMetricValue(0, "duration")).toBe("0s");
    expect(formatKpiMetricValue(-4500, "duration")).toBe("-1h 15m");
    expect(formatKpiMetricValue(-4500, "duration", { compact: true })).toBe(
      "-1h15m",
    );
    expect(formatKpiMetricValue(-42, "duration", { compact: true })).toBe(
      "-42s",
    );
  });

  it("normalizes near-zero negative values so -0 never renders with a minus sign", () => {
    expect(formatKpiMetricValue(-0.4, "duration")).toBe("0s");
    expect(formatKpiMetricValue(-0.001, "currency")).toBe("$0.00");
    expect(formatKpiMetricValue(-0.4, "tokens")).toBe("0");
    expect(formatKpiMetricValue(-0.4, "count")).toBe("0");
  });

  it("formats currency, tokens, and counts cleanly", () => {
    expect(formatKpiMetricValue(12.345, "currency")).toBe("$12.35");
    expect(formatKpiMetricValue(-12.345, "currency")).toBe("-$12.35");
    expect(formatKpiMetricValue(1500, "tokens")).toBe("1.5K");
    expect(formatKpiMetricValue(42, "count")).toBe("42");
  });
});

describe("formatKpiDelta", () => {
  it("formats negative duration deltas with an explicit minus sign", () => {
    expect(formatKpiDelta(-4500, "duration")).toBe("-1h15m");
    expect(formatKpiDelta(-42, "duration")).toBe("-42s");
    expect(formatKpiDelta(4500, "duration")).toBe("+1h15m");
    expect(formatKpiDelta(0, "duration")).toBe("0s");
    expect(formatKpiDelta(-0.4, "duration")).toBe("0s");
  });

  it("formats near-zero negative currency deltas as $0.00 instead of -$0.00", () => {
    expect(formatKpiDelta(-0.001, "currency")).toBe("$0.00");
    expect(formatKpiDelta(0, "currency")).toBe("$0.00");
    expect(formatKpiDelta(-12.34, "currency")).toBe("-$12.34");
    expect(formatKpiDelta(12.34, "currency")).toBe("+$12.34");
  });

  it("formats token and count deltas with explicit sign for positive values", () => {
    expect(formatKpiDelta(1500, "tokens")).toBe("+1.5K");
    expect(formatKpiDelta(-1500, "tokens")).toBe("-1.5K");
    expect(formatKpiDelta(0, "count")).toBe("0");
    expect(formatKpiDelta(5, "count")).toBe("+5");
    expect(formatKpiDelta(-5, "count")).toBe("-5");
  });
});
