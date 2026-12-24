import { describe, expect, it } from "vitest";

import {
  DASHBOARD_MAX_FILTER_VALUES,
  dashboardQuerySchema,
  filterOptionsQuerySchema,
  INGEST_BUCKET_ALIGNMENT_MS,
  INGEST_FUTURE_TOLERANCE_MS,
  INGEST_MAX_BUCKET_GENERATION_TOKENS,
  INGEST_MAX_BUCKET_INPUT_TOKENS,
  INGEST_MAX_BUCKET_OUTPUT_TOKENS,
  INGEST_MAX_BUCKETS,
  INGEST_MAX_SESSION_MODEL_USAGES,
  INGEST_MAX_SESSION_TOKEN_COUNT,
  INGEST_MAX_SESSIONS,
  INGEST_MAX_TOKEN_COUNT,
  INGEST_MIN_TIMESTAMP_MS,
  ingestRequestSchema,
  isValidTimezone,
  normalizeTimezone,
  truncateUtf8,
  usageDeleteQuerySchema,
  usageKeyCreateSchema,
  usageKeyUpdateSchema,
  usagePreferenceUpdateSchema,
  usageSettingsSchema,
} from "./contracts";

const INGEST_DEVICE = {
  deviceId: "device-1234",
  hostname: "macbook-pro",
};

function ingestBucket(overrides: Record<string, unknown> = {}) {
  return {
    source: "codex",
    model: "gpt-5.4",
    projectKey: "abc123",
    projectLabel: "Project abc123",
    bucketStart: "2026-03-26T10:00:00.000Z",
    inputTokens: 100,
    outputTokens: 60,
    reasoningTokens: 10,
    cachedTokens: 25,
    cacheCreationTokens: 0,
    totalTokens: 195,
    ...overrides,
  };
}

function ingestSession(overrides: Record<string, unknown> = {}) {
  return {
    source: "codex",
    projectKey: "abc123",
    projectLabel: "Project abc123",
    sessionHash: "session-hash",
    firstMessageAt: "2026-03-26T10:00:00.000Z",
    lastMessageAt: "2026-03-26T10:10:00.000Z",
    durationSeconds: 600,
    activeSeconds: 420,
    messageCount: 8,
    userMessageCount: 3,
    ...overrides,
  };
}

function parseIngest(input: {
  buckets?: unknown[];
  sessions?: unknown[];
  device?: Record<string, unknown>;
}) {
  return ingestRequestSchema.safeParse({
    schemaVersion: 2,
    device: input.device ?? INGEST_DEVICE,
    buckets: input.buckets ?? [],
    sessions: input.sessions ?? [],
  });
}

