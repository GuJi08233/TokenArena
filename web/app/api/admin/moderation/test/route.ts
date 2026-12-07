import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdminApiSession } from "@/lib/admin-auth";
import { testDecisionModelConnection } from "@/lib/moderation/decision-client";
import { getRuntimeSettings } from "@/lib/system-settings";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const HEALTH_CHECK_TIMEOUT_MS = 8_000;

const testRequestSchema = z
  .object({
    apiBaseUrl: z.string().trim().max(2048).optional(),
    apiKey: z.string().trim().max(2048).optional(),
    models: z
      .union([z.array(z.string().trim().min(1).max(128)), z.string().max(1024)])
      .optional(),
  })
  .optional();

function normalizeModels(
  input: string[] | string | undefined,
  fallback: string[],
): string[] {
  if (Array.isArray(input)) {
    const cleaned = input.map((m) => m.trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : fallback;
  }
  if (typeof input === "string") {
    const cleaned = input
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned : fallback;
  }
  return fallback;
}

export async function POST(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  let rawBody: unknown = {};
  const contentLength = request.headers.get("content-length");
  if (contentLength !== "0") {
    try {
      const text = await request.text();
      if (text.trim().length > 0) {
        rawBody = JSON.parse(text);
      }
    } catch {
      return NextResponse.json(
        { error: "INVALID_JSON" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
  }

  const parsed = testRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "INVALID_PAYLOAD", details: parsed.error.flatten() },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const runtime = await getRuntimeSettings();
  const baseUrl =
    parsed.data?.apiBaseUrl || runtime.moderation.apiBaseUrl || "";
  const apiKey = parsed.data?.apiKey || runtime.moderation.apiKey || "";
  const models = normalizeModels(
    parsed.data?.models,
    runtime.moderation.models,
  );

  if (!baseUrl || !apiKey) {
    return NextResponse.json(
      {
        error: "MODERATION_CONFIG_INCOMPLETE",
        message: "API Base URL and API Key are required to test connection.",
      },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const parsedUrl = new URL(baseUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return NextResponse.json(
        { error: "INVALID_API_BASE_URL" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
  } catch {
    return NextResponse.json(
      { error: "INVALID_API_BASE_URL" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const results = await testDecisionModelConnection({
    apiBaseUrl: baseUrl,
    apiKey,
    models,
    timeoutMs: HEALTH_CHECK_TIMEOUT_MS,
  });

  return NextResponse.json({ results }, { headers: NO_STORE_HEADERS });
}
