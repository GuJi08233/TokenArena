import { passkey } from "@better-auth/passkey";
import { APIError, betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import {
  type GenericOAuthConfig,
  genericOAuth,
} from "better-auth/plugins/generic-oauth";
import { isProduction, isSelfHosted } from "./auth-config";
import {
  assertUserInputWithinBounds,
  normalizeUserName,
} from "./auth-input-guard";
import {
  getEnabledOAuth2ProviderConfigs,
  getEnabledOAuth2ProviderConfigsFromSettings,
  isSocialProviderEnabled,
  sanitizeOAuthImageUrl,
} from "./auth-providers";
import {
  isValidUsername,
  normalizeUsername,
  USERNAME_TAKEN_ERROR_MESSAGE,
} from "./auth-username";
import { resolveCreatedUsername } from "./auth-username.server";
import { prisma } from "./prisma";
import { getRuntimeSettings, type RuntimeSettings } from "./system-settings";
import { usernameSchema } from "./validators/auth";

const SESSION_FRESH_AGE_SECONDS = 60 * 15;

const TRUSTED_LINK_PROVIDERS = [
  "github",
  "google",
  "discord",
  "gitlab",
  "linuxdo",
  "watcha",
] as const;

function getRequiredEnv(
  name: "BETTER_AUTH_SECRET" | "BETTER_AUTH_URL",
): string {
  const value = process.env[name];

  if (!value) {
    throw new Error(
      `Missing required environment variable: ${name}. Add it to web/.env.`,
    );
  }

  return value;
}

function parseCsvEnv(value: string | undefined): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function getIpAddressConfig() {
  const ipAddressHeaders = parseCsvEnv(
    process.env.BETTER_AUTH_IP_ADDRESS_HEADERS,
  ).map((header) => header.toLowerCase());
  const trustedProxies = parseCsvEnv(process.env.BETTER_AUTH_TRUSTED_PROXIES);

  return {
    // Only trust headers explicitly configured for the deployment's reverse
    // proxy; default to Better Auth's single-hop `x-forwarded-for` behavior.
    ipAddressHeaders:
      ipAddressHeaders.length > 0 ? ipAddressHeaders : ["x-forwarded-for"],
    ...(trustedProxies.length > 0 ? { trustedProxies } : {}),
  };
}

function isUsernameUniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  const candidate = error as {
    code?: unknown;
    meta?: {
      target?: unknown;
      driverAdapterError?: {
        cause?: {
          constraint?: {
            fields?: unknown;
          };
        };
      };
    };
    cause?: unknown;
  };

  if (candidate.code === "P2002") {
    const target = candidate.meta?.target;
    if (Array.isArray(target) && target.includes("username")) {
      return true;
    }
    if (typeof target === "string" && target.includes("username")) {
      return true;
    }
    const driverFields =
      candidate.meta?.driverAdapterError?.cause?.constraint?.fields;
    if (Array.isArray(driverFields) && driverFields.includes("username")) {
      return true;
    }
    // Prisma unique violation without target metadata on a username mutation.
    return target === undefined && driverFields === undefined;
  }

  if (candidate.cause && candidate.cause !== error) {
    return isUsernameUniqueConflict(candidate.cause);
  }

  return false;
}

function throwUsernameTaken(): never {
  throw APIError.from("BAD_REQUEST", {
    code: "USERNAME_IS_ALREADY_TAKEN",
    message: USERNAME_TAKEN_ERROR_MESSAGE,
  });
}

type AdapterFactory = ReturnType<typeof prismaAdapter>;
type BetterAuthDbAdapter = ReturnType<AdapterFactory>;

function wrapAdapterWithUsernameConflictHandling<
  T extends Omit<BetterAuthDbAdapter, "transaction"> & {
    transaction?: BetterAuthDbAdapter["transaction"];
  },
>(adapter: T): T {
  const wrapped: T = {
    ...adapter,
    create: async (params) => {
      try {
        return await adapter.create(params);
      } catch (error) {
        if (
          params.model === "user" &&
          typeof params.data?.username === "string" &&
          isUsernameUniqueConflict(error)
        ) {
          throwUsernameTaken();
        }
        throw error;
      }
    },
    update: async (params) => {
      try {
        return await adapter.update(params);
      } catch (error) {
        if (
          params.model === "user" &&
          typeof params.update?.username === "string" &&
          isUsernameUniqueConflict(error)
        ) {
          throwUsernameTaken();
        }
        throw error;
      }
    },
  };

  if (adapter.transaction) {
    const originalTransaction = adapter.transaction.bind(adapter);
    wrapped.transaction = (callback) =>
      originalTransaction((tx) =>
        callback(wrapAdapterWithUsernameConflictHandling(tx)),
      );
  }

  return wrapped;
}

