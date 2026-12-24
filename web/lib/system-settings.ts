import { type AuthMode, resolveAuthMode } from "./auth-config";
import { decryptSecretValue, encryptSecretValue } from "./crypto-secrets";
import { prisma } from "./prisma";

export const SYSTEM_SETTING_KEYS = [
  "auth.mode",
  "oauth.discord.clientId",
  "oauth.discord.clientSecret",
  "oauth.github.clientId",
  "oauth.github.clientSecret",
  "oauth.google.clientId",
  "oauth.google.clientSecret",
  "oauth.gitlab.baseUrl",
  "oauth.gitlab.clientId",
  "oauth.gitlab.clientSecret",
  "oauth.linuxdo.clientId",
  "oauth.linuxdo.clientSecret",
  "oauth.watcha.clientId",
  "oauth.watcha.clientSecret",
  "integrations.gaSecret",
  "integrations.clarityId",
  "integrations.wechatOpenAppId",
  "integrations.wechatOpenAppSecret",
  "moderation.enabled",
  "moderation.mode",
  "moderation.apiBaseUrl",
  "moderation.apiKey",
  "moderation.models",
  "moderation.quarantineThreshold",
  "moderation.minVotes",
  "moderation.autoArchiveDays",
  "pricing.ai.enabled",
  "pricing.ai.apiBaseUrl",
  "pricing.ai.apiKey",
  "pricing.ai.models",
  "pricing.ai.minConfidence",
  "pricing.ai.minVotes",
] as const;

export type SystemSettingKey = (typeof SYSTEM_SETTING_KEYS)[number];

export const SECRET_SETTING_KEYS = new Set<SystemSettingKey>([
  "oauth.discord.clientSecret",
  "oauth.github.clientSecret",
  "oauth.google.clientSecret",
  "oauth.gitlab.clientSecret",
  "oauth.linuxdo.clientSecret",
  "oauth.watcha.clientSecret",
  "integrations.wechatOpenAppSecret",
  "moderation.apiKey",
  "pricing.ai.apiKey",
]);

const ENV_FALLBACK_MAP: Partial<Record<SystemSettingKey, string>> = {
  "auth.mode": "AUTH_MODE",
  "oauth.discord.clientId": "DISCORD_CLIENT_ID",
  "oauth.discord.clientSecret": "DISCORD_CLIENT_SECRET",
  "oauth.github.clientId": "GITHUB_CLIENT_ID",
  "oauth.github.clientSecret": "GITHUB_CLIENT_SECRET",
  "oauth.google.clientId": "GOOGLE_CLIENT_ID",
  "oauth.google.clientSecret": "GOOGLE_CLIENT_SECRET",
  "oauth.gitlab.baseUrl": "GITLAB_BASE_URL",
  "oauth.gitlab.clientId": "GITLAB_CLIENT_ID",
  "oauth.gitlab.clientSecret": "GITLAB_CLIENT_SECRET",
  "oauth.linuxdo.clientId": "LINUXDO_CLIENT_ID",
  "oauth.linuxdo.clientSecret": "LINUXDO_CLIENT_SECRET",
  "oauth.watcha.clientId": "WATCHA_CLIENT_ID",
  "oauth.watcha.clientSecret": "WATCHA_CLIENT_SECRET",
  "integrations.gaSecret": "GA_SECRET",
  "integrations.clarityId": "CLARITY_ID",
  "integrations.wechatOpenAppId": "WECHAT_OPEN_APP_ID",
  "integrations.wechatOpenAppSecret": "WECHAT_OPEN_APP_SECRET",
};

export type ModerationMode = "shadow" | "enforce";

export type RuntimeSettings = {
  authMode: AuthMode;
  oauth: {
    discord: { clientId: string; clientSecret: string };
    github: { clientId: string; clientSecret: string };
    google: { clientId: string; clientSecret: string };
    gitlab: { baseUrl: string; clientId: string; clientSecret: string };
    linuxdo: { clientId: string; clientSecret: string };
    watcha: { clientId: string; clientSecret: string };
  };
  integrations: {
    gaSecret: string;
    clarityId: string;
    wechatOpenAppId: string;
    wechatOpenAppSecret: string;
  };
  moderation: {
    enabled: boolean;
    mode: ModerationMode;
    apiBaseUrl: string;
    apiKey: string;
    models: string[];
    quarantineThreshold: number;
    minVotes: number;
    autoArchiveDays: number;
  };
  pricingAi: {
    enabled: boolean;
    apiBaseUrl: string;
    apiKey: string;
    models: string[];
    minConfidence: number;
    minVotes: number;
  };
};

export type AdminSettingValueView =
  | {
      key: SystemSettingKey;
      isSecret: false;
      value: string;
      source: "db" | "env" | "default";
    }
  | {
      key: SystemSettingKey;
      isSecret: true;
      configured: boolean;
      source: "db" | "env" | "none";
    };

