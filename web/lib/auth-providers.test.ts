import type { OAuth2Tokens } from "better-auth/oauth2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAuthMode } from "./auth-config";
import {
  getEnabledLoginProviders,
  getEnabledOAuth2ProviderConfigs,
  isSocialProviderEnabled,
  mapLinuxdoProfile,
  sanitizeOAuthImageUrl,
} from "./auth-providers";

const tokens = { accessToken: "access-token" } as OAuth2Tokens;

const gitlabEnv = {
  GITLAB_BASE_URL: "https://gitlab.example.com/",
  GITLAB_CLIENT_ID: "gitlab-id",
  GITLAB_CLIENT_SECRET: "gitlab-secret",
};

const watchaEnv = {
  WATCHA_CLIENT_ID: "watcha-id",
  WATCHA_CLIENT_SECRET: "watcha-secret",
};

function env(values: Record<string, string>): NodeJS.ProcessEnv {
  return { NODE_ENV: "test", ...values };
}

function getUserInfo(values: Record<string, string>, customTokens = tokens) {
  const [config] = getEnabledOAuth2ProviderConfigs(env(values));
  return config?.getUserInfo?.(customTokens);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveAuthMode", () => {
  it("defaults to self-hosted and validates explicit modes", () => {
    expect(resolveAuthMode(undefined)).toBe("self-hosted");
    expect(resolveAuthMode("   ")).toBe("self-hosted");
    expect(resolveAuthMode("self-hosted")).toBe("self-hosted");
    expect(resolveAuthMode("production")).toBe("production");
    expect(() => resolveAuthMode("prod")).toThrow(/Invalid AUTH_MODE/);
  });
});

describe("getEnabledLoginProviders", () => {
  it("lists only providers whose configuration is complete in production mode", () => {
    expect(
      getEnabledLoginProviders(
        env({
          AUTH_MODE: "production",
          GITHUB_CLIENT_ID: "github-id",
          GITHUB_CLIENT_SECRET: "github-secret",
          GOOGLE_CLIENT_ID: "google-id",
          GITLAB_CLIENT_ID: "gitlab-id",
          GITLAB_CLIENT_SECRET: "gitlab-secret",
          ...watchaEnv,
        }),
      ),
    ).toEqual([
      { id: "github", kind: "social", label: "GitHub" },
      { id: "watcha", kind: "oauth2", label: "Watcha" },
    ]);
  });

  it("returns no OAuth login providers in self-hosted mode even if credentials exist", () => {
    expect(
      getEnabledLoginProviders(
        env({
          AUTH_MODE: "self-hosted",
          GITHUB_CLIENT_ID: "github-id",
          GITHUB_CLIENT_SECRET: "github-secret",
          ...watchaEnv,
        }),
      ),
    ).toEqual([]);

    expect(
      getEnabledLoginProviders(
        env({
          GITHUB_CLIENT_ID: "github-id",
          GITHUB_CLIENT_SECRET: "github-secret",
        }),
      ),
    ).toEqual([]);
  });
});

describe("isSocialProviderEnabled", () => {
  it("requires both the client id and the secret", () => {
    expect(
      isSocialProviderEnabled(
        "discord",
        env({ DISCORD_CLIENT_ID: "id", DISCORD_CLIENT_SECRET: "secret" }),
      ),
    ).toBe(true);
    expect(
      isSocialProviderEnabled("discord", env({ DISCORD_CLIENT_ID: "id" })),
    ).toBe(false);
  });
});

describe("getEnabledOAuth2ProviderConfigs", () => {
  it("derives GitLab endpoints from the configured base URL", () => {
    expect(getEnabledOAuth2ProviderConfigs(env(gitlabEnv))).toEqual([
      expect.objectContaining({
        providerId: "gitlab",
        authorizationUrl: "https://gitlab.example.com/oauth/authorize",
        tokenUrl: "https://gitlab.example.com/oauth/token",
        userInfoUrl: "https://gitlab.example.com/api/v4/user",
        clientId: "gitlab-id",
        clientSecret: "gitlab-secret",
        scopes: ["read_user"],
      }),
    ]);
  });

  it("keeps the fixed endpoints of hosted providers", () => {
    expect(
      getEnabledOAuth2ProviderConfigs(
        env({
          LINUXDO_CLIENT_ID: "linuxdo-id",
          LINUXDO_CLIENT_SECRET: "linuxdo-secret",
        }),
      ),
    ).toEqual([
      expect.objectContaining({
        providerId: "linuxdo",
        authorizationUrl: "https://connect.linux.do/oauth2/authorize",
        tokenUrl: "https://connect.linux.do/oauth2/token",
        userInfoUrl: "https://connect.linux.do/api/user",
      }),
    ]);
  });

  it("skips providers without credentials", () => {
    expect(getEnabledOAuth2ProviderConfigs(env({}))).toEqual([]);
  });
});

