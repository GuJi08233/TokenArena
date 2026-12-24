import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  findUsageApiKeyByRaw: vi.fn(),
  ingestUsagePayload: vi.fn(),
  deleteUsageDeviceSnapshot: vi.fn(),
  synchronizeAchievementsInBackground: vi.fn(),
  evaluateIngestAnomalyInBackground: vi.fn(),
  resolveIngestModelsInBackground: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: mocks.after,
}));

vi.mock("@/lib/achievements/queries", () => ({
  synchronizeAchievementsInBackground:
    mocks.synchronizeAchievementsInBackground,
}));

vi.mock("@/lib/moderation/anomaly-triage", () => ({
  evaluateIngestAnomalyInBackground: mocks.evaluateIngestAnomalyInBackground,
}));

vi.mock("@/lib/pricing/jev-resolver", () => ({
  resolveIngestModelsInBackground: mocks.resolveIngestModelsInBackground,
}));

vi.mock("@/lib/usage/api-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/usage/api-keys")>();
  return {
    ...actual,
    findUsageApiKeyByRaw: mocks.findUsageApiKeyByRaw,
  };
});

vi.mock("@/lib/usage/ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/usage/ingest")>();
  return {
    ...actual,
    ingestUsagePayload: mocks.ingestUsagePayload,
    deleteUsageDeviceSnapshot: mocks.deleteUsageDeviceSnapshot,
  };
});

import { DELETE, POST } from "@/app/api/usage/ingest/route";
import {
  INGEST_DELETE_RATE_LIMIT,
  INGEST_POST_RATE_LIMIT,
  resetRateLimiters,
} from "@/lib/rate-limit";
import { INGEST_MAX_PAYLOAD_BYTES } from "@/lib/usage/contracts";
import { UsageDeviceLimitError } from "@/lib/usage/ingest";
import {
  INGEST_OVERLOADED_RETRY_AFTER_SECONDS,
  ingestConcurrencyGate,
  resetIngestConcurrencyGate,
} from "@/lib/usage/ingest-concurrency";

function ingestRequest(body: Record<string, unknown>) {
  return new Request("https://example.com/api/usage/ingest", {
    method: "POST",
    headers: {
      authorization: "Bearer token",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      schemaVersion: 2,
      device: {
        deviceId: "device-1234",
        hostname: "workstation",
      },
      buckets: [],
      sessions: [],
      ...body,
    }),
  });
}

function deleteRequest() {
  return new Request(
    "https://example.com/api/usage/ingest?deviceId=device-1234",
    {
      method: "DELETE",
      headers: { authorization: "Bearer token" },
    },
  );
}

async function runScheduledWork() {
  await Promise.all(mocks.after.mock.calls.map(([callback]) => callback()));
}

const AFFECTED_DATE = new Date("2026-04-01T00:00:00.000Z");

