import { z } from "zod";
import { supportedLocales } from "@/lib/i18n";
import { themeModes } from "@/lib/theme";
import { PG_INTEGER_MAX } from "@/lib/token-counts";
import { normalizeUsageSource } from "./sources";
import {
  dashboardPresets,
  projectModes,
  schemaVersion,
  usageApiKeyStatuses,
} from "./types";

const projectModeSchema = z.enum(projectModes);
const usageApiKeyStatusSchema = z.enum(usageApiKeyStatuses);
const dashboardPresetSchema = z.enum(dashboardPresets);
const localeSchema = z.enum(supportedLocales);
const themeModeSchema = z.enum(themeModes);

// Keep these limits aligned with the CLI upload batches. Apart from protecting
// the database transaction, the bounds prevent a single request from creating
// an unnecessarily large set of Prisma query objects in memory.
export const INGEST_MAX_BUCKETS = 100;
export const INGEST_MAX_SESSIONS = 500;
export const INGEST_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

/**
 * Ceiling for one reported token count in a single 30-minute model bucket.
 *
 * A bucket is one model's usage on one device in half an hour, so 200 million
 * tokens per component field (up to 1 billion across all five fields) is well
 * above legitimate throughput while preventing trivial single-request inflation.
 */
export const INGEST_MAX_TOKEN_COUNT = 200_000_000;

/**
 * Ceiling for one reported token count on a session record, which can span
 * multiple hours or days across resumed conversations.
 */
export const INGEST_MAX_SESSION_TOKEN_COUNT = 2_000_000_000;

/** Maximum number of per-model breakdown rows allowed inside one session. */
export const INGEST_MAX_SESSION_MODEL_USAGES = 100;

/** Maximum reported active generation time for a single session (7 days). */
export const INGEST_MAX_SESSION_ACTIVE_SECONDS = 7 * 24 * 60 * 60;

/** Maximum reported wall-clock span for a single session (365 days). */
export const INGEST_MAX_SESSION_DURATION_SECONDS = 365 * 24 * 60 * 60;

/** Earliest timestamp accepted on ingest (blocks 1970/0001 backdating). */
export const INGEST_MIN_TIMESTAMP_MS = Date.UTC(2020, 0, 1);

/**
 * How far ahead of the server clock a reported timestamp may be.
 *
 * Date-only parsers (such as QwenPaw and Cursor) emit `YYYY-MM-DDT00:00:00Z`
 * for the user's local calendar date, which in UTC+14 can be up to 14 hours
 * ahead of UTC; 15 hours allows that plus a 1-hour clock-skew margin.
 */
export const INGEST_FUTURE_TOLERANCE_MS = 15 * 60 * 60 * 1000;

/**
 * Required UTC alignment for `bucketStart` (15 minutes).
 *
 * The CLI rounds to local half-hour boundaries; every IANA timezone offset
 * (including UTC+5:45 / UTC+12:45) is a multiple of 15 minutes, so valid
 * bucket starts always fall on `:00`, `:15`, `:30`, or `:45` with zero seconds
 * and milliseconds. This blocks millisecond-jitter bucket stacking.
 */
export const INGEST_BUCKET_ALIGNMENT_MS = 15 * 60 * 1000;

// Byte budgets for uploaded strings. The keys share one unique index whose
// entries Postgres caps at about 2.7 kB, so they must stay well below it.
const INGEST_SOURCE_MAX_BYTES = 64;
const INGEST_ID_MAX_BYTES = 128;
const INGEST_MODEL_MAX_BYTES = 256;
const INGEST_PROJECT_MAX_BYTES = 1024;
const INGEST_HOSTNAME_MAX_BYTES = 255;

const utf8 = new TextEncoder();

