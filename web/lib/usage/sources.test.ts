import { describe, expect, it } from "vitest";
import { SUPPORTED_TOOLS } from "@/lib/landing/supported-tools";
import { dashboardQuerySchema, ingestRequestSchema } from "./contracts";
import {
  getOfficialToolSourceFilter,
  getUsageSourceFilter,
  getUsageSourceLabel,
  isOfficialToolSource,
  isTokenOnlyUsageSource,
  normalizeUsageSource,
  OFFICIAL_TOOL_SOURCES,
} from "./sources";
import { schemaVersion } from "./types";

describe("Snow read-side grouping", () => {
  it.each([
    "snow",
    "snow-app",
  ])("groups %s without changing upload identities", (source) => {
    expect(normalizeUsageSource(source)).toBe("snow");
    expect(getUsageSourceLabel(source)).toBe("Snow");
    expect(getUsageSourceFilter(source)).toEqual({
      in: ["snow", "snow-app"],
    });
    expect(dashboardQuerySchema.parse({ source }).source).toEqual(["snow"]);
    expect(getUsageSourceFilter([source, "codex"])).toEqual({
      in: ["snow", "snow-app", "codex"],
    });
    const parsed = ingestRequestSchema.parse({
      schemaVersion,
      device: { deviceId: "device-123", hostname: "test" },
      buckets: [
        {
          source,
          model: "test",
          projectKey: "test",
          projectLabel: "test",
          bucketStart: "2026-09-30T00:00:00.000Z",
          inputTokens: 1,
          outputTokens: 0,
          reasoningTokens: 0,
          cachedTokens: 0,
          totalTokens: 1,
        },
      ],
      sessions: [],
    });
    expect(parsed.buckets[0].source).toBe(source);
  });
  it.each([
    "codex",
    "claude-code",
    "snow-other",
    "unknown",
  ])("leaves %s unchanged", (source) => {
    expect(normalizeUsageSource(source)).toBe(source);
    expect(getUsageSourceLabel(source)).toBe(source);
    expect(getUsageSourceFilter(source)).toBe(source);
  });
  it("keeps an absent dashboard filter absent", () => {
    expect(dashboardQuerySchema.parse({}).source).toBeUndefined();
  });

  it("marks muse as a token-only source without affecting other sources", () => {
    expect(isTokenOnlyUsageSource("muse")).toBe(true);
    expect(isTokenOnlyUsageSource("codex")).toBe(false);
    expect(isTokenOnlyUsageSource("claude-code")).toBe(false);
    expect(isTokenOnlyUsageSource("snow-app")).toBe(false);
  });

  it("derives OFFICIAL_TOOL_SOURCES directly from SUPPORTED_TOOLS", () => {
    expect(OFFICIAL_TOOL_SOURCES).toEqual(
      SUPPORTED_TOOLS.map((tool) => tool.id),
    );
    expect(getOfficialToolSourceFilter()).toEqual({
      in: [...OFFICIAL_TOOL_SOURCES],
    });
    for (const tool of SUPPORTED_TOOLS) {
      expect(isOfficialToolSource(tool.id)).toBe(true);
    }
    for (const custom of ["", "custom-bot", "my-script", "seed", "unknown"]) {
      expect(isOfficialToolSource(custom)).toBe(false);
    }
  });
});
