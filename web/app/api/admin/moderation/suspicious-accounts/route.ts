import { NextResponse } from "next/server";
import { requireAdminApiSession } from "@/lib/admin-auth";
import {
  listSuspiciousAccounts,
  type SuspiciousAccountFilter,
} from "@/lib/moderation/suspicious-accounts";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const VALID_FILTERS = new Set<SuspiciousAccountFilter>([
  "pending",
  "recommended",
  "excluded",
  "all",
]);

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_QUERY_LENGTH = 100;

function parseFilter(raw: string | null): SuspiciousAccountFilter | null {
  if (!raw) {
    return "pending";
  }
  return VALID_FILTERS.has(raw as SuspiciousAccountFilter)
    ? (raw as SuspiciousAccountFilter)
    : null;
}

function parseLimit(raw: string | null): number {
  if (!raw) {
    return DEFAULT_LIMIT;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_LIMIT;
  }
  return Math.min(MAX_LIMIT, parsed);
}

function parseOffset(raw: string | null): number {
  if (!raw) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return parsed;
}

export async function GET(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const filter = parseFilter(url.searchParams.get("filter"));
  if (!filter) {
    return NextResponse.json(
      { error: "INVALID_FILTER" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const limit = parseLimit(url.searchParams.get("limit"));
  const offset = parseOffset(url.searchParams.get("offset"));
  const query = (url.searchParams.get("q")?.trim() ?? "").slice(
    0,
    MAX_QUERY_LENGTH,
  );

  const result = await listSuspiciousAccounts({
    filter,
    query,
    limit,
    offset,
  });

  return NextResponse.json(result, { headers: NO_STORE_HEADERS });
}
