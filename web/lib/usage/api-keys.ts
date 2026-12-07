import { createHash, randomBytes } from "node:crypto";
import { prisma } from "@/lib/prisma";
import type { UsageApiKeyStatus } from "./types";

/** Maximum active API keys allowed per account. */
export const MAX_ACTIVE_USAGE_API_KEYS = 20;

const BEARER_AUTH_HEADER_PATTERN = /^Bearer\s+(\S+)$/i;

export class UsageApiKeyLimitError extends Error {
  readonly limit: number;

  constructor(limit = MAX_ACTIVE_USAGE_API_KEYS) {
    super(`Maximum of ${limit} active API keys reached.`);
    this.name = "UsageApiKeyLimitError";
    this.limit = limit;
  }
}

/** Extract a strict `Authorization: Bearer <token>` header value. */
export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization")?.trim();

  if (!header) {
    return null;
  }

  const match = BEARER_AUTH_HEADER_PATTERN.exec(header);

  return match?.[1] ?? null;
}

export function hashUsageApiKey(raw: string) {
  return createHash("sha256").update(raw).digest("hex");
}

export function splitApiKeyPrefix(raw: string) {
  return raw.slice(0, 11);
}

export function generateUsageApiKey() {
  const raw = `ta_${randomBytes(24).toString("hex")}`;

  return {
    raw,
    prefix: splitApiKeyPrefix(raw),
    keyHash: hashUsageApiKey(raw),
  };
}

async function assertBelowActiveKeyLimit(userId: string) {
  const activeCount = await prisma.usageApiKey.count({
    where: {
      userId,
      status: "active",
    },
  });

  if (activeCount >= MAX_ACTIVE_USAGE_API_KEYS) {
    throw new UsageApiKeyLimitError(MAX_ACTIVE_USAGE_API_KEYS);
  }
}

export async function createUsageApiKey(userId: string, name: string) {
  await assertBelowActiveKeyLimit(userId);

  const nextKey = generateUsageApiKey();
  const apiKey = await prisma.usageApiKey.create({
    data: {
      userId,
      name: name.trim(),
      prefix: nextKey.prefix,
      keyHash: nextKey.keyHash,
    },
  });

  return {
    rawKey: nextKey.raw,
    apiKey,
  };
}

export async function listUsageApiKeys(userId: string) {
  return prisma.usageApiKey.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
  });
}

export async function updateUsageApiKey(
  userId: string,
  id: string,
  input: {
    name?: string;
    status?: UsageApiKeyStatus;
  },
) {
  const existing = await prisma.usageApiKey.findFirst({
    where: { id, userId },
  });

  if (!existing) {
    return null;
  }

  if (input.status === "active" && existing.status !== "active") {
    await assertBelowActiveKeyLimit(userId);
  }

  return prisma.usageApiKey.update({
    where: { id },
    data: {
      name: input.name?.trim(),
      status: input.status,
    },
  });
}

export async function deleteUsageApiKey(userId: string, id: string) {
  const existing = await prisma.usageApiKey.findFirst({
    where: { id, userId },
  });

  if (!existing) {
    return false;
  }

  await prisma.usageApiKey.delete({
    where: { id },
  });

  return true;
}

export async function findUsageApiKeyByRaw(rawKey: string) {
  if (!rawKey.startsWith("ta_")) {
    return null;
  }

  const apiKey = await prisma.usageApiKey.findUnique({
    where: {
      keyHash: hashUsageApiKey(rawKey),
    },
  });

  if (!apiKey || apiKey.status === "disabled") {
    return null;
  }

  return apiKey;
}