describe("GitLab user info", () => {
  it("maps the GitLab profile", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        id: 42,
        name: "Alice",
        username: "alice",
        avatar_url: "https://gitlab.example.com/alice.png",
        email: "alice@example.com",
        confirmed_at: "2026-01-01T00:00:00Z",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getUserInfo(gitlabEnv)).resolves.toEqual({
      id: "42",
      name: "Alice",
      image: "https://gitlab.example.com/alice.png",
      email: "alice@example.com",
      emailVerified: true,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://gitlab.example.com/api/v4/user",
      {
        headers: { Authorization: "Bearer access-token" },
        signal: expect.any(AbortSignal),
      },
    );
  });

  it("treats an unconfirmed GitLab email as unverified", async () => {
    // Self-managed instances with soft or no email confirmation let users sign
    // in before confirming, so the address alone proves nothing.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          id: 42,
          username: "mallory",
          email: "victim@example.com",
          public_email: "victim@example.com",
          confirmed_at: null,
        }),
      ),
    );

    await expect(getUserInfo(gitlabEnv)).resolves.toMatchObject({
      email: "victim@example.com",
      emailVerified: false,
    });
  });

  it("falls back to an immutable id-based placeholder email when the profile has none", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          id: 42,
          username: "alice",
          avatar_url: "javascript:alert(1)",
        }),
      ),
    );

    await expect(getUserInfo(gitlabEnv)).resolves.toEqual({
      id: "42",
      name: "alice",
      image: undefined,
      email: "42@gitlab.local",
      emailVerified: false,
    });
  });

  it("returns null when GitLab rejects the token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 401 })),
    );

    await expect(getUserInfo(gitlabEnv)).resolves.toBeNull();
  });
});

describe("Watcha user info", () => {
  it("maps the Watcha profile and URL-encodes the access token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        statusCode: 200,
        data: {
          user_id: 7,
          nickname: "Bob",
          avatar_url: "https://watcha.cn/bob.png",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      getUserInfo(watchaEnv, {
        accessToken: "tok+en&extra=1",
      } as OAuth2Tokens),
    ).resolves.toEqual({
      id: "7",
      name: "Bob",
      image: "https://watcha.cn/bob.png",
      email: "7@watcha.local",
      emailVerified: false,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://watcha.cn/oauth/api/userinfo?access_token=tok%2Ben%26extra%3D1",
      { signal: expect.any(AbortSignal) },
    );
  });

  it("returns null on HTTP error or Watcha API error", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(new Response("upstream error", { status: 502 })),
    );
    await expect(getUserInfo(watchaEnv)).resolves.toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ statusCode: 401 })),
    );
    await expect(getUserInfo(watchaEnv)).resolves.toBeNull();
  });

  it("strips non-http(s) avatar URLs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          statusCode: 200,
          data: {
            user_id: 7,
            nickname: "Bob",
            avatar_url: "data:text/html,<script>alert(1)</script>",
          },
        }),
      ),
    );

    await expect(getUserInfo(watchaEnv)).resolves.toMatchObject({
      image: undefined,
    });
  });
});

describe("Linux.do profile mapping", () => {
  it("rewrites a username our rules reject instead of failing sign-up", () => {
    expect(mapLinuxdoProfile({ username: "Foo-Bar", name: "Foo" })).toEqual({
      name: "Foo",
      username: "foo.bar",
    });
  });

  it("drops a username nothing usable remains of", () => {
    expect(mapLinuxdoProfile({ username: "-x-", name: "X" })).toEqual({
      name: "X",
      username: undefined,
    });
  });

  it("falls back to the username when there is no display name", () => {
    expect(mapLinuxdoProfile({ username: "neo", name: "" })).toEqual({
      name: "neo",
      username: "neo",
    });
  });

  it("validates image URLs to http/https", () => {
    expect(
      mapLinuxdoProfile({
        username: "neo",
        name: "Neo",
        avatar_url: "https://linux.do/avatar.png",
      }),
    ).toEqual({
      name: "Neo",
      username: "neo",
      image: "https://linux.do/avatar.png",
    });

    expect(
      mapLinuxdoProfile({
        username: "neo",
        name: "Neo",
        image: "javascript:alert(1)",
      }),
    ).toEqual({
      name: "Neo",
      username: "neo",
      image: undefined,
    });

    expect(sanitizeOAuthImageUrl("http://example.com/a.png")).toBe(
      "http://example.com/a.png",
    );
    expect(sanitizeOAuthImageUrl("ftp://example.com/a.png")).toBeUndefined();
  });

  it("is wired into the Linux.do provider config", () => {
    const [config] = getEnabledOAuth2ProviderConfigs(
      env({
        LINUXDO_CLIENT_ID: "linuxdo-id",
        LINUXDO_CLIENT_SECRET: "linuxdo-secret",
      }),
    );

    expect(config?.mapProfileToUser).toBe(mapLinuxdoProfile);
  });
});
