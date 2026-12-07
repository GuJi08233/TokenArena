import "server-only";
import { headers } from "next/headers";

const ALLOWED_PROTOCOLS = new Set(["http", "https"]);

/**
 * Parse and validate an HTTP(S) origin from `host` and `x-forwarded-proto`
 * headers, taking only the first forwarded protocol and validating via `URL`.
 */
export function parseRequestOrigin(
  hostHeader: string | null,
  forwardedProtoHeader: string | null,
): string | undefined {
  const host = hostHeader?.trim();
  if (!host || /[\s/\\@]/.test(host)) {
    return undefined;
  }

  const rawProtocol = forwardedProtoHeader?.split(",")[0]?.trim().toLowerCase();
  const protocol = rawProtocol || "https";

  if (!ALLOWED_PROTOCOLS.has(protocol)) {
    return undefined;
  }

  try {
    const parsed = new URL(`${protocol}://${host}`);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    if (
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/** Get the current origin from request headers (server-side). */
export async function getRequestOrigin(): Promise<string | undefined> {
  const headersList = await headers();
  return parseRequestOrigin(
    headersList.get("host"),
    headersList.get("x-forwarded-proto"),
  );
}
