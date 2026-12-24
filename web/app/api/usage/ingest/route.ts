import { after, NextResponse } from "next/server";

import { synchronizeAchievementsInBackground } from "@/lib/achievements/queries";
import { readJsonBody } from "@/lib/json-body";
import { evaluateIngestAnomalyInBackground } from "@/lib/moderation/anomaly-triage";
import { resolveIngestModelsInBackground } from "@/lib/pricing/jev-resolver";
import {
  createRateLimitResponse,
  ingestDeleteRateLimiter,
  ingestPostRateLimiter,
} from "@/lib/rate-limit";
import { extractBearerToken, findUsageApiKeyByRaw } from "@/lib/usage/api-keys";
import {
  INGEST_MAX_PAYLOAD_BYTES,
  ingestRequestSchema,
  usageDeleteQuerySchema,
} from "@/lib/usage/contracts";
import {
  deleteUsageDeviceSnapshot,
  ingestUsagePayload,
  UsageDeviceLimitError,
} from "@/lib/usage/ingest";
import {
  INGEST_OVERLOADED_RETRY_AFTER_SECONDS,
  ingestConcurrencyGate,
} from "@/lib/usage/ingest-concurrency";

async function getAuthenticatedApiKey(request: Request) {
  const rawKey = extractBearerToken(request);

  if (!rawKey) {
    return null;
  }

  return findUsageApiKeyByRaw(rawKey);
}

export async function POST(request: Request) {
  const apiKey = await getAuthenticatedApiKey(request);

  if (!apiKey) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  const rateLimit = ingestPostRateLimiter.check(apiKey.userId);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  const slot = await ingestConcurrencyGate.acquire(
    apiKey.userId,
    request.signal,
  );
  if (!slot.acquired) {
    if (slot.reason === "aborted") {
      return NextResponse.json(
        { error: "REQUEST_ABORTED" },
        { status: 499, headers: { "Cache-Control": "no-store" } },
      );
    }

    return NextResponse.json(
      {
        error: "INGEST_OVERLOADED",
        retryAfterSeconds: INGEST_OVERLOADED_RETRY_AFTER_SECONDS,
      },
      {
        status: 503,
        headers: {
          "Retry-After": String(INGEST_OVERLOADED_RETRY_AFTER_SECONDS),
          "Cache-Control": "no-store",
        },
      },
    );
  }

  let parsedData: ReturnType<typeof ingestRequestSchema.parse>;
  let result: Awaited<ReturnType<typeof ingestUsagePayload>>;
  try {
    const body = await readJsonBody(request, INGEST_MAX_PAYLOAD_BYTES);
    if (body.tooLarge) {
      return NextResponse.json(
        {
          error: "PAYLOAD_TOO_LARGE",
          maxBytes: INGEST_MAX_PAYLOAD_BYTES,
        },
        { status: 413 },
      );
    }

    const parsed = ingestRequestSchema.safeParse(body.value);

    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "INVALID_PAYLOAD",
          issues: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    parsedData = parsed.data;
    try {
      result = await ingestUsagePayload({
        userId: apiKey.userId,
        apiKeyId: apiKey.id,
        payload: parsedData,
      });
    } catch (error) {
      if (error instanceof UsageDeviceLimitError) {
        return NextResponse.json(
          {
            error: "DEVICE_LIMIT_REACHED",
            maxDevices: error.limit,
          },
          { status: 409 },
        );
      }

      throw error;
    }
  } finally {
    slot.release();
  }

  const { affectedDates, ...responseBody } = result;

  // The upload has committed; the award pass behind it runs after the
  // response, so its failure cannot make the CLI re-send the batch.
  if (parsedData.syncAchievements && affectedDates.length > 0) {
    after(() => synchronizeAchievementsInBackground(apiKey.userId, "ingest"));
  }

  if (parsedData.buckets.length > 0 || parsedData.sessions.length > 0) {
    after(async () => {
      const tasks: Promise<unknown>[] = [
        resolveIngestModelsInBackground(parsedData),
      ];
      if (parsedData.buckets.length > 0) {
        tasks.push(
          evaluateIngestAnomalyInBackground(apiKey.userId, parsedData),
        );
      }
      await Promise.allSettled(tasks);
    });
  }

  return NextResponse.json(responseBody);
}

export async function DELETE(request: Request) {
  const apiKey = await getAuthenticatedApiKey(request);

  if (!apiKey) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  const rateLimit = ingestDeleteRateLimiter.check(apiKey.userId);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  const url = new URL(request.url);
  const parsed = usageDeleteQuerySchema.safeParse({
    deviceId: url.searchParams.get("deviceId") ?? undefined,
  });

  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "INVALID_QUERY",
        issues: parsed.error.flatten(),
      },
      { status: 400 },
    );
  }

  const { affectedDates, ...responseBody } = await deleteUsageDeviceSnapshot({
    userId: apiKey.userId,
    deviceId: parsed.data.deviceId,
  });

  if (
    (responseBody.deletedBuckets > 0 || responseBody.deletedSessions > 0) &&
    affectedDates.length > 0
  ) {
    after(() => synchronizeAchievementsInBackground(apiKey.userId, "ingest"));
  }

  return NextResponse.json(responseBody);
}
