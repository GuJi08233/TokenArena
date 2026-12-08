import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdminApiSession } from "@/lib/admin-auth";
import { invalidateAuthInstanceCache } from "@/lib/auth";
import {
  getAdminSettingsView,
  SYSTEM_SETTING_KEYS,
  type SystemSettingKey,
  saveSystemSettings,
} from "@/lib/system-settings";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const SYSTEM_SETTING_KEY_SET = new Set<string>(SYSTEM_SETTING_KEYS);
const URL_SETTING_KEYS = new Set<SystemSettingKey>([
  "oauth.gitlab.baseUrl",
  "moderation.apiBaseUrl",
  "pricing.ai.apiBaseUrl",
]);

const patchPayloadSchema = z.record(
  z.string(),
  z.union([z.string().max(2048), z.null()]),
);

function resolveCallbackBaseUrl(request: Request): string {
  const configured = process.env.BETTER_AUTH_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }

  try {
    return new URL(request.url).origin.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function validateSettingValue(
  key: SystemSettingKey,
  rawValue: string | null,
): string | null {
  if (rawValue === null) {
    return null;
  }

  const trimmed = rawValue.trim();
  if (trimmed === "") {
    return null;
  }

  if (key === "auth.mode") {
    if (trimmed !== "self-hosted" && trimmed !== "production") {
      return `Invalid auth.mode "${trimmed}". Expected "self-hosted" or "production".`;
    }
  } else if (key === "moderation.enabled") {
    if (trimmed !== "true" && trimmed !== "false") {
      return `Invalid moderation.enabled "${trimmed}". Expected "true" or "false".`;
    }
  } else if (key === "moderation.mode") {
    if (trimmed !== "shadow" && trimmed !== "enforce") {
      return `Invalid moderation.mode "${trimmed}". Expected "shadow" or "enforce".`;
    }
  } else if (key === "moderation.quarantineThreshold") {
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0.5 || parsed > 0.99) {
      return "moderation.quarantineThreshold must be a number between 0.5 and 0.99.";
    }
  } else if (key === "moderation.minVotes") {
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) {
      return "moderation.minVotes must be an integer between 1 and 5.";
    }
  } else if (key === "moderation.autoArchiveDays") {
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
      return "moderation.autoArchiveDays must be an integer between 1 and 90.";
    }
  } else if (key === "pricing.ai.enabled") {
    if (trimmed !== "true" && trimmed !== "false") {
      return `Invalid pricing.ai.enabled "${trimmed}". Expected "true" or "false".`;
    }
  } else if (key === "pricing.ai.minConfidence") {
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0.5 || parsed > 0.99) {
      return "pricing.ai.minConfidence must be a number between 0.5 and 0.99.";
    }
  } else if (key === "pricing.ai.minVotes") {
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) {
      return "pricing.ai.minVotes must be an integer between 1 and 5.";
    }
  } else if (URL_SETTING_KEYS.has(key)) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return `${key} must be an http:// or https:// URL.`;
      }
    } catch {
      return `${key} must be a valid URL.`;
    }
  }

  return null;
}

export async function GET(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  const settings = await getAdminSettingsView();
  return NextResponse.json(
    {
      settings,
      callbackBaseUrl: resolveCallbackBaseUrl(request),
    },
    { headers: NO_STORE_HEADERS },
  );
}

export async function PATCH(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { error: "INVALID_JSON" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const candidate =
    rawBody &&
    typeof rawBody === "object" &&
    "settings" in rawBody &&
    rawBody.settings &&
    typeof rawBody.settings === "object"
      ? (rawBody as { settings: unknown }).settings
      : rawBody;

  const parsed = patchPayloadSchema.safeParse(candidate);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "INVALID_PAYLOAD", details: parsed.error.flatten() },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const updates: Partial<Record<SystemSettingKey, string | null>> = {};

  for (const [key, value] of Object.entries(parsed.data)) {
    if (!SYSTEM_SETTING_KEY_SET.has(key)) {
      return NextResponse.json(
        { error: "UNKNOWN_SETTING_KEY", key },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const typedKey = key as SystemSettingKey;
    const validationError = validateSettingValue(typedKey, value);
    if (validationError) {
      return NextResponse.json(
        {
          error: "INVALID_SETTING_VALUE",
          key: typedKey,
          message: validationError,
        },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    updates[typedKey] = value;
  }

  await saveSystemSettings(updates, auth.session.user.id);
  invalidateAuthInstanceCache();

  const settings = await getAdminSettingsView();
  return NextResponse.json(
    {
      settings,
      callbackBaseUrl: resolveCallbackBaseUrl(request),
    },
    { headers: NO_STORE_HEADERS },
  );
}
