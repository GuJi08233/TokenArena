import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdminApiSession } from "@/lib/admin-auth";
import { testPricingAiConnection } from "@/lib/pricing/jev-resolver";
import { getRuntimeSettings } from "@/lib/system-settings";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const testSchema = z
  .object({
    apiBaseUrl: z.string().max(2048).optional(),
    apiKey: z.string().max(2048).optional(),
    models: z
      .union([z.string().max(2048), z.array(z.string().max(200))])
      .optional(),
  })
  .optional();

function parseModelsInput(
  raw: string | string[] | undefined,
  fallback: readonly string[],
): string[] {
  if (Array.isArray(raw)) {
    const cleaned = raw.map((item) => item.trim()).filter(Boolean);
    return cleaned.length > 0 ? Array.from(new Set(cleaned)) : [...fallback];
  }
  if (typeof raw === "string") {
    const cleaned = raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    return cleaned.length > 0 ? Array.from(new Set(cleaned)) : [...fallback];
  }
  return [...fallback];
}

export async function POST(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  let body: z.infer<typeof testSchema>;
  try {
    const text = await request.text();
    if (text.trim()) {
      const parsed = testSchema.safeParse(JSON.parse(text));
      if (!parsed.success) {
        return NextResponse.json(
          { error: "INVALID_PAYLOAD" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      body = parsed.data;
    }
  } catch {
    return NextResponse.json(
      { error: "INVALID_JSON" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const runtime = await getRuntimeSettings();
  const apiBaseUrl = body?.apiBaseUrl?.trim() || runtime.pricingAi.apiBaseUrl;
  const apiKey = body?.apiKey?.trim() || runtime.pricingAi.apiKey;
  const models = parseModelsInput(body?.models, runtime.pricingAi.models);

  if (!apiBaseUrl || !apiKey) {
    return NextResponse.json(
      {
        error: "MISSING_CONFIG",
        message: "SystemOne API Base URL and API Key are required.",
      },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const results = await testPricingAiConnection({
    apiBaseUrl,
    apiKey,
    models,
  });

  return NextResponse.json({ results }, { headers: NO_STORE_HEADERS });
}
