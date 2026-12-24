import { ADVISORY_LOCK_NAMESPACE, lockAdvisoryKeys } from "@/lib/advisory-lock";
import { prisma } from "@/lib/prisma";
import { getTransactionTimeoutMs } from "@/lib/transaction-timeout";
import type { Prisma } from "../../generated/prisma/client";

// 上传、删除和审核都按绝对值重算同一份日统计，必须先取得同一把用户锁。
export function withUsageWrite<T>(
  userId: string,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return prisma.$transaction(
    async (tx) => {
      await lockAdvisoryKeys(tx, ADVISORY_LOCK_NAMESPACE.usageWrite, [userId]);
      return work(tx);
    },
    { timeout: getTransactionTimeoutMs() },
  );
}
