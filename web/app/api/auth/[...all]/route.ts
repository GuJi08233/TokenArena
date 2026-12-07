import { toNextJsHandler } from "better-auth/next-js";
import { NextResponse } from "next/server";
import { getDynamicAuth } from "@/lib/auth";
import { JSON_BODY_MAX_BYTES } from "@/lib/json-body";

const LEGACY_OAUTH2_CALLBACK_PREFIX = "/api/auth/oauth2/callback/";
const AUTH_POST_BODY_MAX_BYTES = JSON_BODY_MAX_BYTES;

type DynamicAuthInstance = Awaited<ReturnType<typeof getDynamicAuth>>;
type NextJsAuthHandler = ReturnType<typeof toNextJsHandler>;

const handlerCache = new WeakMap<DynamicAuthInstance, NextJsAuthHandler>();

async function getHandler(): Promise<NextJsAuthHandler> {
  const authInstance = await getDynamicAuth();
  const cached = handlerCache.get(authInstance);
  if (cached) {
    return cached;
  }

  const created = toNextJsHandler(authInstance);
  handlerCache.set(authInstance, created);
  return created;
}

function rewriteLegacyOAuth2CallbackRequest(request: Request): Request {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(LEGACY_OAUTH2_CALLBACK_PREFIX)) {
    return request;
  }

  url.pathname = `/api/auth/callback/${url.pathname.slice(LEGACY_OAUTH2_CALLBACK_PREFIX.length)}`;
  return new Request(url, request);
}

async function isBodyWithinLimit(
  request: Request,
  maxBytes: number,
): Promise<boolean> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (
      !Number.isSafeInteger(contentLength) ||
      contentLength < 0 ||
      contentLength > maxBytes
    ) {
      return false;
    }
  }

  if (!request.body) {
    return true;
  }

  const cloned = request.clone();
  if (!cloned.body) {
    return true;
  }

  const reader = cloned.body.getReader();
  let size = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        await request.body.cancel().catch(() => {});
        return false;
      }
    }
  } finally {
    reader.releaseLock();
  }

  return true;
}

export async function GET(request: Request) {
  const handler = await getHandler();
  return handler.GET(rewriteLegacyOAuth2CallbackRequest(request));
}

export async function POST(request: Request) {
  if (!(await isBodyWithinLimit(request, AUTH_POST_BODY_MAX_BYTES))) {
    return NextResponse.json(
      { error: "PAYLOAD_TOO_LARGE", maxBytes: AUTH_POST_BODY_MAX_BYTES },
      { status: 413 },
    );
  }

  const handler = await getHandler();
  return handler.POST(rewriteLegacyOAuth2CallbackRequest(request));
}
