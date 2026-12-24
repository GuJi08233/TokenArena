-- 首次重建时可能还没有快照行，使用独立的单行版本保护所有榜单。
CREATE TABLE "leaderboard_snapshot_version" (
    "id" INTEGER NOT NULL,
    "revision" BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT "leaderboard_snapshot_version_pkey" PRIMARY KEY ("id")
);

INSERT INTO "leaderboard_snapshot_version" ("id") VALUES (1);
