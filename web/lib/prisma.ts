import "server-only";

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error(
    "Missing required environment variable: DATABASE_URL. Add it to web/.env.",
  );
}

const DEFAULT_DB_POOL_MAX = 10;
const MIN_DB_POOL_MAX = 1;
const MAX_DB_POOL_MAX = 100;
const DEFAULT_DB_STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_DB_LOCK_TIMEOUT_MS = 10_000;

function parseDbPoolMax(value: string | undefined): number {
  const trimmed = value?.trim();
  if (!trimmed) {
    return DEFAULT_DB_POOL_MAX;
  }

  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < MIN_DB_POOL_MAX) {
    return DEFAULT_DB_POOL_MAX;
  }

  return Math.min(parsed, MAX_DB_POOL_MAX);
}

const globalForPrisma = globalThis as typeof globalThis & {
  prisma?: PrismaClient;
};

function createPrismaClient() {
  const adapter = new PrismaPg({
    connectionString,
    max: parseDbPoolMax(process.env.DB_POOL_MAX),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: DEFAULT_DB_STATEMENT_TIMEOUT_MS,
    lock_timeout: DEFAULT_DB_LOCK_TIMEOUT_MS,
  });
  return new PrismaClient({ adapter });
}

const prisma = globalForPrisma.prisma ?? createPrismaClient();
globalForPrisma.prisma = prisma;

export { prisma };