/** Cut `value` to at most `maxBytes` of UTF-8 without splitting a character. */
export function truncateUtf8(value: string, maxBytes: number) {
  // A UTF-16 code unit never encodes to more than three bytes.
  if (value.length * 3 <= maxBytes) {
    return value;
  }

  let bytes = 0;
  let end = 0;

  for (const char of value) {
    const codePoint = char.codePointAt(0) ?? 0;
    const size =
      codePoint < 0x80
        ? 1
        : codePoint < 0x800
          ? 2
          : codePoint < 0x10000
            ? 3
            : 4;

    if (bytes + size > maxBytes) {
      break;
    }

    bytes += size;
    end += char.length;
  }

  return value.slice(0, end);
}

/** An identifier that must arrive intact: reject rather than shorten it. */
function boundedId(maxBytes: number) {
  return z.string().refine((value) => utf8.encode(value).length <= maxBytes, {
    message: `Must be at most ${maxBytes} bytes.`,
  });
}

/** An identifier that must arrive intact and non-empty. */
function nonEmptyBoundedId(maxBytes: number) {
  return boundedId(maxBytes)
    .min(1, "Must not be empty.")
    .refine((value) => value.trim().length > 0, {
      message: "Must not be empty.",
    });
}

/**
 * A name or label: shorten an oversized one deterministically, so the same
 * upload keeps mapping to the same row instead of failing the whole batch.
 */
function truncatedText(maxBytes: number) {
  return z.string().transform((value) => truncateUtf8(value, maxBytes));
}

const tokenCountSchema = z
  .number()
  .int()
  .nonnegative()
  .max(INGEST_MAX_TOKEN_COUNT);

const bucketTotalTokenCountSchema = z
  .number()
  .int()
  .nonnegative()
  .max(INGEST_MAX_TOKEN_COUNT * 5);

const sessionTokenCountSchema = z
  .number()
  .int()
  .nonnegative()
  .max(INGEST_MAX_SESSION_TOKEN_COUNT);

const sessionTotalTokenCountSchema = z
  .number()
  .int()
  .nonnegative()
  .max(INGEST_MAX_SESSION_TOKEN_COUNT * 5);

/** Seconds and message counts are stored in `integer` columns. */
const integerCountSchema = z.number().int().nonnegative().max(PG_INTEGER_MAX);

const reportedAtSchema = z
  .string()
  .datetime()
  .refine((value) => Date.parse(value) >= INGEST_MIN_TIMESTAMP_MS, {
    message: "Timestamp is too far in the past.",
  })
  .refine(
    (value) => Date.parse(value) <= Date.now() + INGEST_FUTURE_TOLERANCE_MS,
    { message: "Timestamp is in the future." },
  );

const bucketStartSchema = reportedAtSchema.refine(
  (value) => Date.parse(value) % INGEST_BUCKET_ALIGNMENT_MS === 0,
  {
    message:
      "Bucket start must align to a 15-minute boundary with zero seconds and milliseconds.",
  },
);

export function isValidTimezone(timezone: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

const timezoneByLowerCase = new Map(
  ["UTC", ...Intl.supportedValuesOf("timeZone")].map(
    (name) => [name.toLowerCase(), name] as const,
  ),
);

/**
 * Spell a valid zone the way `Intl` lists it.
 *
 * Zone names match case-insensitively, so `asia/shanghai` passes validation.
 * Stored as typed, each casing became a separate formatter cache key and
 * missed the `Asia/Shanghai` fast paths. Names `Intl` does not list, such as
 * the `Asia/Kolkata` alias the settings form offers, are kept as entered:
 * resolving aliases would no longer match the form's options.
 */
export function normalizeTimezone(timezone: string) {
  return timezoneByLowerCase.get(timezone.toLowerCase()) ?? timezone;
}

const timezoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(isValidTimezone, {
    message: "Invalid timezone. Use IANA format like Asia/Shanghai.",
  })
  .transform(normalizeTimezone);

// Ranges never need dates outside these years. Near the end of the Date range
// (`+275760-09-13`), the day arithmetic of a range overflowed and the page
// failed with a RangeError instead of rejecting the value.
const DASHBOARD_DATE_MIN = Date.UTC(2000, 0, 1);
const DASHBOARD_DATE_MAX = Date.UTC(2100, 0, 1);

function parseDashboardDateParam(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? Date.parse(`${value}T00:00:00.000Z`)
    : new Date(value).getTime();
}

export const dashboardDateParamSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => {
      const time = parseDashboardDateParam(value);

      return (
        !Number.isNaN(time) &&
        time >= DASHBOARD_DATE_MIN &&
        time < DASHBOARD_DATE_MAX
      );
    },
    {
      message: "Invalid date value.",
    },
  );

