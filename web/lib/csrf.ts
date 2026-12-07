import { NextResponse } from "next/server";
import { getAppOrigin } from "@/lib/site-url";

function tryParseOrigin(value: string | null): string | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null") {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function getAllowedOrigins(request: Request): Set<string> {
  const allowed = new Set<string>();
  const configuredOrigin = getAppOrigin();
  if (configuredOrigin) {
    allowed.add(configuredOrigin);
  }
  if (!configuredOrigin || process.env.NODE_ENV !== "production") {
    const requestOrigin = tryParseOrigin(request.url);
    if (requestOrigin) {
      allowed.add(requestOrigin);
    }
  }
  return allowed;
}

/**
 * Enforce same-origin checks (`Sec-Fetch-Site`, `Origin`, `Referer`) on
 * cookie-authenticated mutating API routes to prevent cross-site and
 * same-site subdomain CSRF attacks.
 *
 * Returns a `403 FORBIDDEN_ORIGIN` response if the request fails validation,
 * or `null` when allowed.
 */
export function assertSameOriginRequest(request: Request): NextResponse | null {
  const allowedOrigins = getAllowedOrigins(request);
  const secFetchSite = request.headers
    .get("sec-fetch-site")
    ?.trim()
    .toLowerCase();

  if (secFetchSite === "cross-site") {
    return NextResponse.json({ error: "FORBIDDEN_ORIGIN" }, { status: 403 });
  }

  const originHeader = request.headers.get("origin");
  if (originHeader !== null) {
    const parsedOrigin = tryParseOrigin(originHeader);
    if (!parsedOrigin || !allowedOrigins.has(parsedOrigin)) {
      return NextResponse.json({ error: "FORBIDDEN_ORIGIN" }, { status: 403 });
    }
    return null;
  }

  const refererHeader = request.headers.get("referer");
  if (refererHeader !== null) {
    const parsedRefererOrigin = tryParseOrigin(refererHeader);
    if (!parsedRefererOrigin || !allowedOrigins.has(parsedRefererOrigin)) {
      return NextResponse.json({ error: "FORBIDDEN_ORIGIN" }, { status: 403 });
    }
    return null;
  }

  // Browser `same-site` (sibling subdomain) requests without Origin/Referer
  // cannot be verified as exact same-origin.
  if (secFetchSite === "same-site") {
    return NextResponse.json({ error: "FORBIDDEN_ORIGIN" }, { status: 403 });
  }

  return null;
}

/**
 * Reject non-JSON `Content-Type` headers on mutating endpoints that expect JSON
 * payloads, blocking CORS-safelisted `text/plain` and form-encoded CSRF posts.
 * Allows requests without a `Content-Type` header (e.g. empty body or test
 * harnesses) only when the route's own body parser handles empty payloads.
 */
export function assertJsonContentType(request: Request): NextResponse | null {
  const raw = request.headers.get("content-type");
  if (!raw) {
    return null;
  }
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json" && !mediaType.endsWith("+json")) {
    return NextResponse.json(
      { error: "UNSUPPORTED_MEDIA_TYPE" },
      { status: 415 },
    );
  }
  return null;
}
