-- AlterTable
ALTER TABLE "usage_anomaly_review" ADD COLUMN "archivedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "usage_anomaly_review_archivedAt_status_createdAt_idx" ON "usage_anomaly_review"("archivedAt", "status", "createdAt" DESC);
