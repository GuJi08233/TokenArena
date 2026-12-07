import { NextResponse } from "next/server";

import { assertJsonContentType, assertSameOriginRequest } from "@/lib/csrf";
import { parseJsonBody } from "@/lib/json-body";
import {
  createRateLimitResponse,
  usagePreferencesPatchRateLimiter,
} from "@/lib/rate-limit";
import { getOptionalSession } from "@/lib/session";
import { usagePreferenceUpdateSchema } from "@/lib/usage/contracts";
import {
  getUsagePreference,
  updateUsagePreference,
} from "@/lib/usage/preferences";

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

  const preference = await getUsagePreference(userId);

  return NextResponse.json(
    {
      locale: preference.locale,
      theme: preference.theme,
      timezone: preference.timezone,
      projectMode: preference.projectMode,
      publicProfileEnabled: preference.publicProfileEnabled,
      bio: preference.bio,
    },
    { headers: NO_STORE_HEADERS },
  );
}

export async function PATCH(request: Request) {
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

  const rateLimit = usagePreferencesPatchRateLimiter.check(userId);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  const body = await parseJsonBody(request, usagePreferenceUpdateSchema);

  if (!body.success) {
    return body.response;
  }

  const preference = await updateUsagePreference(userId, body.data);

  return NextResponse.json(
    {
      locale: preference.locale,
      theme: preference.theme,
      timezone: preference.timezone,
      projectMode: preference.projectMode,
      publicProfileEnabled: preference.publicProfileEnabled,
      bio: preference.bio,
    },
    { headers: NO_STORE_HEADERS },
  );
}
