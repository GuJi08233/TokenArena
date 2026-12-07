-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('user', 'admin');

-- CreateEnum
CREATE TYPE "UsageAnomalyReviewStatus" AS ENUM ('shadow', 'pending_review', 'quarantined', 'approved');

-- AlterTable
ALTER TABLE "user" ADD COLUMN "role" "UserRole" NOT NULL DEFAULT 'user';

-- CreateTable
CREATE TABLE "system_setting" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "isSecret" BOOLEAN NOT NULL DEFAULT false,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "system_setting_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "usage_anomaly_review" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "source" TEXT,
    "windowStart" TIMESTAMP(3),
    "windowEnd" TIMESTAMP(3),
    "triggeredReason" TEXT NOT NULL,
    "status" "UsageAnomalyReviewStatus" NOT NULL DEFAULT 'shadow',
    "consensusVerdict" TEXT NOT NULL,
    "maxQuarantineProb" DOUBLE PRECISION NOT NULL,
    "votesQuarantine" INTEGER NOT NULL,
    "modelCount" INTEGER NOT NULL,
    "featuresJson" JSONB NOT NULL,
    "providerResultsJson" JSONB NOT NULL,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "usage_anomaly_review_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "leaderboard_exclusion" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "source" TEXT,
    "windowStart" TIMESTAMP(3),
    "windowEnd" TIMESTAMP(3),
    "reason" TEXT NOT NULL,
    "reviewId" TEXT,
    "createdById" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "leaderboard_exclusion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "usage_anomaly_review_status_createdAt_idx" ON "usage_anomaly_review"("status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "usage_anomaly_review_userId_createdAt_idx" ON "usage_anomaly_review"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "leaderboard_exclusion_userId_active_idx" ON "leaderboard_exclusion"("userId", "active");

-- CreateIndex
CREATE INDEX "leaderboard_exclusion_active_idx" ON "leaderboard_exclusion"("active");

-- AddForeignKey
ALTER TABLE "usage_anomaly_review" ADD CONSTRAINT "usage_anomaly_review_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "leaderboard_exclusion" ADD CONSTRAINT "leaderboard_exclusion_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