describe("usage ingest route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimiters();
    resetIngestConcurrencyGate();
    mocks.findUsageApiKeyByRaw.mockResolvedValue({
      id: "key-1",
      userId: "user-1",
    });
    mocks.ingestUsagePayload.mockResolvedValue({
      ok: true,
      bucketCount: 0,
      sessionCount: 0,
      deviceId: "device-1234",
      affectedDates: [AFFECTED_DATE],
    });
    mocks.synchronizeAchievementsInBackground.mockResolvedValue(undefined);
    mocks.evaluateIngestAnomalyInBackground.mockResolvedValue(undefined);
  });

  it("rejects a declared body larger than the ingest limit", async () => {
    const response = await POST(
      new Request("https://example.com/api/usage/ingest", {
        method: "POST",
        headers: {
          authorization: "Bearer token",
          "content-length": String(INGEST_MAX_PAYLOAD_BYTES + 1),
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: "PAYLOAD_TOO_LARGE",
      maxBytes: INGEST_MAX_PAYLOAD_BYTES,
    });
    expect(mocks.ingestUsagePayload).not.toHaveBeenCalled();
  });

  it("parses a bounded payload and preserves legacy achievement sync", async () => {
    const response = await POST(ingestRequest({}));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      bucketCount: 0,
      sessionCount: 0,
      deviceId: "device-1234",
    });
    expect(mocks.ingestUsagePayload).toHaveBeenCalledWith({
      userId: "user-1",
      apiKeyId: "key-1",
      payload: {
        schemaVersion: 2,
        device: {
          deviceId: "device-1234",
          hostname: "workstation",
        },
        buckets: [],
        sessions: [],
        syncAchievements: true,
      },
    });
    expect(mocks.after).toHaveBeenCalledOnce();
  });

  it("answers before the award pass runs", async () => {
    const response = await POST(ingestRequest({ syncAchievements: true }));

    // The pass is only scheduled: a timeout there used to turn a committed
    // upload into a 500, and the CLI then re-sent the batch.
    expect(response.status).toBe(200);
    expect(mocks.synchronizeAchievementsInBackground).not.toHaveBeenCalled();

    await runScheduledWork();
    expect(mocks.synchronizeAchievementsInBackground).toHaveBeenCalledWith(
      "user-1",
      "ingest",
    );
  });

  it("schedules nothing for an intermediate batch", async () => {
    const response = await POST(ingestRequest({ syncAchievements: false }));

    expect(response.status).toBe(200);
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("schedules background anomaly triage when buckets are present", async () => {
    const bucket = {
      source: "codex",
      model: "gpt-5",
      projectKey: "proj-1",
      projectLabel: "proj-1",
      bucketStart: "2026-04-01T10:00:00.000Z",
      inputTokens: 1000,
      outputTokens: 500,
      reasoningTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 1500,
    };

    const response = await POST(
      ingestRequest({ syncAchievements: false, buckets: [bucket] }),
    );

    expect(response.status).toBe(200);
    expect(mocks.after).toHaveBeenCalledOnce();
    expect(mocks.evaluateIngestAnomalyInBackground).not.toHaveBeenCalled();

    await runScheduledWork();
    expect(mocks.evaluateIngestAnomalyInBackground).toHaveBeenCalledWith(
      "user-1",
      expect.objectContaining({
        buckets: [expect.objectContaining({ source: "codex", model: "gpt-5" })],
      }),
    );
    expect(mocks.resolveIngestModelsInBackground).toHaveBeenCalledWith(
      expect.objectContaining({
        buckets: [expect.objectContaining({ source: "codex", model: "gpt-5" })],
      }),
    );
  });

  it("skips achievement sync when no leaderboard-eligible dates were affected", async () => {
    mocks.ingestUsagePayload.mockResolvedValue({
      ok: true,
      bucketCount: 2,
      sessionCount: 0,
      deviceId: "device-1234",
      affectedDates: [],
    });

    const response = await POST(ingestRequest({ syncAchievements: true }));

    expect(response.status).toBe(200);
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("returns 409 when a user exceeds the per-account device limit", async () => {
    mocks.ingestUsagePayload.mockRejectedValue(new UsageDeviceLimitError(50));

    const response = await POST(ingestRequest({}));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "DEVICE_LIMIT_REACHED",
      maxDevices: 50,
    });
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("schedules an award pass after deleting a device's usage", async () => {
    mocks.deleteUsageDeviceSnapshot.mockResolvedValue({
      deletedBuckets: 3,
      deletedSessions: 0,
      affectedDates: [AFFECTED_DATE],
    });

    const response = await DELETE(deleteRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      deletedBuckets: 3,
      deletedSessions: 0,
    });
    await runScheduledWork();
    expect(mocks.synchronizeAchievementsInBackground).toHaveBeenCalledWith(
      "user-1",
      "ingest",
    );
  });

  it("schedules nothing when a delete removed nothing or affected no dates", async () => {
    mocks.deleteUsageDeviceSnapshot.mockResolvedValue({
      deletedBuckets: 0,
      deletedSessions: 0,
      affectedDates: [],
    });

    const response = await DELETE(deleteRequest());

    expect(response.status).toBe(200);
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("requires strict Bearer authorization headers", async () => {
    const responses = await Promise.all(
      [
        "ta_raw_key_without_scheme",
        "Basic dXNlcjpwYXNz",
        "Bearer ",
        "Bearer two tokens",
      ].map((authorization) =>
        POST(
          new Request("https://example.com/api/usage/ingest", {
            method: "POST",
            headers: {
              authorization,
              "content-type": "application/json",
            },
            body: "{}",
          }),
        ),
      ),
    );

    for (const response of responses) {
      expect(response.status).toBe(401);
    }

    expect(mocks.findUsageApiKeyByRaw).not.toHaveBeenCalled();
  });

  it("rate limits excessive POST ingest requests with 429 and Retry-After", async () => {
    const allowedResponses = await Promise.all(
      Array.from({ length: INGEST_POST_RATE_LIMIT.limit }, () =>
        POST(ingestRequest({ syncAchievements: false })),
      ),
    );
    for (const res of allowedResponses) {
      expect(res.status).toBe(200);
    }

    const blocked = await POST(ingestRequest({ syncAchievements: false }));

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(
      1,
    );
    await expect(blocked.json()).resolves.toMatchObject({
      error: "RATE_LIMITED",
    });
  });

  it("rate limits excessive DELETE ingest requests with 429 and Retry-After", async () => {
    mocks.deleteUsageDeviceSnapshot.mockResolvedValue({
      deletedBuckets: 0,
      deletedSessions: 0,
      affectedDates: [],
    });

    const allowedResponses = await Promise.all(
      Array.from({ length: INGEST_DELETE_RATE_LIMIT.limit }, () =>
        DELETE(deleteRequest()),
      ),
    );
    for (const res of allowedResponses) {
      expect(res.status).toBe(200);
    }

    const blocked = await DELETE(deleteRequest());

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(
      1,
    );
    await expect(blocked.json()).resolves.toMatchObject({
      error: "RATE_LIMITED",
    });
  });

  it("returns 503 with Retry-After when the ingest concurrency gate is overloaded", async () => {
    const acquireSpy = vi
      .spyOn(ingestConcurrencyGate, "acquire")
      .mockResolvedValueOnce({ acquired: false, reason: "overloaded" });

    try {
      const response = await POST(ingestRequest({ syncAchievements: false }));

      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe(
        String(INGEST_OVERLOADED_RETRY_AFTER_SECONDS),
      );
      await expect(response.json()).resolves.toEqual({
        error: "INGEST_OVERLOADED",
        retryAfterSeconds: INGEST_OVERLOADED_RETRY_AFTER_SECONDS,
      });
      expect(mocks.ingestUsagePayload).not.toHaveBeenCalled();
    } finally {
      acquireSpy.mockRestore();
    }
  });
});