const SETTINGS_CACHE_TTL_MS = 5_000;
const DEFAULT_MODERATION_MODELS = ["drex-latest"];
const DEFAULT_MODERATION_THRESHOLD = 0.85;
export const DEFAULT_MODERATION_AUTO_ARCHIVE_DAYS = 7;
const DEFAULT_PRICING_AI_MODELS = ["subq-snap-1.3"];
const DEFAULT_PRICING_AI_MIN_CONFIDENCE = 0.85;

let cachedDbRows: {
  rows: Map<string, { value: string; isSecret: boolean }>;
  expiresAt: number;
} | null = null;

export function invalidateSystemSettingsCache() {
  cachedDbRows = null;
}

async function loadDbSettingsMap(): Promise<
  Map<string, { value: string; isSecret: boolean }>
> {
  const now = Date.now();
  if (cachedDbRows && cachedDbRows.expiresAt > now) {
    return cachedDbRows.rows;
  }

  try {
    if (!prisma?.systemSetting?.findMany) {
      return new Map();
    }
    const records = await prisma.systemSetting.findMany({
      select: { key: true, value: true, isSecret: true },
    });
    const map = new Map(
      records.map((r) => [r.key, { value: r.value, isSecret: r.isSecret }]),
    );
    cachedDbRows = { rows: map, expiresAt: now + SETTINGS_CACHE_TTL_MS };
    return map;
  } catch {
    return new Map();
  }
}

function readResolvedSetting(
  key: SystemSettingKey,
  dbRows: Map<string, { value: string; isSecret: boolean }>,
  env: Record<string, string | undefined> = process.env,
): { value: string; source: "db" | "env" | "none" } {
  const dbEntry = dbRows.get(key);
  if (dbEntry && dbEntry.value !== "") {
    const resolved = dbEntry.isSecret
      ? (decryptSecretValue(dbEntry.value) ?? "")
      : dbEntry.value;
    if (resolved) {
      return { value: resolved.trim(), source: "db" };
    }
  }

  const envName = ENV_FALLBACK_MAP[key];
  if (envName) {
    const envVal = env[envName]?.trim();
    if (envVal) {
      return { value: envVal, source: "env" };
    }
  }

  return { value: "", source: "none" };
}

function parseModelList(raw: string, fallback: readonly string[]): string[] {
  const parsed = raw
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  return parsed.length > 0 ? Array.from(new Set(parsed)) : [...fallback];
}

function resolveDefaultMinVotes(modelCount: number): number {
  if (modelCount <= 1) return 1;
  if (modelCount === 2) return 2;
  return Math.ceil(modelCount / 2);
}

function parseClampedFloat(
  raw: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw.trim()) {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, n));
}

function parseClampedInt(
  raw: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw.trim()) {
    return fallback;
  }
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, n));
}

function resolveModerationSettings(
  get: (key: SystemSettingKey) => string,
): RuntimeSettings["moderation"] {
  const models = parseModelList(
    get("moderation.models"),
    DEFAULT_MODERATION_MODELS,
  );
  return {
    enabled: get("moderation.enabled") === "true",
    mode: get("moderation.mode") === "enforce" ? "enforce" : "shadow",
    apiBaseUrl: get("moderation.apiBaseUrl"),
    apiKey: get("moderation.apiKey"),
    models,
    quarantineThreshold: parseClampedFloat(
      get("moderation.quarantineThreshold"),
      DEFAULT_MODERATION_THRESHOLD,
      0.5,
      0.99,
    ),
    minVotes: parseClampedInt(
      get("moderation.minVotes"),
      resolveDefaultMinVotes(models.length),
      1,
      Math.max(1, models.length),
    ),
    autoArchiveDays: parseClampedInt(
      get("moderation.autoArchiveDays"),
      DEFAULT_MODERATION_AUTO_ARCHIVE_DAYS,
      1,
      90,
    ),
  };
}

// 队列在调用模型前和提交结果前都读取最新策略。读取失败要重试，不能按默认关闭消费任务。
export async function readModerationSettings(
  db: Pick<typeof prisma, "systemSetting">,
) {
  const records = await db.systemSetting.findMany({
    where: { key: { startsWith: "moderation." } },
    select: { key: true, value: true, isSecret: true },
  });
  const rows = new Map(records.map((row) => [row.key, row]));
  return resolveModerationSettings(
    (key) => readResolvedSetting(key, rows).value,
  );
}