export const usageSettingsSchema = z.object({
  schemaVersion: z.literal(schemaVersion),
  projectMode: projectModeSchema,
  projectHashSalt: z.string().min(1),
  timezone: z.string().trim().min(1),
});

export const usageDeleteQuerySchema = z.object({
  deviceId: z.string().trim().min(8),
});

const ingestBucketSchema = z.object({
  source: nonEmptyBoundedId(INGEST_SOURCE_MAX_BYTES),
  model: truncatedText(INGEST_MODEL_MAX_BYTES),
  projectKey: truncatedText(INGEST_PROJECT_MAX_BYTES),
  projectLabel: truncatedText(INGEST_PROJECT_MAX_BYTES),
  bucketStart: bucketStartSchema,
  inputTokens: tokenCountSchema,
  outputTokens: tokenCountSchema,
  reasoningTokens: tokenCountSchema,
  cachedTokens: tokenCountSchema,
  cacheCreationTokens: tokenCountSchema.default(0),
  totalTokens: bucketTotalTokenCountSchema,
});

const ingestSessionSchema = z
  .object({
    source: nonEmptyBoundedId(INGEST_SOURCE_MAX_BYTES),
    projectKey: truncatedText(INGEST_PROJECT_MAX_BYTES),
    projectLabel: truncatedText(INGEST_PROJECT_MAX_BYTES),
    sessionHash: nonEmptyBoundedId(INGEST_ID_MAX_BYTES),
    firstMessageAt: reportedAtSchema,
    lastMessageAt: reportedAtSchema,
    // Keep integer column bounds in the schema and clamp extreme spans to
    // INGEST_MAX_SESSION_*_SECONDS in `normalizeSessionTiming` so long-lived
    // resumed or date-only CLI sessions never fail an entire upload batch.
    durationSeconds: integerCountSchema,
    activeSeconds: integerCountSchema,
    messageCount: integerCountSchema,
    userMessageCount: integerCountSchema,
    inputTokens: sessionTokenCountSchema.optional(),
    outputTokens: sessionTokenCountSchema.optional(),
    reasoningTokens: sessionTokenCountSchema.optional(),
    cachedTokens: sessionTokenCountSchema.optional(),
    cacheCreationTokens: sessionTokenCountSchema.optional(),
    totalTokens: sessionTotalTokenCountSchema.optional(),
    primaryModel: truncatedText(INGEST_MODEL_MAX_BYTES).optional(),
    modelUsages: z
      .array(
        z.object({
          model: truncatedText(INGEST_MODEL_MAX_BYTES),
          inputTokens: sessionTokenCountSchema,
          outputTokens: sessionTokenCountSchema,
          reasoningTokens: sessionTokenCountSchema,
          cachedTokens: sessionTokenCountSchema,
          cacheCreationTokens: sessionTokenCountSchema.default(0),
          totalTokens: sessionTotalTokenCountSchema,
        }),
      )
      .max(
        INGEST_MAX_SESSION_MODEL_USAGES,
        `A maximum of ${INGEST_MAX_SESSION_MODEL_USAGES} model usages is allowed per session.`,
      )
      .optional(),
  })
  .superRefine((session, ctx) => {
    if (
      Date.parse(session.firstMessageAt) > Date.parse(session.lastMessageAt)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["lastMessageAt"],
        message:
          "lastMessageAt must be greater than or equal to firstMessageAt.",
      });
    }

    if (session.userMessageCount > session.messageCount) {
      ctx.addIssue({
        code: "custom",
        path: ["userMessageCount"],
        message: "userMessageCount must not exceed messageCount.",
      });
    }
  });