describe("ingestRequestSchema bounds", () => {
  it("rejects token counts above the per-field ceiling", () => {
    expect(INGEST_MAX_TOKEN_COUNT).toBe(500_000_000);
    expect(INGEST_MAX_SESSION_TOKEN_COUNT).toBe(1_000_000_000_000);
    expect(Number.isSafeInteger(INGEST_MAX_SESSION_TOKEN_COUNT * 5)).toBe(true);
    expect(
      parseIngest({
        buckets: [
          ingestBucket({
            cachedTokens: INGEST_MAX_TOKEN_COUNT,
            totalTokens: INGEST_MAX_TOKEN_COUNT * 5,
          }),
        ],
      }).success,
    ).toBe(true);
    expect(
      parseIngest({
        buckets: [ingestBucket({ cachedTokens: INGEST_MAX_TOKEN_COUNT + 1 })],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        buckets: [
          ingestBucket({ totalTokens: INGEST_MAX_TOKEN_COUNT * 5 + 1 }),
        ],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        sessions: [
          ingestSession({
            modelUsages: [
              {
                model: "gpt-5.4",
                inputTokens: INGEST_MAX_SESSION_TOKEN_COUNT + 1,
                outputTokens: 0,
                reasoningTokens: 0,
                cachedTokens: 0,
                totalTokens: 0,
              },
            ],
          }),
        ],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        sessions: [
          ingestSession({
            inputTokens: INGEST_MAX_SESSION_TOKEN_COUNT,
            outputTokens: INGEST_MAX_SESSION_TOKEN_COUNT,
            reasoningTokens: INGEST_MAX_SESSION_TOKEN_COUNT,
            cachedTokens: INGEST_MAX_SESSION_TOKEN_COUNT,
            cacheCreationTokens: INGEST_MAX_SESSION_TOKEN_COUNT,
            totalTokens: INGEST_MAX_SESSION_TOKEN_COUNT * 5,
          }),
        ],
      }).success,
    ).toBe(true);
    expect(
      parseIngest({
        sessions: [
          ingestSession({
            totalTokens: INGEST_MAX_SESSION_TOKEN_COUNT * 5 + 1,
          }),
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects physically implausible 30-minute bucket fresh input, output+reasoning, and zero-prompt explosion payloads", () => {
    // Legitimate heavy cached multi-agent bucket still passes.
    expect(
      parseIngest({
        buckets: [
          ingestBucket({
            inputTokens: 40_000_000,
            outputTokens: 3_000_000,
            reasoningTokens: 1_000_000,
            cachedTokens: 180_000_000,
            totalTokens: 224_000_000,
          }),
        ],
      }).success,
    ).toBe(true);

    // Legitimate heavy cached multi-agent bucket (>200M cachedTokens across
    // parallel sessions in one 30-minute window) still passes.
    expect(
      parseIngest({
        buckets: [
          ingestBucket({
            inputTokens: 11_177_740,
            outputTokens: 295_486,
            reasoningTokens: 310_817,
            cachedTokens: 400_662_400,
            totalTokens: 412_446_443,
          }),
        ],
      }).success,
    ).toBe(true);

    // Legitimate heavy unsplit-cache input bucket still passes.
    expect(
      parseIngest({
        buckets: [
          ingestBucket({
            inputTokens: 180_000_000,
            outputTokens: 500_000,
            reasoningTokens: 0,
            cachedTokens: 0,
            totalTokens: 180_500_000,
          }),
        ],
      }).success,
    ).toBe(true);

    // Input above 200M/30min fails.
    expect(
      parseIngest({
        buckets: [
          ingestBucket({
            inputTokens: INGEST_MAX_BUCKET_INPUT_TOKENS + 1,
            totalTokens: INGEST_MAX_BUCKET_INPUT_TOKENS + 1,
          }),
        ],
      }).success,
    ).toBe(false);

    // Output above 20M/30min fails.
    expect(
      parseIngest({
        buckets: [
          ingestBucket({
            inputTokens: 100_000,
            outputTokens: INGEST_MAX_BUCKET_OUTPUT_TOKENS + 1,
            totalTokens: INGEST_MAX_BUCKET_OUTPUT_TOKENS + 100_001,
          }),
        ],
      }).success,
    ).toBe(false);

    // Combined output + reasoning above 20M/30min fails even when each is <= 20M.
    expect(
      parseIngest({
        buckets: [
          ingestBucket({
            inputTokens: 100_000,
            outputTokens: 15_000_000,
            reasoningTokens: INGEST_MAX_BUCKET_GENERATION_TOKENS - 14_999_999,
            totalTokens: 20_100_001,
          }),
        ],
      }).success,
    ).toBe(false);

    // Missing-input bucket below 10M output still passes (providers occasionally omit input_tokens).
    expect(
      parseIngest({
        buckets: [
          ingestBucket({
            inputTokens: 0,
            outputTokens: 1_500_000,
            reasoningTokens: 0,
            cachedTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 1_500_000,
          }),
        ],
      }).success,
    ).toBe(true);

    // Zero/tiny-prompt >10M output explosion fails (e.g. malformed provider overflow).
    expect(
      parseIngest({
        buckets: [
          ingestBucket({
            inputTokens: 250,
            outputTokens: 12_000_000,
            reasoningTokens: 0,
            cachedTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: 12_000_250,
          }),
        ],
      }).success,
    ).toBe(false);
  });

  it("caps session modelUsages length", () => {
    const modelUsage = {
      model: "gpt-5.4",
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 15,
    };

    expect(
      parseIngest({
        sessions: [
          ingestSession({
            modelUsages: Array.from(
              { length: INGEST_MAX_SESSION_MODEL_USAGES },
              () => modelUsage,
            ),
          }),
        ],
      }).success,
    ).toBe(true);
    expect(
      parseIngest({
        sessions: [
          ingestSession({
            modelUsages: Array.from(
              { length: INGEST_MAX_SESSION_MODEL_USAGES + 1 },
              () => modelUsage,
            ),
          }),
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects seconds and counts that an integer column cannot hold", () => {
    // High duration/active values within PG integer range are accepted here
    // and clamped server-side in `normalizeSessionTiming` so legitimate long
    // resumed CLI sessions never brick a batch.
    expect(
      parseIngest({
        sessions: [
          ingestSession({
            durationSeconds: 2_147_483_647,
            activeSeconds: 2_147_483_647,
            messageCount: 2_147_483_647,
            userMessageCount: 2_147_483_647,
          }),
        ],
      }).success,
    ).toBe(true);
    for (const field of [
      "durationSeconds",
      "activeSeconds",
      "messageCount",
      "userMessageCount",
    ]) {
      expect(
        parseIngest({
          sessions: [ingestSession({ [field]: 2_147_483_648 })],
        }).success,
      ).toBe(false);
    }
  });

  it("rejects inverted session timestamps and userMessageCount > messageCount", () => {
    expect(
      parseIngest({
        sessions: [
          ingestSession({
            firstMessageAt: "2026-03-26T10:10:00.000Z",
            lastMessageAt: "2026-03-26T10:00:00.000Z",
          }),
        ],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        sessions: [
          ingestSession({
            firstMessageAt: "2026-03-26T10:00:00.000Z",
            lastMessageAt: "2026-03-26T10:00:00.000Z",
          }),
        ],
      }).success,
    ).toBe(true);
    expect(
      parseIngest({
        sessions: [
          ingestSession({
            messageCount: 3,
            userMessageCount: 4,
          }),
        ],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        sessions: [
          ingestSession({
            messageCount: 3,
            userMessageCount: 3,
          }),
        ],
      }).success,
    ).toBe(true);
  });

  it("rejects backdated, overly future, or unaligned bucket timestamps", () => {
    const soonAligned = new Date(
      Math.floor((Date.now() + 60 * 60 * 1000) / INGEST_BUCKET_ALIGNMENT_MS) *
        INGEST_BUCKET_ALIGNMENT_MS,
    ).toISOString();
    const tooFar = new Date(
      Math.floor(
        (Date.now() + INGEST_FUTURE_TOLERANCE_MS + 60 * 60 * 1000) /
          INGEST_BUCKET_ALIGNMENT_MS,
      ) * INGEST_BUCKET_ALIGNMENT_MS,
    ).toISOString();

    expect(
      parseIngest({ buckets: [ingestBucket({ bucketStart: soonAligned })] })
        .success,
    ).toBe(true);
    expect(
      parseIngest({
        buckets: [
          ingestBucket({
            bucketStart: new Date(INGEST_MIN_TIMESTAMP_MS).toISOString(),
          }),
        ],
      }).success,
    ).toBe(true);
    expect(
      parseIngest({
        buckets: [ingestBucket({ bucketStart: "2019-12-31T23:45:00.000Z" })],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        sessions: [
          ingestSession({ firstMessageAt: "1970-01-01T00:00:00.000Z" }),
        ],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({ buckets: [ingestBucket({ bucketStart: tooFar })] }).success,
    ).toBe(false);
    expect(
      parseIngest({ sessions: [ingestSession({ lastMessageAt: tooFar })] })
        .success,
    ).toBe(false);

    // Every 15-minute boundary is accepted (supports UTC+5:45 / UTC+12:45).
    for (const minute of ["00", "15", "30", "45"]) {
      expect(
        parseIngest({
          buckets: [
            ingestBucket({ bucketStart: `2026-03-26T10:${minute}:00.000Z` }),
          ],
        }).success,
      ).toBe(true);
    }
    // Millisecond jitter or off-boundary minutes are rejected.
    for (const unaligned of [
      "2026-03-26T10:00:00.001Z",
      "2026-03-26T10:00:01.000Z",
      "2026-03-26T10:05:00.000Z",
    ]) {
      expect(
        parseIngest({
          buckets: [ingestBucket({ bucketStart: unaligned })],
        }).success,
      ).toBe(false);
    }
  });

  it("shortens oversized names instead of failing the batch", () => {
    const result = parseIngest({
      device: { deviceId: "device-1234", hostname: "h".repeat(400) },
      buckets: [
        ingestBucket({
          model: "m".repeat(5_000),
          projectKey: "项".repeat(2_000),
          projectLabel: "p".repeat(5_000),
        }),
      ],
      sessions: [ingestSession({ primaryModel: "m".repeat(5_000) })],
    });

    expect(result.success).toBe(true);
    if (result.success) {
      const [bucket] = result.data.buckets;
      expect(bucket?.model).toHaveLength(256);
      // Three bytes per character: 341 whole characters fit in 1024 bytes.
      expect(bucket?.projectKey).toBe("项".repeat(341));
      expect(bucket?.projectLabel).toHaveLength(1024);
      expect(result.data.device.hostname).toHaveLength(255);
      expect(result.data.sessions[0]?.primaryModel).toHaveLength(256);
    }
  });

  it("rejects empty or oversized identifiers", () => {
    expect(
      parseIngest({ buckets: [ingestBucket({ source: "" })] }).success,
    ).toBe(false);
    expect(
      parseIngest({ buckets: [ingestBucket({ source: "   " })] }).success,
    ).toBe(false);
    expect(
      parseIngest({ sessions: [ingestSession({ source: "" })] }).success,
    ).toBe(false);
    expect(
      parseIngest({ sessions: [ingestSession({ sessionHash: "" })] }).success,
    ).toBe(false);
    expect(
      parseIngest({ sessions: [ingestSession({ sessionHash: "  " })] }).success,
    ).toBe(false);
    expect(
      parseIngest({ buckets: [ingestBucket({ source: "s".repeat(65) })] })
        .success,
    ).toBe(false);
    expect(
      parseIngest({
        sessions: [ingestSession({ sessionHash: "h".repeat(129) })],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        device: { deviceId: "d".repeat(129), hostname: "macbook-pro" },
      }).success,
    ).toBe(false);
  });
});

describe("truncateUtf8", () => {
  it("never splits a multi-byte character", () => {
    expect(truncateUtf8("ab😀cd", 5)).toBe("ab");
    expect(truncateUtf8("ab😀cd", 6)).toBe("ab😀");
    expect(truncateUtf8("short", 64)).toBe("short");
  });
});

describe("ingestRequestSchema", () => {
  it("requires schemaVersion and device metadata", () => {
    const result = ingestRequestSchema.safeParse({
      buckets: [],
      sessions: [],
    });

    expect(result.success).toBe(false);
  });

  it("accepts date-only custom dashboard queries", () => {
    const result = dashboardQuerySchema.safeParse({
      preset: "custom",
      from: "2026-03-26",
      to: "2026-03-27",
    });

    expect(result.success).toBe(true);
  });

  it("rejects invalid custom dashboard dates", () => {
    const result = dashboardQuerySchema.safeParse({
      preset: "custom",
      from: "not-a-date",
      to: "2026-03-27",
    });

    expect(result.success).toBe(false);
  });

  it("preserves reasoning tokens as a separate field", () => {
    const result = ingestRequestSchema.safeParse({
      schemaVersion: 2,
      device: {
        deviceId: "device-1234",
        hostname: "macbook-pro",
      },
      buckets: [
        {
          source: "codex",
          model: "gpt-5.4",
          projectKey: "abc123",
          projectLabel: "Project abc123",
          bucketStart: "2026-03-26T10:00:00.000Z",
          inputTokens: 100,
          outputTokens: 60,
          reasoningTokens: 10,
          cachedTokens: 25,
          cacheCreationTokens: 0,
          totalTokens: 185,
        },
      ],
      sessions: [
        {
          source: "codex",
          projectKey: "abc123",
          projectLabel: "Project abc123",
          sessionHash: "session-hash",
          firstMessageAt: "2026-03-26T10:00:00.000Z",
          lastMessageAt: "2026-03-26T10:10:00.000Z",
          durationSeconds: 600,
          activeSeconds: 420,
          messageCount: 8,
          userMessageCount: 3,
          inputTokens: 100,
          outputTokens: 60,
          reasoningTokens: 10,
          cachedTokens: 25,
          cacheCreationTokens: 0,
          totalTokens: 195,
          primaryModel: "gpt-5.4",
          modelUsages: [
            {
              model: "gpt-5.4",
              inputTokens: 100,
              outputTokens: 60,
              reasoningTokens: 10,
              cachedTokens: 25,
              cacheCreationTokens: 0,
              totalTokens: 195,
            },
          ],
        },
      ],
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.syncAchievements).toBe(true);
      expect(result.data.buckets[0]?.reasoningTokens).toBe(10);
      expect(result.data.sessions[0]?.reasoningTokens).toBe(10);
      expect(result.data.sessions[0]?.primaryModel).toBe("gpt-5.4");
      expect(result.data.sessions[0]?.modelUsages?.[0]?.totalTokens).toBe(195);
    }
  });

  it("allows multi-batch clients to defer achievement synchronization", () => {
    const result = ingestRequestSchema.safeParse({
      schemaVersion: 2,
      device: {
        deviceId: "device-1234",
        hostname: "macbook-pro",
      },
      buckets: [],
      sessions: [],
      syncAchievements: false,
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.syncAchievements).toBe(false);
    }
  });

  it("enforces the CLI bucket and session batch limits", () => {
    const bucket = {
      source: "codex",
      model: "gpt-5.4",
      projectKey: "abc123",
      projectLabel: "Project abc123",
      bucketStart: "2026-03-26T10:00:00.000Z",
      inputTokens: 100,
      outputTokens: 60,
      reasoningTokens: 10,
      cachedTokens: 25,
      cacheCreationTokens: 0,
      totalTokens: 195,
    };
    const session = {
      source: "codex",
      projectKey: "abc123",
      projectLabel: "Project abc123",
      sessionHash: "session-hash",
      firstMessageAt: "2026-03-26T10:00:00.000Z",
      lastMessageAt: "2026-03-26T10:10:00.000Z",
      durationSeconds: 600,
      activeSeconds: 420,
      messageCount: 8,
      userMessageCount: 3,
    };
    const basePayload = {
      schemaVersion: 2,
      device: {
        deviceId: "device-1234",
        hostname: "macbook-pro",
      },
    };

    expect(
      ingestRequestSchema.safeParse({
        ...basePayload,
        buckets: Array.from({ length: INGEST_MAX_BUCKETS }, () => bucket),
        sessions: Array.from({ length: INGEST_MAX_SESSIONS }, () => session),
      }).success,
    ).toBe(true);
    expect(
      ingestRequestSchema.safeParse({
        ...basePayload,
        buckets: Array.from({ length: INGEST_MAX_BUCKETS + 1 }, () => bucket),
        sessions: [],
      }).success,
    ).toBe(false);
    expect(
      ingestRequestSchema.safeParse({
        ...basePayload,
        buckets: [],
        sessions: Array.from(
          { length: INGEST_MAX_SESSIONS + 1 },
          () => session,
        ),
      }).success,
    ).toBe(false);
  });

  it("accepts locale and theme updates in usage preferences", () => {
    const result = usagePreferenceUpdateSchema.safeParse({
      locale: "zh",
      theme: "dark",
    });

    expect(result.success).toBe(true);
  });

  it("requires a device id when deleting a device snapshot", () => {
    expect(
      usageDeleteQuerySchema.safeParse({
        deviceId: "device-1234",
      }).success,
    ).toBe(true);
    expect(
      usageDeleteQuerySchema.safeParse({
        deviceId: "",
      }).success,
    ).toBe(false);
  });
});

describe("isValidTimezone", () => {
  it("returns true for UTC", () => {
    expect(isValidTimezone("UTC")).toBe(true);
  });

  it("returns true for Asia/Shanghai", () => {
    expect(isValidTimezone("Asia/Shanghai")).toBe(true);
  });

  it("returns false for an invalid timezone string", () => {
    expect(isValidTimezone("Invalid/Timezone")).toBe(false);
  });
});

describe("normalizeTimezone", () => {
  it("stores one spelling for every casing of a listed zone", () => {
    expect(normalizeTimezone("asia/shanghai")).toBe("Asia/Shanghai");
    expect(normalizeTimezone("ASIA/SHANGHAI")).toBe("Asia/Shanghai");
    expect(normalizeTimezone("utc")).toBe("UTC");
  });

  it("keeps an alias the settings form offers as entered", () => {
    expect(normalizeTimezone("Asia/Kolkata")).toBe("Asia/Kolkata");
  });

  it("normalizes the timezone of a preference update", () => {
    const result = usagePreferenceUpdateSchema.safeParse({
      timezone: " aSiA/sHaNgHaI ",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.timezone).toBe("Asia/Shanghai");
    }
  });
});

describe("usageKeyCreateSchema", () => {
  it("accepts a valid name", () => {
    const result = usageKeyCreateSchema.safeParse({ name: "My API Key" });
    expect(result.success).toBe(true);
  });

  it("rejects an empty name", () => {
    const result = usageKeyCreateSchema.safeParse({ name: "" });
    expect(result.success).toBe(false);
  });

  it("rejects a name exceeding 80 characters", () => {
    const result = usageKeyCreateSchema.safeParse({
      name: "a".repeat(81),
    });
    expect(result.success).toBe(false);
  });
});

describe("usageKeyUpdateSchema", () => {
  it("accepts update with only name", () => {
    const result = usageKeyUpdateSchema.safeParse({ name: "New Name" });
    expect(result.success).toBe(true);
  });

  it("accepts update with only status", () => {
    const result = usageKeyUpdateSchema.safeParse({ status: "disabled" });
    expect(result.success).toBe(true);
  });

  it("rejects update with neither name nor status", () => {
    const result = usageKeyUpdateSchema.safeParse({});
    expect(result.success).toBe(false);
  });
});

describe("dashboardQuerySchema additional cases", () => {
  it("accepts a preset without from/to", () => {
    const result = dashboardQuerySchema.safeParse({ preset: "7d" });
    expect(result.success).toBe(true);
  });

  it("rejects custom preset without from and to", () => {
    const result = dashboardQuerySchema.safeParse({ preset: "custom" });
    expect(result.success).toBe(false);
  });

  it("accepts custom preset with valid from and to", () => {
    const result = dashboardQuerySchema.safeParse({
      preset: "custom",
      from: "2026-01-01",
      to: "2026-01-31",
    });
    expect(result.success).toBe(true);
  });
});

describe("usageSettingsSchema", () => {
  it("accepts a valid settings object", () => {
    const result = usageSettingsSchema.safeParse({
      schemaVersion: 2,
      projectMode: "raw",
      projectHashSalt: "some-salt-value",
      timezone: "UTC",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an invalid schemaVersion", () => {
    const result = usageSettingsSchema.safeParse({
      schemaVersion: 99,
      projectMode: "raw",
      projectHashSalt: "some-salt-value",
      timezone: "UTC",
    });
    expect(result.success).toBe(false);
  });
});

describe("dashboardQuerySchema wall-clock custom edges", () => {
  it("accepts datetime-local values without an offset", () => {
    const result = dashboardQuerySchema.safeParse({
      preset: "custom",
      from: "2026-03-26T10:00",
      to: "2026-03-26T18:00",
    });

    expect(result.success).toBe(true);
  });

  it("rejects dates outside the supported years", () => {
    for (const value of [
      "+275760-09-13T00:00:00.000Z",
      "9999-12-31",
      "1999-12-31",
    ]) {
      expect(
        dashboardQuerySchema.safeParse({
          preset: "custom",
          from: "2025-01-01",
          to: value,
        }).success,
      ).toBe(false);
    }
  });

  it("rejects an impossible wall-clock time", () => {
    const result = dashboardQuerySchema.safeParse({
      preset: "custom",
      from: "2026-03-26T25:00",
      to: "2026-03-26T18:00",
    });

    expect(result.success).toBe(false);
  });
});

describe("dashboardQuerySchema multi-select filters", () => {
  it("normalizes single and array filter values into deduplicated arrays", () => {
    const result = dashboardQuerySchema.safeParse({
      model: "gpt-5.4",
      source: ["snow-app", "codex", "snow"],
      projectKey: ["proj-a", "proj-a"],
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.model).toEqual(["gpt-5.4"]);
      expect(result.data.source).toEqual(["snow", "codex"]);
      expect(result.data.projectKey).toEqual(["proj-a"]);
    }
  });

  it("rejects empty filter strings and oversized arrays", () => {
    expect(dashboardQuerySchema.safeParse({ model: "" }).success).toBe(false);
    expect(dashboardQuerySchema.safeParse({ model: [] }).success).toBe(false);
    expect(
      dashboardQuerySchema.safeParse({
        model: Array.from(
          { length: DASHBOARD_MAX_FILTER_VALUES + 1 },
          (_, index) => `m-${index}`,
        ),
      }).success,
    ).toBe(false);
  });
});

describe("filterOptionsQuerySchema", () => {
  it("validates presets and custom ranges", () => {
    expect(filterOptionsQuerySchema.safeParse({ preset: "7d" }).success).toBe(
      true,
    );
    expect(
      filterOptionsQuerySchema.safeParse({ preset: "custom" }).success,
    ).toBe(false);
    expect(
      filterOptionsQuerySchema.safeParse({
        preset: "custom",
        from: "2026-03-01",
        to: "2026-03-07",
      }).success,
    ).toBe(true);
    expect(
      filterOptionsQuerySchema.safeParse({
        preset: "custom",
        from: "2026-03-08",
        to: "2026-03-07",
      }).success,
    ).toBe(false);
  });
});

describe("anti-tampering and strict date validation regressions", () => {
  it("rejects NUL bytes in all ingest string schemas and delete query", () => {
    expect(
      parseIngest({
        device: { deviceId: "device-\u00001234", hostname: "mac" },
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        device: { deviceId: "device-1234", hostname: "mac\u0000pro" },
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        buckets: [ingestBucket({ source: "cod\u0000ex" })],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        buckets: [ingestBucket({ model: "gpt\u0000-5" })],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        buckets: [ingestBucket({ projectKey: "proj\u0000a" })],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        buckets: [ingestBucket({ projectLabel: "Proj\u0000A" })],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        sessions: [ingestSession({ sessionHash: "hash\u00001" })],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        sessions: [ingestSession({ primaryModel: "gpt\u0000-5" })],
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        sessions: [
          ingestSession({
            modelUsages: [
              {
                model: "gpt\u0000-5",
                inputTokens: 1,
                outputTokens: 0,
                reasoningTokens: 0,
                cachedTokens: 0,
                totalTokens: 1,
              },
            ],
          }),
        ],
      }).success,
    ).toBe(false);
    expect(
      usageDeleteQuerySchema.safeParse({ deviceId: "device-\u00001234" })
        .success,
    ).toBe(false);
  });

  it("aligns trimmed deviceId validation across POST and DELETE and requires trimmed non-empty hostname", () => {
    expect(
      parseIngest({
        device: { deviceId: "        ", hostname: "macbook-pro" },
      }).success,
    ).toBe(false);
    expect(
      parseIngest({
        device: { deviceId: "device-1234", hostname: "   " },
      }).success,
    ).toBe(false);
    expect(
      usageDeleteQuerySchema.safeParse({ deviceId: "d".repeat(129) }).success,
    ).toBe(false);

    const postParsed = parseIngest({
      device: { deviceId: "  device-1234  ", hostname: "  macbook-pro  " },
    });
    const deleteParsed = usageDeleteQuerySchema.safeParse({
      deviceId: "  device-1234  ",
    });

    expect(postParsed.success).toBe(true);
    expect(deleteParsed.success).toBe(true);
    if (postParsed.success && deleteParsed.success) {
      expect(postParsed.data.device.deviceId).toBe("device-1234");
      expect(postParsed.data.device.hostname).toBe("macbook-pro");
      expect(deleteParsed.data.deviceId).toBe("device-1234");
    }
  });

  it("trims model names and defaults empty/whitespace models to unknown", () => {
    const parsed = parseIngest({
      buckets: [
        ingestBucket({ model: "" }),
        ingestBucket({ model: "   " }),
        ingestBucket({ model: "  gpt-5.4  " }),
      ],
      sessions: [
        ingestSession({
          modelUsages: [
            {
              model: "   ",
              inputTokens: 10,
              outputTokens: 5,
              reasoningTokens: 0,
              cachedTokens: 0,
              totalTokens: 15,
            },
          ],
        }),
      ],
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.buckets.map((bucket) => bucket.model)).toEqual([
        "unknown",
        "unknown",
        "gpt-5.4",
      ]);
      expect(parsed.data.sessions[0]?.modelUsages?.[0]?.model).toBe("unknown");
    }
  });

  it("rejects summed modelUsages exceeding INGEST_MAX_SESSION_TOKEN_COUNT", () => {
    const result = parseIngest({
      sessions: [
        ingestSession({
          modelUsages: [
            {
              model: "gpt-5.4",
              inputTokens: INGEST_MAX_SESSION_TOKEN_COUNT,
              outputTokens: 0,
              reasoningTokens: 0,
              cachedTokens: 0,
              totalTokens: INGEST_MAX_SESSION_TOKEN_COUNT,
            },
            {
              model: "claude-opus-4-6",
              inputTokens: 1,
              outputTokens: 0,
              reasoningTokens: 0,
              cachedTokens: 0,
              totalTokens: 1,
            },
          ],
        }),
      ],
    });

    expect(result.success).toBe(false);
  });

  it("accepts >2^31 cached-read sessions while rejecting runaway values", () => {
    const cachedTokens = 2_675_655_780;
    const totalTokens = 2_698_204_863;
    const valid = parseIngest({
      sessions: [
        ingestSession({
          modelUsages: [
            {
              model: "gpt-6-luna",
              inputTokens: 3_426_833,
              outputTokens: 19_015_347,
              reasoningTokens: 0,
              cachedTokens,
              cacheCreationTokens: 106_903,
              totalTokens,
            },
          ],
          inputTokens: 3_426_833,
          outputTokens: 19_015_347,
          reasoningTokens: 0,
          cachedTokens,
          cacheCreationTokens: 106_903,
          totalTokens,
        }),
      ],
    });

    expect(valid.success).toBe(true);

    const runaway = parseIngest({
      sessions: [
        ingestSession({
          cachedTokens: 1_700_000_000_000_000,
          totalTokens: 1_700_000_000_000_000,
        }),
      ],
    });

    expect(runaway.success).toBe(false);
  });

  it("rejects calendar rollovers, free-form dates, and inverted custom ranges", () => {
    for (const invalidDate of [
      "2026-02-30",
      "2026-02-29",
      "2026-04-31",
      "2026-02-30T10:00",
      "2026-02-30T10:00:00.000Z",
      "March 26, 2026",
      "2026-03-26 10:00",
    ]) {
      expect(
        dashboardQuerySchema.safeParse({
          preset: "custom",
          from: invalidDate,
          to: "2026-03-27",
        }).success,
      ).toBe(false);
    }

    // Leap day and datetime-local with optional fractional seconds are valid.
    expect(
      dashboardQuerySchema.safeParse({
        preset: "custom",
        from: "2024-02-29",
        to: "2024-03-01",
      }).success,
    ).toBe(true);
    expect(
      dashboardQuerySchema.safeParse({
        preset: "custom",
        from: "2026-03-26T10:00:00.250",
        to: "2026-03-26T18:00:00.500",
      }).success,
    ).toBe(true);

    // Inverted custom ranges across date-only, datetime-local, and ISO instants.
    for (const [from, to] of [
      ["2026-03-28", "2026-03-27"],
      ["2026-03-26T18:00", "2026-03-26T10:00"],
      ["2026-03-26T10:00", "2026-03-26T10:00"],
      ["2026-03-27T00:00:00.000Z", "2026-03-26T23:59:59.999Z"],
    ]) {
      expect(
        dashboardQuerySchema.safeParse({ preset: "custom", from, to }).success,
      ).toBe(false);
    }
  });
});