function createAuthDatabaseAdapter(): AdapterFactory {
  const baseFactory = prismaAdapter(prisma, {
    provider: "postgresql",
  });

  return (options) =>
    wrapAdapterWithUsernameConflictHandling(baseFactory(options));
}

const baseURL = getRequiredEnv("BETTER_AUTH_URL");

type AuthInstanceOptions = {
  emailAndPasswordEnabled: boolean;
  socialProviders: {
    discord: { clientId: string; clientSecret: string; enabled: boolean };
    github: { clientId: string; clientSecret: string; enabled: boolean };
    google: { clientId: string; clientSecret: string; enabled: boolean };
  };
  oauth2Configs: GenericOAuthConfig[];
};

function createAuthInstance(options: AuthInstanceOptions) {
  return betterAuth({
    baseURL,
    secret: getRequiredEnv("BETTER_AUTH_SECRET"),
    database: createAuthDatabaseAdapter(),
    session: {
      freshAge: SESSION_FRESH_AGE_SECONDS,
    },
    advanced: {
      ipAddress: getIpAddressConfig(),
    },
    user: {
      additionalFields: {
        username: {
          type: "string",
          required: true,
          // OAuth 注册时 better-auth 先按这里的定义校验提供方资料，之后才运行
          // create.before；资料里没有 username，缺少默认值会直接报 username is
          // required。空串由 create.before 视为未提供，生成用户名并标记待设置。
          defaultValue: "",
          returned: true,
          unique: true,
          sortable: true,
          validator: {
            input: usernameSchema,
          },
          transform: {
            input(value) {
              return typeof value === "string"
                ? normalizeUsername(value)
                : value;
            },
          },
        },
        // Both flags are owned by the database hooks below. Without
        // `input: false`, update-user let a client set them directly.
        usernameNeedsSetup: {
          type: "boolean",
          required: false,
          returned: true,
          defaultValue: false,
          input: false,
        },
        usernameAutoAdjusted: {
          type: "boolean",
          required: false,
          returned: true,
          defaultValue: false,
          input: false,
        },
      },
      deleteUser: {
        enabled: true,
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        assertUserInputWithinBounds(ctx.path, ctx.body);
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const providedUsername =
              typeof user.username === "string" ? user.username : undefined;
            const { username, usernameNeedsSetup, usernameAutoAdjusted } =
              await resolveCreatedUsername({
                providedUsername,
                seed: user.email?.split("@")[0] || user.name || "user",
                findUserByUsername: async (candidate) =>
                  prisma.user.findUnique({
                    where: { username: candidate },
                    select: { id: true },
                  }),
              });

            const normalizedName =
              typeof user.name === "string" ? normalizeUserName(user.name) : "";
            const sanitizedImage =
              typeof user.image === "string"
                ? (sanitizeOAuthImageUrl(user.image) ?? null)
                : user.image;

            return {
              data: {
                ...user,
                name: normalizedName || username,
                image: sanitizedImage,
                username,
                usernameNeedsSetup,
                usernameAutoAdjusted,
              },
            };
          },
        },
        update: {
          before: async (user, context) => {
            const updates: Record<string, unknown> = {};
            let hasUpdates = false;

            if (typeof user.name === "string") {
              const normalizedName = normalizeUserName(user.name);
              if (!normalizedName) {
                throw APIError.from("BAD_REQUEST", {
                  code: "INVALID_USER_INPUT",
                  message: "Name is required.",
                });
              }
              updates.name = normalizedName;
              hasUpdates = true;
            }

            if (typeof user.username === "string") {
              const username = normalizeUsername(user.username);
              if (!isValidUsername(username)) {
                throw APIError.from("BAD_REQUEST", {
                  code: "INVALID_USER_INPUT",
                  message: "Invalid username.",
                });
              }

              const existingUser = await prisma.user.findUnique({
                where: { username },
              });
              const currentUserId = context?.context.session?.session.userId;

              if (existingUser && existingUser.id !== currentUserId) {
                throwUsernameTaken();
              }

              updates.username = username;
              updates.usernameNeedsSetup = false;
              updates.usernameAutoAdjusted = false;
              hasUpdates = true;
            }

            if (!hasUpdates) {
              return;
            }

            return {
              data: {
                ...user,
                ...updates,
              },
            };
          },
        },
      },
    },
    emailAndPassword: {
      enabled: options.emailAndPasswordEnabled,
    },
    account: {
      accountLinking: {
        enabled: true,
        allowDifferentEmails: true,
        disableImplicitLinking: true,
        trustedProviders: [...TRUSTED_LINK_PROVIDERS],
      },
    },
    socialProviders: {
      discord: {
        clientId: options.socialProviders.discord.clientId,
        clientSecret: options.socialProviders.discord.clientSecret,
        scope: ["identify", "email"],
        enabled: options.socialProviders.discord.enabled,
      },
      github: {
        clientId: options.socialProviders.github.clientId,
        clientSecret: options.socialProviders.github.clientSecret,
        enabled: options.socialProviders.github.enabled,
      },
      google: {
        clientId: options.socialProviders.google.clientId,
        clientSecret: options.socialProviders.google.clientSecret,
        enabled: options.socialProviders.google.enabled,
      },
    },
    plugins: [
      nextCookies(),
      genericOAuth({
        config: options.oauth2Configs.map((provider) => ({
          ...provider,
          // Preserve the legacy /api/auth/oauth2/callback/:id URI registered on
          // existing GitLab / Linux.do / Watcha OAuth apps across better-auth 1.7.
          redirectURI:
            provider.redirectURI ??
            `${baseURL.replace(/\/+$/, "")}/api/auth/oauth2/callback/${provider.providerId}`,
        })),
      }),
      passkey({
        rpName: "Token Arena",
        origin: new URL(baseURL).origin,
        authenticatorSelection: {
          residentKey: "required",
          userVerification: "required",
        },
        registration: { requireSession: true },
        authentication: {
          afterVerification({ verification }) {
            if (!verification.authenticationInfo.userVerified) {
              throw APIError.from("UNAUTHORIZED", {
                code: "PASSKEY_USER_VERIFICATION_REQUIRED",
                message: "Verify your identity with your passkey to sign in.",
              });
            }
          },
        },
      }),
    ],
  });
}

