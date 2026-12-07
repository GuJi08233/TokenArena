import { NextResponse } from "next/server";

import {
  createRateLimitResponse,
  usageSettingsRateLimiter,
} from "@/lib/rate-limit";
import {
  extractBearerToken,
  findUsageApiKeyByRaw,
  hashUsageApiKey,
} from "@/lib/usage/api-keys";
import { getUsagePreference } from "@/lib/usage/preferences";
import { schemaVersion } from "@/lib/usage/types";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

export async function GET(request: Request) {
  const rawKey = extractBearerToken(request);

  if (!rawKey) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const preAuthLimit = usageSettingsRateLimiter.check(
    `token:${hashUsageApiKey(rawKey)}`,
  );
  if (!preAuthLimit.allowed) {
    return createRateLimitResponse(preAuthLimit);
  }

  const apiKey = await findUsageApiKeyByRaw(rawKey);

  if (!apiKey) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const userLimit = usageSettingsRateLimiter.check(`user:${apiKey.userId}`);
  if (!userLimit.allowed) {
    return createRateLimitResponse(userLimit);
  }

  const preference = await getUsagePreference(apiKey.userId);

  return NextResponse.json(
    {
      schemaVersion,
      projectMode: preference.projectMode,
      projectHashSalt: preference.projectHashSalt,
      timezone: preference.timezone,
    },
    { headers: NO_STORE_HEADERS },
  );
}
