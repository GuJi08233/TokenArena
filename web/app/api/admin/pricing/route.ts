import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdminApiSession } from "@/lib/admin-auth";
import { invalidateLeaderboardSnapshots } from "@/lib/leaderboard/aggregates";
import {
  deleteModelPricingCacheEntry,
  listModelPricingCacheEntries,
  upsertModelPricingCacheEntry,
} from "@/lib/pricing/model-price-table";
import { prisma } from "@/lib/prisma";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const optionalRateSchema = z.number().finite().min(0).max(10_000).optional();

const putPricingEntrySchema = z.object({
  rawModel: z.string().trim().min(1).max(200),
  status: z.enum(["matched", "unmatched"]),
  providerId: z.string().trim().max(100).optional().nullable(),
  providerName: z.string().trim().max(120).optional().nullable(),
  matchedModelId: z.string().trim().max(200).optional().nullable(),
  matchedModelName: z.string().trim().max(200).optional().nullable(),
  inputCost: optionalRateSchema,
  outputCost: optionalRateSchema,
  reasoningCost: optionalRateSchema,
  cacheReadCost: optionalRateSchema,
  cacheWriteCost: optionalRateSchema,
});

export async function GET(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const rawStatus = url.searchParams.get("status");
  const status =
    rawStatus === "matched" || rawStatus === "unmatched"
      ? rawStatus
      : undefined;
  const query = url.searchParams.get("q") ?? undefined;

  const data = await listModelPricingCacheEntries({ status, query });
  return NextResponse.json(data, { headers: NO_STORE_HEADERS });
}

export async function PUT(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { error: "INVALID_JSON" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const parsed = putPricingEntrySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "INVALID_PAYLOAD", issues: parsed.error.flatten() },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const value = parsed.data;
  const cost =
    value.status === "matched"
      ? {
          ...(value.inputCost !== undefined ? { input: value.inputCost } : {}),
          ...(value.outputCost !== undefined
            ? { output: value.outputCost }
            : {}),
          ...(value.reasoningCost !== undefined
            ? { reasoning: value.reasoningCost }
            : {}),
          ...(value.cacheReadCost !== undefined
            ? { cache_read: value.cacheReadCost }
            : {}),
          ...(value.cacheWriteCost !== undefined
            ? { cache_write: value.cacheWriteCost }
            : {}),
        }
      : null;

  if (value.status === "matched" && (!cost || Object.keys(cost).length === 0)) {
    return NextResponse.json(
      {
        error: "INVALID_PAYLOAD",
        message: "At least one token rate is required when status is matched.",
      },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const entry = await upsertModelPricingCacheEntry({
    rawModel: value.rawModel,
    status: value.status,
    source: "manual",
    providerId: value.providerId || null,
    providerName: value.providerName || null,
    matchedModelId: value.matchedModelId || value.rawModel,
    matchedModelName:
      value.matchedModelName || value.matchedModelId || value.rawModel,
    cost,
    confidence: 1,
    expiresAt: null,
  });

  try {
    await invalidateLeaderboardSnapshots(prisma, { dates: [new Date()] });
  } catch {
    // Best-effort snapshot invalidation.
  }

  return NextResponse.json({ entry }, { headers: NO_STORE_HEADERS });
}

export async function DELETE(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const rawModel = url.searchParams.get("rawModel")?.trim() ?? "";
  if (!rawModel) {
    return NextResponse.json(
      { error: "MISSING_RAW_MODEL" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const deleted = await deleteModelPricingCacheEntry(rawModel);
  if (deleted) {
    try {
      await invalidateLeaderboardSnapshots(prisma, { dates: [new Date()] });
    } catch {
      // Best-effort snapshot invalidation.
    }
  }

  return NextResponse.json({ deleted }, { headers: NO_STORE_HEADERS });
}
