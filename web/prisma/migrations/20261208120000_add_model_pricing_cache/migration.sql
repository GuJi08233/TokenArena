-- CreateEnum
CREATE TYPE "ModelPricingResolutionStatus" AS ENUM ('matched', 'unmatched');

-- CreateEnum
CREATE TYPE "ModelPricingResolutionSource" AS ENUM ('catalog', 'jev', 'manual');

-- CreateTable
CREATE TABLE "model_pricing_cache" (
    "rawModel" TEXT NOT NULL,
    "status" "ModelPricingResolutionStatus" NOT NULL,
    "source" "ModelPricingResolutionSource" NOT NULL,
    "providerId" TEXT,
    "providerName" TEXT,
    "matchedModelId" TEXT,
    "matchedModelName" TEXT,
    "inputCost" DOUBLE PRECISION,
    "outputCost" DOUBLE PRECISION,
    "reasoningCost" DOUBLE PRECISION,
    "cacheReadCost" DOUBLE PRECISION,
    "cacheWriteCost" DOUBLE PRECISION,
    "confidence" DOUBLE PRECISION,
    "resolvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "model_pricing_cache_pkey" PRIMARY KEY ("rawModel")
);

-- CreateIndex
CREATE INDEX "model_pricing_cache_status_expiresAt_idx" ON "model_pricing_cache"("status", "expiresAt");
