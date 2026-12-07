import { createHash, randomBytes } from "node:crypto";
import { ADVISORY_LOCK_NAMESPACE, lockAdvisoryKeys } from "@/lib/advisory-lock";
import { prisma } from "@/lib/prisma";
import { getTransactionTimeoutMs } from "@/lib/transaction-timeout";
import type { UsageApiKeyStatus } from "./types";

/** Maximum active API keys allowed per account. */
export const MAX_ACTIVE_USAGE_API_KEYS = 20;

const BEARER_AUTH_HEADER_PATTERN = /^Bearer\s+(\S+)$/i;

const USAGE_API_KEY_PUBLIC_SELECT = {
  id: true,
  userId: true,
  name: true,
  prefix: true,
  status: true,
  lastUsedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

type UsageApiKeyCountClient = Pick<typeof prisma, "usageApiKey">;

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

async function assertBelowActiveKeyLimit(
  db: UsageApiKeyCountClient,
  userId: string,
) {
  const activeCount = await db.usageApiKey.count({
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
  const nextKey = generateUsageApiKey();
  const apiKey = await prisma.$transaction(
    async (tx) => {
      await lockAdvisoryKeys(tx, ADVISORY_LOCK_NAMESPACE.usageApiKey, [userId]);
      await assertBelowActiveKeyLimit(tx, userId);

      return tx.usageApiKey.create({
        data: {
          userId,
          name: name.trim(),
          prefix: nextKey.prefix,
          keyHash: nextKey.keyHash,
        },
        select: USAGE_API_KEY_PUBLIC_SELECT,
      });
    },
    { timeout: getTransactionTimeoutMs() },
  );

  return {
    rawKey: nextKey.raw,
    apiKey,
  };
}

export async function listUsageApiKeys(userId: string) {
  return prisma.usageApiKey.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: USAGE_API_KEY_PUBLIC_SELECT,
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
  return prisma.$transaction(
    async (tx) => {
      await lockAdvisoryKeys(tx, ADVISORY_LOCK_NAMESPACE.usageApiKey, [userId]);

      const existing = await tx.usageApiKey.findFirst({
        where: { id, userId },
        select: { id: true, status: true },
      });

      if (!existing) {
        return null;
      }

      if (input.status === "active" && existing.status !== "active") {
        await assertBelowActiveKeyLimit(tx, userId);
      }

      const updated = await tx.usageApiKey.updateMany({
        where: { id, userId },
        data: {
          name: input.name?.trim(),
          status: input.status,
        },
      });

      if (updated.count === 0) {
        return null;
      }

      return tx.usageApiKey.findFirst({
        where: { id, userId },
        select: USAGE_API_KEY_PUBLIC_SELECT,
      });
    },
    { timeout: getTransactionTimeoutMs() },
  );
}

export async function deleteUsageApiKey(userId: string, id: string) {
  const deleted = await prisma.usageApiKey.deleteMany({
    where: { id, userId },
  });

  return deleted.count > 0;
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

  if (!apiKey || apiKey.status !== "active") {
    return null;
  }

  return apiKey;
}
