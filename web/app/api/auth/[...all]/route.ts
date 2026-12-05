import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/auth";

const LEGACY_OAUTH2_CALLBACK_PREFIX = "/api/auth/oauth2/callback/";
const handler = toNextJsHandler(auth);

function rewriteLegacyOAuth2CallbackRequest(request: Request): Request {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(LEGACY_OAUTH2_CALLBACK_PREFIX)) {
    return request;
  }

  url.pathname = `/api/auth/callback/${url.pathname.slice(LEGACY_OAUTH2_CALLBACK_PREFIX.length)}`;
  return new Request(url, request);
}

export function GET(request: Request) {
  return handler.GET(rewriteLegacyOAuth2CallbackRequest(request));
}

export function POST(request: Request) {
  return handler.POST(rewriteLegacyOAuth2CallbackRequest(request));
}
