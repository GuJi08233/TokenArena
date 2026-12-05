import { passkey } from "@better-auth/passkey";
import { APIError, betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { isProduction, isSelfHosted } from "./auth-config";
import { assertUserInputWithinBounds } from "./auth-input-guard";
import {
  getEnabledOAuth2ProviderConfigs,
  isSocialProviderEnabled,
} from "./auth-providers";
import {
  normalizeUsername,
  USERNAME_TAKEN_ERROR_MESSAGE,
} from "./auth-username";
import { resolveCreatedUsername } from "./auth-username.server";
import { prisma } from "./prisma";
import { usernameSchema } from "./validators/auth";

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

const baseURL = getRequiredEnv("BETTER_AUTH_URL");

export const auth = betterAuth({
  baseURL,
  secret: getRequiredEnv("BETTER_AUTH_SECRET"),
  database: prismaAdapter(prisma, {
    provider: "postgresql",
  }),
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
            return typeof value === "string" ? normalizeUsername(value) : value;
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

          return {
            data: {
              ...user,
              username,
              usernameNeedsSetup,
              usernameAutoAdjusted,
            },
          };
        },
      },
      update: {
        before: async (user, context) => {
          if (typeof user.username !== "string") {
            return;
          }

          const username = normalizeUsername(user.username);
          const existingUser = await prisma.user.findUnique({
            where: { username },
          });
          const currentUserId = context?.context.session?.session.userId;

          if (existingUser && existingUser.id !== currentUserId) {
            throw APIError.from("BAD_REQUEST", {
              code: "USERNAME_IS_ALREADY_TAKEN",
              message: USERNAME_TAKEN_ERROR_MESSAGE,
            });
          }

          return {
            data: {
              ...user,
              username,
              usernameNeedsSetup: false,
              usernameAutoAdjusted: false,
            },
          };
        },
      },
    },
  },
  emailAndPassword: {
    enabled: isSelfHosted,
  },
  account: {
    accountLinking: {
      enabled: true,
      allowDifferentEmails: true,
    },
  },
  socialProviders: {
    discord: {
      clientId: process.env.DISCORD_CLIENT_ID || "",
      clientSecret: process.env.DISCORD_CLIENT_SECRET || "",
      scope: ["identify", "email"],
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
  plugins: [
    nextCookies(),
    genericOAuth({
      config: isProduction
        ? getEnabledOAuth2ProviderConfigs().map((provider) => ({
            ...provider,
            // Preserve the legacy /api/auth/oauth2/callback/:id URI registered on
            // existing GitLab / Linux.do / Watcha OAuth apps across better-auth 1.7.
            redirectURI:
              provider.redirectURI ??
              `${baseURL.replace(/\/+$/, "")}/api/auth/oauth2/callback/${provider.providerId}`,
          }))
        : [],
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
