import type { OAuth2Tokens } from "better-auth/oauth2";
import type {
  GenericOAuthConfig,
  GenericOAuthUserInfo,
} from "better-auth/plugins/generic-oauth";
import { resolveAuthMode } from "./auth-config";
import { toUsernameCandidate } from "./auth-username.server";
import type { RuntimeSettings } from "./system-settings";

const OAUTH_USERINFO_TIMEOUT_MS = 8_000;

export function sanitizeOAuthImageUrl(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

type ProviderEnvName =
  | "DISCORD_CLIENT_ID"
  | "DISCORD_CLIENT_SECRET"
  | "GITHUB_CLIENT_ID"
  | "GITHUB_CLIENT_SECRET"
  | "GITLAB_BASE_URL"
  | "GITLAB_CLIENT_ID"
  | "GITLAB_CLIENT_SECRET"
  | "GOOGLE_CLIENT_ID"
  | "GOOGLE_CLIENT_SECRET"
  | "LINUXDO_CLIENT_ID"
  | "LINUXDO_CLIENT_SECRET"
  | "WATCHA_CLIENT_ID"
  | "WATCHA_CLIENT_SECRET";

type ProviderCredentials = {
  clientId: ProviderEnvName;
  clientSecret: ProviderEnvName;
};

type ProviderBase = {
  label: string;
  credentials: ProviderCredentials;
};

type SocialProviderDefinition = ProviderBase & {
  id: "discord" | "github" | "google";
  kind: "social";
};

type OAuth2ProviderDefinition = ProviderBase & {
  id: "gitlab" | "linuxdo" | "watcha";
  kind: "oauth2";
  scopes: string[];
  baseUrl?: ProviderEnvName;
  authorizationUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  redirectURI?: string;
  pkce?: boolean;
  getUserInfo?: (
    tokens: OAuth2Tokens,
    env?: NodeJS.ProcessEnv,
    baseUrlOverride?: string,
  ) => Promise<GenericOAuthUserInfo | null>;
  mapProfileToUser?: (profile: Record<string, unknown>) => {
    name?: string;
    username?: string;
    image?: string;
  };
};

export type LoginProvider = Pick<
  SocialProviderDefinition | OAuth2ProviderDefinition,
  "id" | "kind" | "label"
>;

async function getWatchaUserInfo(tokens: OAuth2Tokens) {
  if (!tokens.accessToken) {
    return null;
  }

  const response = await fetch(
    `https://watcha.cn/oauth/api/userinfo?access_token=${encodeURIComponent(tokens.accessToken)}`,
    {
      signal: AbortSignal.timeout(OAUTH_USERINFO_TIMEOUT_MS),
    },
  );

  if (!response.ok) {
    return null;
  }

  const data = (await response.json()) as {
    statusCode: number;
    data?: {
      user_id: number;
      nickname: string;
      avatar_url?: string;
    };
  };

  if (!data.data || data.statusCode !== 200) {
    return null;
  }

  return {
    id: String(data.data.user_id),
    name: data.data.nickname,
    image: sanitizeOAuthImageUrl(data.data.avatar_url),
    // Watcha shares no email. A synthesized address is verified by nobody, and
    // better-auth links an existing account on a verified email match, so it
    // must not be reported as verified.
    email: `${data.data.user_id}@watcha.local`,
    emailVerified: false,
  };
}

/**
 * Shape a Linux.do profile for sign-up.
 *
 * Linux.do has no custom user-info mapping, so better-auth receives the raw
 * profile, `username` included, and validates that field against local
 * username rules before the create hook can replace it. Linux.do allows
 * characters ours do not, so a name like `foo-bar` failed sign-up outright.
 * The username is rewritten to a valid candidate, or left out so the hook
 * generates one. A profile without a display name falls back to the
 * username, because better-auth refuses a sign-up without a name.
 */
export function mapLinuxdoProfile(profile: Record<string, unknown>) {
  const username =
    typeof profile.username === "string" ? profile.username.trim() : "";
  const name = typeof profile.name === "string" ? profile.name.trim() : "";
  const image = sanitizeOAuthImageUrl(
    profile.image ?? profile.avatar_url ?? profile.picture,
  );

  return {
    name: name || username || undefined,
    username: toUsernameCandidate(username) ?? undefined,
    image,
  };
}

async function getGitLabUserInfo(
  tokens: OAuth2Tokens,
  env = process.env,
  baseUrlOverride?: string,
) {
  const baseUrl = (baseUrlOverride ?? getEnvValue("GITLAB_BASE_URL", env))
    ?.trim()
    .replace(/\/+$/, "");
  if (!baseUrl) {
    return null;
  }

  const response = await fetch(`${baseUrl}/api/v4/user`, {
    headers: {
      Authorization: `Bearer ${tokens.accessToken}`,
    },
    signal: AbortSignal.timeout(OAUTH_USERINFO_TIMEOUT_MS),
  });

  if (!response.ok) {
    return null;
  }

  const data = (await response.json()) as {
    id: number | string;
    name?: string | null;
    username?: string | null;
    avatar_url?: string | null;
    email?: string | null;
    public_email?: string | null;
    confirmed_at?: string | null;
  };

  const id = String(data.id);
  const profileEmail = data.email || data.public_email;

  return {
    id,
    name: data.name || data.username || "GitLab User",
    image: sanitizeOAuthImageUrl(data.avatar_url),
    email: profileEmail || `${id}@gitlab.local`,
    // better-auth links an existing account whose email matches a verified
    // provider email. A self-managed GitLab with "soft" or "off" email
    // confirmation lets users sign in before confirming, so an address GitLab
    // returns is only verified once `confirmed_at` says so; otherwise any
    // GitLab user could claim someone else's email and take over their account.
    emailVerified: Boolean(profileEmail && data.confirmed_at),
  };
}

const socialProviderDefinitions: readonly SocialProviderDefinition[] = [
  {
    id: "discord",
    kind: "social",
    label: "Discord",
    credentials: {
      clientId: "DISCORD_CLIENT_ID",
      clientSecret: "DISCORD_CLIENT_SECRET",
    },
  },
  {
    id: "github",
    kind: "social",
    label: "GitHub",
    credentials: {
      clientId: "GITHUB_CLIENT_ID",
      clientSecret: "GITHUB_CLIENT_SECRET",
    },
  },
  {
    id: "google",
    kind: "social",
    label: "Google",
    credentials: {
      clientId: "GOOGLE_CLIENT_ID",
      clientSecret: "GOOGLE_CLIENT_SECRET",
    },
  },
] as const;

const oauth2ProviderDefinitions: readonly OAuth2ProviderDefinition[] = [
  {
    id: "gitlab",
    kind: "oauth2",
    label: "GitLab",
    credentials: {
      clientId: "GITLAB_CLIENT_ID",
      clientSecret: "GITLAB_CLIENT_SECRET",
    },
    baseUrl: "GITLAB_BASE_URL",
    scopes: ["read_user"],
    getUserInfo: getGitLabUserInfo,
  },
  {
    id: "linuxdo",
    kind: "oauth2",
    label: "Linux.do",
    credentials: {
      clientId: "LINUXDO_CLIENT_ID",
      clientSecret: "LINUXDO_CLIENT_SECRET",
    },
    authorizationUrl: "https://connect.linux.do/oauth2/authorize",
    tokenUrl: "https://connect.linux.do/oauth2/token",
    userInfoUrl: "https://connect.linux.do/api/user",
    scopes: ["read"],
    mapProfileToUser: mapLinuxdoProfile,
  },
  {
    id: "watcha",
    kind: "oauth2",
    label: "Watcha",
    credentials: {
      clientId: "WATCHA_CLIENT_ID",
      clientSecret: "WATCHA_CLIENT_SECRET",
    },
    authorizationUrl: "https://watcha.cn/oauth/authorize",
    tokenUrl: "https://watcha.cn/oauth/api/token",
    userInfoUrl: "https://watcha.cn/oauth/api/userinfo",
    scopes: ["read"],
    getUserInfo: getWatchaUserInfo,
  },
] as const;

const providerDefinitions = [
  ...socialProviderDefinitions,
  ...oauth2ProviderDefinitions,
] as const;

function getEnvValue(
  name: ProviderEnvName,
  env = process.env,
): string | undefined {
  return env[name];
}

function hasProviderCredentials(
  credentials: ProviderCredentials,
  env = process.env,
): boolean {
  return Boolean(
    getEnvValue(credentials.clientId, env) &&
      getEnvValue(credentials.clientSecret, env),
  );
}

function resolveProviderBaseUrl(
  name: ProviderEnvName | undefined,
  env = process.env,
): string | null {
  if (!name) {
    return null;
  }

  const value = getEnvValue(name, env)?.trim();
  return value ? value.replace(/\/+$/, "") : null;
}

function hasOAuth2ProviderConfig(
  provider: OAuth2ProviderDefinition,
  env = process.env,
): boolean {
  if (!hasProviderCredentials(provider.credentials, env)) {
    return false;
  }

  if (provider.baseUrl) {
    return Boolean(resolveProviderBaseUrl(provider.baseUrl, env));
  }

  return Boolean(
    provider.authorizationUrl?.trim() &&
      provider.tokenUrl?.trim() &&
      provider.userInfoUrl?.trim(),
  );
}

function getProviderCredentials(
  credentials: ProviderCredentials,
  env = process.env,
): { clientId: string; clientSecret: string } | null {
  const clientId = getEnvValue(credentials.clientId, env);
  const clientSecret = getEnvValue(credentials.clientSecret, env);

  if (!clientId || !clientSecret) {
    return null;
  }

  return {
    clientId,
    clientSecret,
  };
}

export function getEnabledLoginProviders(env = process.env): LoginProvider[] {
  if (resolveAuthMode(env.AUTH_MODE) !== "production") {
    return [];
  }

  return providerDefinitions.reduce<LoginProvider[]>((acc, provider) => {
    const isEnabled =
      provider.kind === "social"
        ? hasProviderCredentials(provider.credentials, env)
        : hasOAuth2ProviderConfig(provider, env);
    if (isEnabled) {
      acc.push({ id: provider.id, kind: provider.kind, label: provider.label });
    }
    return acc;
  }, []);
}

export function isSocialProviderEnabled(
  providerId: "discord" | "github" | "google",
  env = process.env,
): boolean {
  const provider = socialProviderDefinitions.find(
    (candidate) => candidate.id === providerId,
  );

  return provider ? hasProviderCredentials(provider.credentials, env) : false;
}

export function getEnabledOAuth2ProviderConfigs(
  env = process.env,
): GenericOAuthConfig[] {
  return oauth2ProviderDefinitions.flatMap((provider) => {
    if (!hasOAuth2ProviderConfig(provider, env)) {
      return [];
    }

    const credentials = getProviderCredentials(provider.credentials, env);
    const baseUrl = resolveProviderBaseUrl(provider.baseUrl, env);
    if (!credentials) {
      return [];
    }

    const authorizationUrl =
      provider.authorizationUrl ?? `${baseUrl}/oauth/authorize`;
    const tokenUrl = provider.tokenUrl ?? `${baseUrl}/oauth/token`;
    const userInfoUrl = provider.userInfoUrl ?? `${baseUrl}/api/v4/user`;
    const getUserInfoFn = provider.getUserInfo;
    const getUserInfo = getUserInfoFn
      ? (tokens: OAuth2Tokens) => getUserInfoFn(tokens, env)
      : undefined;

    return [
      {
        providerId: provider.id,
        authorizationUrl,
        tokenUrl,
        userInfoUrl,
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
        scopes: provider.scopes,
        redirectURI: provider.redirectURI,
        pkce: provider.pkce,
        getUserInfo,
        mapProfileToUser: provider.mapProfileToUser,
      } satisfies GenericOAuthConfig,
    ];
  });
}

function resolveRuntimeOAuth2BaseUrl(
  provider: OAuth2ProviderDefinition,
  settings: RuntimeSettings,
): string | null {
  if (provider.id === "gitlab") {
    const trimmed = settings.oauth.gitlab.baseUrl.trim();
    return trimmed ? trimmed.replace(/\/+$/, "") : null;
  }

  return null;
}

function hasRuntimeSocialCredentials(
  provider: SocialProviderDefinition,
  settings: RuntimeSettings,
): boolean {
  const creds = settings.oauth[provider.id];
  return Boolean(creds.clientId.trim() && creds.clientSecret.trim());
}

function hasRuntimeOAuth2Config(
  provider: OAuth2ProviderDefinition,
  settings: RuntimeSettings,
): boolean {
  const creds = settings.oauth[provider.id];
  if (!creds.clientId.trim() || !creds.clientSecret.trim()) {
    return false;
  }

  if (provider.baseUrl) {
    return Boolean(resolveRuntimeOAuth2BaseUrl(provider, settings));
  }

  return Boolean(
    provider.authorizationUrl?.trim() &&
      provider.tokenUrl?.trim() &&
      provider.userInfoUrl?.trim(),
  );
}

export function getEnabledLoginProvidersFromSettings(
  settings: RuntimeSettings,
): LoginProvider[] {
  if (settings.authMode !== "production") {
    return [];
  }

  return providerDefinitions.reduce<LoginProvider[]>((acc, provider) => {
    const isEnabled =
      provider.kind === "social"
        ? hasRuntimeSocialCredentials(provider, settings)
        : hasRuntimeOAuth2Config(provider, settings);
    if (isEnabled) {
      acc.push({ id: provider.id, kind: provider.kind, label: provider.label });
    }
    return acc;
  }, []);
}

export function getEnabledOAuth2ProviderConfigsFromSettings(
  settings: RuntimeSettings,
): GenericOAuthConfig[] {
  return oauth2ProviderDefinitions.flatMap((provider) => {
    if (!hasRuntimeOAuth2Config(provider, settings)) {
      return [];
    }

    const creds = settings.oauth[provider.id];
    const clientId = creds.clientId.trim();
    const clientSecret = creds.clientSecret.trim();
    if (!clientId || !clientSecret) {
      return [];
    }

    const baseUrl = resolveRuntimeOAuth2BaseUrl(provider, settings);
    const authorizationUrl =
      provider.authorizationUrl ?? `${baseUrl}/oauth/authorize`;
    const tokenUrl = provider.tokenUrl ?? `${baseUrl}/oauth/token`;
    const userInfoUrl = provider.userInfoUrl ?? `${baseUrl}/api/v4/user`;
    const getUserInfoFn = provider.getUserInfo;
    const getUserInfo = getUserInfoFn
      ? (tokens: OAuth2Tokens) =>
          getUserInfoFn(tokens, process.env, baseUrl ?? undefined)
      : undefined;

    return [
      {
        providerId: provider.id,
        authorizationUrl,
        tokenUrl,
        userInfoUrl,
        clientId,
        clientSecret,
        scopes: provider.scopes,
        redirectURI: provider.redirectURI,
        pkce: provider.pkce,
        getUserInfo,
        mapProfileToUser: provider.mapProfileToUser,
      } satisfies GenericOAuthConfig,
    ];
  });
}