export const auth = createAuthInstance({
  emailAndPasswordEnabled: isSelfHosted,
  socialProviders: {
    discord: {
      clientId: process.env.DISCORD_CLIENT_ID || "",
      clientSecret: process.env.DISCORD_CLIENT_SECRET || "",
      enabled: isProduction && isSocialProviderEnabled("discord"),
    },
    github: {
      clientId: process.env.GITHUB_CLIENT_ID || "",
      clientSecret: process.env.GITHUB_CLIENT_SECRET || "",
      enabled: isProduction && isSocialProviderEnabled("github"),
    },
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID || "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
      enabled: isProduction && isSocialProviderEnabled("google"),
    },
  },
  oauth2Configs: isProduction ? getEnabledOAuth2ProviderConfigs() : [],
});

type AuthInstance = typeof auth;

let cachedDynamicAuth: {
  fingerprint: string;
  instance: AuthInstance;
} | null = null;

function buildAuthConfigFingerprint(settings: RuntimeSettings): string {
  return JSON.stringify([
    settings.authMode,
    settings.oauth.discord.clientId,
    settings.oauth.discord.clientSecret,
    settings.oauth.github.clientId,
    settings.oauth.github.clientSecret,
    settings.oauth.google.clientId,
    settings.oauth.google.clientSecret,
    settings.oauth.gitlab.baseUrl,
    settings.oauth.gitlab.clientId,
    settings.oauth.gitlab.clientSecret,
    settings.oauth.linuxdo.clientId,
    settings.oauth.linuxdo.clientSecret,
    settings.oauth.watcha.clientId,
    settings.oauth.watcha.clientSecret,
  ]);
}

export function invalidateAuthInstanceCache() {
  cachedDynamicAuth = null;
}

export async function getDynamicAuth(): Promise<AuthInstance> {
  const settings = await getRuntimeSettings();
  const fingerprint = buildAuthConfigFingerprint(settings);

  if (cachedDynamicAuth && cachedDynamicAuth.fingerprint === fingerprint) {
    return cachedDynamicAuth.instance;
  }

  const isProductionMode = settings.authMode === "production";
  const isSelfHostedMode = settings.authMode === "self-hosted";

  const instance = createAuthInstance({
    emailAndPasswordEnabled: isSelfHostedMode,
    socialProviders: {
      discord: {
        clientId: settings.oauth.discord.clientId,
        clientSecret: settings.oauth.discord.clientSecret,
        enabled:
          isProductionMode &&
          Boolean(
            settings.oauth.discord.clientId &&
              settings.oauth.discord.clientSecret,
          ),
      },
      github: {
        clientId: settings.oauth.github.clientId,
        clientSecret: settings.oauth.github.clientSecret,
        enabled:
          isProductionMode &&
          Boolean(
            settings.oauth.github.clientId &&
              settings.oauth.github.clientSecret,
          ),
      },
      google: {
        clientId: settings.oauth.google.clientId,
        clientSecret: settings.oauth.google.clientSecret,
        enabled:
          isProductionMode &&
          Boolean(
            settings.oauth.google.clientId &&
              settings.oauth.google.clientSecret,
          ),
      },
    },
    oauth2Configs: isProductionMode
      ? getEnabledOAuth2ProviderConfigsFromSettings(settings)
      : [],
  });

  cachedDynamicAuth = { fingerprint, instance };
  return instance;
}