export async function getRuntimeSettings(
  env: Record<string, string | undefined> = process.env,
): Promise<RuntimeSettings> {
  const dbRows = await loadDbSettingsMap();
  const get = (key: SystemSettingKey) =>
    readResolvedSetting(key, dbRows, env).value;

  let authMode: AuthMode = "self-hosted";
  try {
    authMode = resolveAuthMode(get("auth.mode") || undefined);
  } catch {
    authMode = "self-hosted";
  }

  const pricingAiModels = parseModelList(
    get("pricing.ai.models"),
    DEFAULT_PRICING_AI_MODELS,
  );

  return {
    authMode,
    oauth: {
      discord: {
        clientId: get("oauth.discord.clientId"),
        clientSecret: get("oauth.discord.clientSecret"),
      },
      github: {
        clientId: get("oauth.github.clientId"),
        clientSecret: get("oauth.github.clientSecret"),
      },
      google: {
        clientId: get("oauth.google.clientId"),
        clientSecret: get("oauth.google.clientSecret"),
      },
      gitlab: {
        baseUrl: get("oauth.gitlab.baseUrl"),
        clientId: get("oauth.gitlab.clientId"),
        clientSecret: get("oauth.gitlab.clientSecret"),
      },
      linuxdo: {
        clientId: get("oauth.linuxdo.clientId"),
        clientSecret: get("oauth.linuxdo.clientSecret"),
      },
      watcha: {
        clientId: get("oauth.watcha.clientId"),
        clientSecret: get("oauth.watcha.clientSecret"),
      },
    },
    integrations: {
      gaSecret: get("integrations.gaSecret"),
      clarityId: get("integrations.clarityId"),
      wechatOpenAppId: get("integrations.wechatOpenAppId"),
      wechatOpenAppSecret: get("integrations.wechatOpenAppSecret"),
    },
    moderation: resolveModerationSettings(get),
    pricingAi: {
      enabled: get("pricing.ai.enabled") === "true",
      apiBaseUrl: get("pricing.ai.apiBaseUrl") || get("moderation.apiBaseUrl"),
      apiKey: get("pricing.ai.apiKey") || get("moderation.apiKey"),
      models: pricingAiModels,
      minConfidence: parseClampedFloat(
        get("pricing.ai.minConfidence"),
        DEFAULT_PRICING_AI_MIN_CONFIDENCE,
        0.5,
        0.99,
      ),
      minVotes: parseClampedInt(
        get("pricing.ai.minVotes"),
        resolveDefaultMinVotes(pricingAiModels.length),
        1,
        Math.max(1, pricingAiModels.length),
      ),
    },
  };
}

export async function getAdminSettingsView(
  env: Record<string, string | undefined> = process.env,
): Promise<Record<SystemSettingKey, AdminSettingValueView>> {
  const dbRows = await loadDbSettingsMap();
  const runtime = await getRuntimeSettings(env);
  const result = {} as Record<SystemSettingKey, AdminSettingValueView>;

  const defaults: Partial<Record<SystemSettingKey, string>> = {
    "auth.mode": runtime.authMode,
    "moderation.enabled": String(runtime.moderation.enabled),
    "moderation.mode": runtime.moderation.mode,
    "moderation.models": runtime.moderation.models.join(","),
    "moderation.quarantineThreshold": String(
      runtime.moderation.quarantineThreshold,
    ),
    "moderation.minVotes": String(runtime.moderation.minVotes),
    "moderation.autoArchiveDays": String(runtime.moderation.autoArchiveDays),
    "pricing.ai.enabled": String(runtime.pricingAi.enabled),
    "pricing.ai.models": runtime.pricingAi.models.join(","),
    "pricing.ai.minConfidence": String(runtime.pricingAi.minConfidence),
    "pricing.ai.minVotes": String(runtime.pricingAi.minVotes),
  };

  for (const key of SYSTEM_SETTING_KEYS) {
    const resolved = readResolvedSetting(key, dbRows, env);
    if (SECRET_SETTING_KEYS.has(key)) {
      result[key] = {
        key,
        isSecret: true,
        configured: resolved.value.length > 0,
        source: resolved.source,
      };
    } else {
      result[key] = {
        key,
        isSecret: false,
        value: resolved.value || defaults[key] || "",
        source: resolved.source === "none" ? "default" : resolved.source,
      };
    }
  }

  return result;
}

export async function saveSystemSettings(
  updates: Partial<Record<SystemSettingKey, string | null>>,
  updatedById: string,
): Promise<void> {
  const entries = Object.entries(updates) as Array<
    [SystemSettingKey, string | null | undefined]
  >;

  await prisma.$transaction(async (tx) => {
    for (const [key, rawValue] of entries) {
      if (rawValue === undefined) {
        continue;
      }
      if (!SYSTEM_SETTING_KEYS.includes(key)) {
        continue;
      }

      const trimmed = rawValue === null ? "" : rawValue.trim();
      if (!trimmed) {
        await tx.systemSetting.deleteMany({ where: { key } });
        continue;
      }

      const isSecret = SECRET_SETTING_KEYS.has(key);
      const storedValue = isSecret ? encryptSecretValue(trimmed) : trimmed;

      await tx.systemSetting.upsert({
        where: { key },
        create: {
          key,
          value: storedValue,
          isSecret,
          updatedById,
        },
        update: {
          value: storedValue,
          isSecret,
          updatedById,
        },
      });
    }
  });

  invalidateSystemSettingsCache();
}
