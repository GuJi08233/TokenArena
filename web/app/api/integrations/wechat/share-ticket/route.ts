import { NextResponse } from "next/server";
import { assertJsonContentType, assertSameOriginRequest } from "@/lib/csrf";
import { normalizeLocale } from "@/lib/i18n";
import { parseJsonBody } from "@/lib/json-body";
import { prisma } from "@/lib/prisma";
import {
  createRateLimitResponse,
  wechatShareTicketRateLimiter,
} from "@/lib/rate-limit";
import { getOptionalSession } from "@/lib/session";
import {
  createWechatProfileShareTicketPayload,
  isWechatShareConfigured,
  wechatShareTicketRequestSchema,
} from "@/lib/wechat/share-server";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

export async function POST(request: Request) {
  const csrfError = assertSameOriginRequest(request);
  if (csrfError) {
    return csrfError;
  }

  const session = await getOptionalSession();

  if (!session) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const contentTypeError = assertJsonContentType(request);
  if (contentTypeError) {
    return contentTypeError;
  }

  const rateLimit = wechatShareTicketRateLimiter.check(session.user.id);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  if (!isWechatShareConfigured()) {
    return NextResponse.json(
      { error: "WECHAT_SHARE_NOT_CONFIGURED" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  // An empty or malformed body still means "use the defaults".
  const parsedBody = await parseJsonBody(
    request,
    wechatShareTicketRequestSchema,
  );

  if (!parsedBody.success) {
    return parsedBody.response;
  }

  const body = parsedBody.data;

  const user = await prisma.user.findUnique({
    where: {
      id: session.user.id,
    },
    select: {
      name: true,
      username: true,
      usagePreference: {
        select: {
          bio: true,
          publicProfileEnabled: true,
          locale: true,
        },
      },
    },
  });

  if (!user?.username) {
    return NextResponse.json(
      { error: "USERNAME_REQUIRED" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  if (!user.usagePreference?.publicProfileEnabled) {
    return NextResponse.json(
      { error: "PROFILE_PRIVATE" },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const payload = await createWechatProfileShareTicketPayload({
      username: user.username,
      displayName: user.name?.trim() || `@${user.username}`,
      bio: user.usagePreference?.bio,
      locale:
        normalizeLocale(body?.locale) ??
        normalizeLocale(user.usagePreference?.locale) ??
        "en",
      source: body?.source,
    });

    return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "APP_ORIGIN_NOT_CONFIGURED"
    ) {
      return NextResponse.json(
        { error: "APP_ORIGIN_NOT_CONFIGURED" },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }

    if (
      error instanceof Error &&
      error.message === "WECHAT_SHARE_NOT_CONFIGURED"
    ) {
      return NextResponse.json(
        { error: "WECHAT_SHARE_NOT_CONFIGURED" },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }

    console.error("[wechat/share-ticket] failed to create share ticket", error);

    return NextResponse.json(
      { error: "WECHAT_SHARE_FAILED" },
      { status: 502, headers: NO_STORE_HEADERS },
    );
  }
}