export const ingestRequestSchema = z.object({
  schemaVersion: z.literal(schemaVersion),
  device: z.object({
    deviceId: boundedId(INGEST_ID_MAX_BYTES).min(8),
    hostname: z
      .string()
      .min(1)
      .transform((value) => truncateUtf8(value, INGEST_HOSTNAME_MAX_BYTES)),
  }),
  buckets: z
    .array(ingestBucketSchema)
    .max(
      INGEST_MAX_BUCKETS,
      `A maximum of ${INGEST_MAX_BUCKETS} buckets is allowed.`,
    ),
  sessions: z
    .array(ingestSessionSchema)
    .max(
      INGEST_MAX_SESSIONS,
      `A maximum of ${INGEST_MAX_SESSIONS} sessions is allowed.`,
    ),
  // Multi-batch clients can defer the expensive full-user achievement scan
  // until their final batch. Direct API callers retain the old behavior.
  syncAchievements: z.boolean().default(true),
});

export const DASHBOARD_MAX_FILTER_VALUES = 100;

function multiFilterParamSchema(transform?: (value: string) => string) {
  const baseItem = z.string().trim().min(1);
  const itemSchema = transform ? baseItem.transform(transform) : baseItem;

  return z
    .union([
      itemSchema,
      z.array(itemSchema).min(1).max(DASHBOARD_MAX_FILTER_VALUES),
    ])
    .transform((value) =>
      Array.from(new Set(Array.isArray(value) ? value : [value])),
    )
    .optional();
}

export const filterOptionsQuerySchema = z
  .object({
    preset: dashboardPresetSchema.optional(),
    from: dashboardDateParamSchema.optional(),
    to: dashboardDateParamSchema.optional(),
  })
  .refine(
    (input) => input.preset !== "custom" || Boolean(input.from && input.to),
    {
      message: "Custom ranges require both from and to.",
      path: ["from"],
    },
  );

export const dashboardQuerySchema = z
  .object({
    preset: dashboardPresetSchema.optional(),
    from: dashboardDateParamSchema.optional(),
    to: dashboardDateParamSchema.optional(),
    apiKeyId: multiFilterParamSchema(),
    deviceId: multiFilterParamSchema(),
    source: multiFilterParamSchema(normalizeUsageSource),
    model: multiFilterParamSchema(),
    projectKey: multiFilterParamSchema(),
  })
  .refine(
    (input) => input.preset !== "custom" || Boolean(input.from && input.to),
    {
      message: "Custom ranges require both from and to.",
      path: ["from"],
    },
  );

export const usageKeyCreateSchema = z.object({
  name: z.string().trim().min(1, "Name is required.").max(80),
});

export const usageKeyUpdateSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required.").max(80).optional(),
    status: usageApiKeyStatusSchema.optional(),
  })
  .refine((input) => input.name !== undefined || input.status !== undefined, {
    message: "At least one field is required.",
  });

export const usagePreferenceUpdateSchema = z
  .object({
    locale: localeSchema.optional(),
    theme: themeModeSchema.optional(),
    timezone: timezoneSchema.optional(),
    projectMode: projectModeSchema.optional(),
    publicProfileEnabled: z.boolean().optional(),
    bio: z.string().trim().max(160).nullable().optional(),
  })
  .refine(
    (input) =>
      input.locale !== undefined ||
      input.theme !== undefined ||
      input.timezone !== undefined ||
      input.projectMode !== undefined ||
      input.publicProfileEnabled !== undefined ||
      input.bio !== undefined,
    {
      message: "At least one field is required.",
    },
  );
