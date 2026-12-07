import { NextResponse } from "next/server";

import { assertJsonContentType, assertSameOriginRequest } from "@/lib/csrf";
import { parseJsonBody } from "@/lib/json-body";
import {
  createRateLimitResponse,
  usageKeyCreateRateLimiter,
} from "@/lib/rate-limit";
import { getOptionalSession } from "@/lib/session";
import {
  createUsageApiKey,
  listUsageApiKeys,
  UsageApiKeyLimitError,
} from "@/lib/usage/api-keys";
import { usageKeyCreateSchema } from "@/lib/usage/contracts";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

async function getSessionUserId() {
  const session = await getOptionalSession();

  return session?.user.id ?? null;
}

export async function GET() {
  const userId = await getSessionUserId();

  if (!userId) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const keys = await listUsageApiKeys(userId);

  return NextResponse.json({ keys }, { headers: NO_STORE_HEADERS });
}

export async function POST(request: Request) {
  const csrfError = assertSameOriginRequest(request);
  if (csrfError) {
    return csrfError;
  }

  const userId = await getSessionUserId();

  if (!userId) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const contentTypeError = assertJsonContentType(request);
  if (contentTypeError) {
    return contentTypeError;
  }

  const rateLimit = usageKeyCreateRateLimiter.check(userId);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  const body = await parseJsonBody(request, usageKeyCreateSchema);

  if (!body.success) {
    return body.response;
  }

  try {
    const result = await createUsageApiKey(userId, body.data.name);

    return NextResponse.json(
      {
        key: result.apiKey,
        rawKey: result.rawKey,
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    if (error instanceof UsageApiKeyLimitError) {
      return NextResponse.json(
        {
          error: "API_KEY_LIMIT_REACHED",
          maxActiveKeys: error.limit,
        },
        { status: 409, headers: NO_STORE_HEADERS },
      );
    }

    throw error;
  }
}
