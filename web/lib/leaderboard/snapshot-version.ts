import { prisma } from "@/lib/prisma";
import { Prisma } from "../../generated/prisma/client";

// 聚合前无锁读取。写回时按相同顺序先锁住版本行，再触碰快照；
// 隔离事务要么已提交、版本不同，要么等发布结束再使快照失效。
export async function readSnapshotVersion(tx?: Prisma.TransactionClient) {
  const db = tx ?? prisma;
  const [row] = await db.$queryRaw<{ revision: bigint }[]>(Prisma.sql`
    SELECT revision FROM "leaderboard_snapshot_version" WHERE id = 1
    ${tx ? Prisma.sql`FOR SHARE` : Prisma.empty}
  `);
  if (row) return row.revision;

  // 仅用 schema 初始化的开发库可能未执行迁移中的种子 INSERT。
  await db.$executeRaw`
    INSERT INTO "leaderboard_snapshot_version" (id) VALUES (1) ON CONFLICT DO NOTHING
  `;
  return (
    await db.leaderboardSnapshotVersion.findUniqueOrThrow({ where: { id: 1 } })
  ).revision;
}
