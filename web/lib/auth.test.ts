import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

type MemoryTable = Record<string, unknown>[];
type Auth = typeof import("@/lib/auth").auth;

const BASE_URL = "http://localhost:3000";

const mocks = vi.hoisted(() => ({
  db: {} as Record<
    "user" | "session" | "account" | "verification" | "passkey",
    MemoryTable
  >,
}));

vi.mock("better-auth/adapters/prisma", async () => {
  const { memoryAdapter } = await import("better-auth/adapters/memory");
  return { prismaAdapter: () => memoryAdapter(mocks.db) };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: { where: { username: string } }) =>
        mocks.db.user.find((user) => user.username === where.username) ?? null,
    },
  },
}));

const githubProfile = {
  id: 583231,
  login: "octocat",
  name: "The Octocat",
  email: "octocat@github.example",
  avatar_url: "https://avatars.githubusercontent.com/u/583231",
};

async function fakeGitHubFetch(input: RequestInfo | URL) {
  const url = input instanceof Request ? input.url : String(input);

  switch (url) {
    case "https://github.com/login/oauth/access_token":
      return Response.json({
        access_token: "gho_test",
        token_type: "bearer",
        scope: "read:user,user:email",
      });
    case "https://api.github.com/user":
      return Response.json(githubProfile);
    case "https://api.github.com/user/emails":
      return Response.json([
        { email: githubProfile.email, primary: true, verified: true },
      ]);
    default:
      throw new Error(`Unexpected request to ${url}`);
  }
}

// auth 模块在加载时读取环境变量，切换模式需要清掉模块缓存后重新导入。
async function loadAuth(authMode: "production" | "self-hosted") {
  vi.resetModules();
  vi.stubEnv("AUTH_MODE", authMode);
  vi.stubEnv("BETTER_AUTH_URL", BASE_URL);
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-with-at-least-32-characters");
  vi.stubEnv("GITHUB_CLIENT_ID", "github-client-id");
  vi.stubEnv("GITHUB_CLIENT_SECRET", "github-client-secret");
  const { auth } = await import("@/lib/auth");
  return auth;
}

function toCookieHeader(response: Response) {
  return response.headers
    .getSetCookie()
    .filter((cookie) => {
      const [pair, ...attrs] = cookie.split(";").map((part) => part.trim());
      if (!pair) {
        return false;
      }
      const separatorIndex = pair.indexOf("=");
      const value = separatorIndex >= 0 ? pair.slice(separatorIndex + 1) : "";
      if (!value) {
        return false;
      }
      return !attrs.some((attr) => /^max-age\s*=\s*0$/i.test(attr));
    })
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

async function signInWithGitHub(auth: Auth) {
  const signIn = await auth.handler(
    new Request(`${BASE_URL}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL },
      body: JSON.stringify({
        provider: "github",
        callbackURL: "/zh/usage",
        newUserCallbackURL: "/zh/settings/account",
      }),
    }),
  );
  const { url } = (await signIn.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");

  return auth.handler(
    new Request(
      `${BASE_URL}/api/auth/callback/github?code=test-code&state=${state}`,
      { headers: { cookie: toCookieHeader(signIn) } },
    ),
  );
}

beforeEach(() => {
  mocks.db.user = [];
  mocks.db.session = [];
  mocks.db.account = [];
  mocks.db.verification = [];
  mocks.db.passkey = [];
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("GitHub OAuth sign-in", () => {
  let auth: Auth;

  // 首次加载 better-auth 依赖树较慢，可能超过单个用例 5 秒的超时。
  beforeAll(async () => {
    vi.stubGlobal("fetch", fakeGitHubFetch);
    auth = await loadAuth("production");
  }, 60_000);

  it("creates a new user and sends them to set up a username", async () => {
    const callback = await signInWithGitHub(auth);

    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/zh/settings/account");
    expect(mocks.db.user).toEqual([
      expect.objectContaining({
        email: githubProfile.email,
        username: "octocat",
        usernameNeedsSetup: true,
        usernameAutoAdjusted: false,
      }),
    ]);

    const session = await auth.handler(
      new Request(`${BASE_URL}/api/auth/get-session`, {
        headers: { cookie: toCookieHeader(callback) },
      }),
    );
    await expect(session.json()).resolves.toMatchObject({
      user: { username: "octocat", usernameNeedsSetup: true },
    });
  });

  it("clears the setup flag once the new user picks a username", async () => {
    const callback = await signInWithGitHub(auth);
    const update = await auth.handler(
      new Request(`${BASE_URL}/api/auth/update-user`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          cookie: toCookieHeader(callback),
        },
        body: JSON.stringify({ name: "The Octocat", username: "the.octocat" }),
      }),
    );

    expect(update.status).toBe(200);
    expect(mocks.db.user).toEqual([
      expect.objectContaining({
        username: "the.octocat",
        usernameNeedsSetup: false,
      }),
    ]);
  });

  it("sends a returning user to the usage page", async () => {
    await signInWithGitHub(auth);
    const callback = await signInWithGitHub(auth);

    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/zh/usage");
    expect(mocks.db.user).toHaveLength(1);
  });

  it("only starts passkey enrollment after OAuth sign-in", async () => {
    const url = `${BASE_URL}/api/auth/passkey/generate-register-options`;
    const anonymous = await auth.handler(new Request(url));
    expect(anonymous.status).toBe(401);

    const callback = await signInWithGitHub(auth);
    const enrollment = await auth.handler(
      new Request(url, { headers: { cookie: toCookieHeader(callback) } }),
    );

    expect(enrollment.status).toBe(200);
    await expect(enrollment.json()).resolves.toMatchObject({
      challenge: expect.any(String),
      rp: { id: "localhost" },
      authenticatorSelection: {
        residentKey: "required",
        userVerification: "required",
      },
    });
    expect(mocks.db.passkey).toHaveLength(0);
  });

  it("only lists and removes passkeys belonging to the signed-in account", async () => {
    const callback = await signInWithGitHub(auth);
    const cookie = toCookieHeader(callback);
    mocks.db.passkey.push(
      { id: "own-key", userId: mocks.db.user[0].id },
      { id: "other-key", userId: "another-user" },
    );

    const list = await auth.handler(
      new Request(`${BASE_URL}/api/auth/passkey/list-user-passkeys`, {
        headers: { cookie },
      }),
    );
    expect(list.status).toBe(200);
    await expect(list.json()).resolves.toEqual([
      expect.objectContaining({ id: "own-key" }),
    ]);

    const remove = (id: string) =>
      auth.handler(
        new Request(`${BASE_URL}/api/auth/passkey/delete-passkey`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: BASE_URL,
            cookie,
          },
          body: JSON.stringify({ id }),
        }),
      );

    expect((await remove("other-key")).status).toBe(401);
    expect((await remove("own-key")).status).toBe(200);
    expect(mocks.db.passkey.map((key) => key.id)).toEqual(["other-key"]);
  });

  it("enrolls a passkey and uses it to sign into the existing OAuth account", async () => {
    const oauthCookie = toCookieHeader(await signInWithGitHub(auth));
    const userId = mocks.db.user[0].id;
    const { privateKey, publicKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    const { x, y } = publicKey.export({ format: "jwk" });
    if (!x || !y) throw new Error("Missing test credential coordinates");

    // CBOR COSE_Key for an ES256 credential: kty=EC2, alg=ES256, crv=P-256.
    const cose = Buffer.concat([
      Buffer.from("a5010203262001215820", "hex"),
      Buffer.from(x, "base64url"),
      Buffer.from("225820", "hex"),
      Buffer.from(y, "base64url"),
    ]);
    const credentialBytes = Buffer.from("test-passkey");
    const credentialID = credentialBytes.toString("base64url");
    const rpIdHash = createHash("sha256").update("localhost").digest();
    const options = await auth.handler(
      new Request(`${BASE_URL}/api/auth/passkey/generate-register-options`, {
        headers: { cookie: oauthCookie },
      }),
    );
    expect(options.status).toBe(200);
    const { challenge } = (await options.json()) as { challenge: string };
    const registrationData = Buffer.concat([
      rpIdHash,
      Buffer.from([0x45, 0, 0, 0, 0]),
      Buffer.alloc(16), // AAGUID for an anonymous authenticator
      Buffer.from([0, credentialBytes.length]),
      credentialBytes,
      cose,
    ]);
    // CBOR attestation object: { fmt: "none", attStmt: {}, authData }.
    const attestation = Buffer.concat([
      Buffer.from(
        "a363666d74646e6f6e656761747453746d74a0686175746844617461",
        "hex",
      ),
      Buffer.from([0x58, registrationData.length]),
      registrationData,
    ]);
    const registered = await auth.handler(
      new Request(`${BASE_URL}/api/auth/passkey/verify-registration`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          cookie: `${oauthCookie}; ${toCookieHeader(options)}`,
        },
        body: JSON.stringify({
          response: {
            id: credentialID,
            rawId: credentialID,
            type: "public-key",
            response: {
              attestationObject: attestation.toString("base64url"),
              clientDataJSON: Buffer.from(
                JSON.stringify({
                  type: "webauthn.create",
                  challenge,
                  origin: BASE_URL,
                }),
              ).toString("base64url"),
            },
          },
        }),
      }),
    );
    expect(registered.status).toBe(200);
    expect(mocks.db.passkey).toEqual([
      expect.objectContaining({ userId, credentialID }),
    ]);

    const authenticate = async (flags: number) => {
      const options = await auth.handler(
        new Request(
          `${BASE_URL}/api/auth/passkey/generate-authenticate-options`,
        ),
      );
      expect(options.status).toBe(200);
      const { challenge } = (await options.json()) as { challenge: string };
      const clientData = Buffer.from(
        JSON.stringify({ type: "webauthn.get", challenge, origin: BASE_URL }),
      );
      const authenticatorData = Buffer.concat([
        rpIdHash,
        Buffer.from([flags, 0, 0, 0, 1]),
      ]);
      const signature = sign(
        "sha256",
        Buffer.concat([
          authenticatorData,
          createHash("sha256").update(clientData).digest(),
        ]),
        privateKey,
      );

      return auth.handler(
        new Request(`${BASE_URL}/api/auth/passkey/verify-authentication`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: BASE_URL,
            cookie: toCookieHeader(options),
          },
          body: JSON.stringify({
            response: {
              id: credentialID,
              rawId: credentialID,
              type: "public-key",
              response: {
                authenticatorData: authenticatorData.toString("base64url"),
                clientDataJSON: clientData.toString("base64url"),
                signature: signature.toString("base64url"),
              },
            },
          }),
        }),
      );
    };

    // Presence alone must not create a passwordless session; UV adds bit 2.
    // @better-auth/passkey 1.7 enforces requireUserVerification at verification time (400).
    expect((await authenticate(0x01)).status).toBe(400);
    expect(mocks.db.session).toHaveLength(1);
    const authenticated = await authenticate(0x05);
    expect(authenticated.status).toBe(200);
    await expect(authenticated.json()).resolves.toMatchObject({
      user: { id: userId },
    });
    expect(toCookieHeader(authenticated)).toContain("session_token=");
    expect(mocks.db.user).toHaveLength(1);
  });
});

describe("email sign-up", () => {
  let auth: Auth;

  beforeAll(async () => {
    auth = await loadAuth("self-hosted");
  }, 60_000);

  it("keeps the username the user chose", async () => {
    const response = await auth.handler(
      new Request(`${BASE_URL}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE_URL },
        body: JSON.stringify({
          name: "Alice",
          email: "alice@example.com",
          password: "correct-horse-battery",
          username: "Alice_01",
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.db.user).toEqual([
      expect.objectContaining({
        username: "alice_01",
        usernameNeedsSetup: false,
        usernameAutoAdjusted: false,
      }),
    ]);
  });

  it("rejects an oversized email before it seeds username generation", async () => {
    // Without a username, the local part seeds generation. Its separator trim
    // used to take seconds on a long `_._` run that does not reach the end.
    const started = performance.now();
    const response = await auth.handler(
      new Request(`${BASE_URL}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE_URL },
        body: JSON.stringify({
          name: "Mallory",
          email: `a${"_.".repeat(100_000)}b@example.com`,
          password: "correct-horse-battery",
        }),
      }),
    );

    expect(response.status).toBe(400);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(mocks.db.user).toHaveLength(0);
  });
});

describe("update-user", () => {
  let auth: Auth;

  async function signUp() {
    const response = await auth.handler(
      new Request(`${BASE_URL}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE_URL },
        body: JSON.stringify({
          name: "Alice",
          email: "alice@example.com",
          password: "correct-horse-battery",
        }),
      }),
    );
    expect(response.status).toBe(200);
    return toCookieHeader(response);
  }

  function updateUser(cookie: string, body: Record<string, unknown>) {
    return auth.handler(
      new Request(`${BASE_URL}/api/auth/update-user`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          cookie,
        },
        body: JSON.stringify(body),
      }),
    );
  }

  beforeAll(async () => {
    auth = await loadAuth("self-hosted");
  }, 60_000);

  it("refuses to let a client set the username flags", async () => {
    const cookie = await signUp();
    expect(mocks.db.user[0]).toMatchObject({ usernameNeedsSetup: true });

    expect(
      (await updateUser(cookie, { usernameAutoAdjusted: true })).status,
    ).toBe(400);
    // A falsy value is dropped rather than written.
    expect(
      (await updateUser(cookie, { name: "Alice", usernameNeedsSetup: false }))
        .status,
    ).toBe(200);
    expect(mocks.db.user[0]).toMatchObject({
      usernameNeedsSetup: true,
      usernameAutoAdjusted: false,
    });
  });

  it("rejects an arbitrary profile image and an oversized name", async () => {
    const cookie = await signUp();

    expect(
      (await updateUser(cookie, { image: "https://tracker.example/p.gif" }))
        .status,
    ).toBe(400);
    expect((await updateUser(cookie, { name: "x".repeat(51) })).status).toBe(
      400,
    );
    expect(mocks.db.user[0]).toMatchObject({ name: "Alice" });
    expect(mocks.db.user[0]?.image ?? null).toBeNull();
  });
});

describe("OAuth account linking (explicit only)", () => {
  let auth: Auth;
  let gitlabProfile: Record<string, unknown> = {};
  let watchaProfile: Record<string, unknown> = {};

  async function fakeProviderFetch(input: RequestInfo | URL) {
    const url = input instanceof Request ? input.url : String(input);

    switch (url) {
      case "https://gitlab.example.com/oauth/token":
        return Response.json({ access_token: "gl_test", token_type: "bearer" });
      case "https://gitlab.example.com/api/v4/user":
        return Response.json(gitlabProfile);
      case "https://watcha.cn/oauth/api/token":
        return Response.json({ access_token: "wa_test", token_type: "bearer" });
      case "https://watcha.cn/oauth/api/userinfo?access_token=wa_test":
        return Response.json(watchaProfile);
      default:
        return fakeGitHubFetch(input);
    }
  }

  async function signInWithGitLab() {
    const signIn = await auth.handler(
      new Request(`${BASE_URL}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE_URL },
        body: JSON.stringify({
          provider: "gitlab",
          callbackURL: "/zh/usage",
          errorCallbackURL: "/zh/login",
        }),
      }),
    );
    const { url } = (await signIn.json()) as { url: string };
    const authUrl = new URL(url);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(
      `${BASE_URL}/api/auth/oauth2/callback/gitlab`,
    );
    const state = authUrl.searchParams.get("state");

    return auth.handler(
      new Request(
        `${BASE_URL}/api/auth/callback/gitlab?code=test-code&state=${state}`,
        { headers: { cookie: toCookieHeader(signIn) } },
      ),
    );
  }

  async function explicitLinkProvider(
    sessionCookie: string,
    provider: "gitlab" | "watcha",
  ) {
    const start = await auth.handler(
      new Request(`${BASE_URL}/api/auth/link-social`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          cookie: sessionCookie,
        },
        body: JSON.stringify({
          provider,
          callbackURL: "/zh/settings/authentication",
          errorCallbackURL: "/zh/settings/authentication",
        }),
      }),
    );
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    const state = new URL(url).searchParams.get("state");

    return auth.handler(
      new Request(
        `${BASE_URL}/api/auth/callback/${provider}?code=test-code&state=${state}`,
        {
          headers: {
            cookie: `${sessionCookie}; ${toCookieHeader(start)}`,
          },
        },
      ),
    );
  }

  async function sessionUserId(response: Response) {
    const session = await auth.handler(
      new Request(`${BASE_URL}/api/auth/get-session`, {
        headers: { cookie: toCookieHeader(response) },
      }),
    );
    const body = (await session.json()) as { user?: { id: string } } | null;
    return body?.user?.id ?? null;
  }

  beforeAll(async () => {
    vi.stubGlobal("fetch", fakeProviderFetch);
    vi.stubEnv("GITLAB_BASE_URL", "https://gitlab.example.com");
    vi.stubEnv("GITLAB_CLIENT_ID", "gitlab-client-id");
    vi.stubEnv("GITLAB_CLIENT_SECRET", "gitlab-client-secret");
    vi.stubEnv("WATCHA_CLIENT_ID", "watcha-client-id");
    vi.stubEnv("WATCHA_CLIENT_SECRET", "watcha-client-secret");
    vi.stubEnv("BETTER_AUTH_IP_ADDRESS_HEADERS", "cf-connecting-ip, x-real-ip");
    vi.stubEnv("BETTER_AUTH_TRUSTED_PROXIES", "10.0.0.0/8");
    auth = await loadAuth("production");
  }, 60_000);

  it("configures advanced.ipAddress from env and enforces 15m freshAge for account deletion", async () => {
    expect(auth.options.advanced?.ipAddress).toEqual({
      ipAddressHeaders: ["cf-connecting-ip", "x-real-ip"],
      trustedProxies: ["10.0.0.0/8"],
    });
    expect(auth.options.session?.freshAge).toBe(60 * 15);

    const callback = await signInWithGitHub(auth);
    const cookie = toCookieHeader(callback);

    // Backdate the session past 15 minutes so it is no longer fresh.
    const sessionRecord = mocks.db.session[0];
    if (!sessionRecord) {
      throw new Error("Expected created session");
    }
    sessionRecord.createdAt = new Date(Date.now() - 20 * 60 * 1000);

    const staleDelete = await auth.handler(
      new Request(`${BASE_URL}/api/auth/delete-user`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
          cookie,
        },
        body: JSON.stringify({}),
      }),
    );
    expect(staleDelete.status).toBe(400);
    expect(mocks.db.user).toHaveLength(1);
  });

  it("blocks implicit linking on unauthenticated GitLab sign-in (confirmed or unconfirmed)", async () => {
    const victim = await sessionUserId(await signInWithGitHub(auth));
    expect(victim).not.toBeNull();

    for (const confirmedAt of [null, "2026-01-01T00:00:00Z"]) {
      gitlabProfile = {
        id: 999,
        username: "mallory",
        name: "Mallory",
        email: githubProfile.email,
        confirmed_at: confirmedAt,
      };
      const callback = await signInWithGitLab();

      expect(await sessionUserId(callback)).toBeNull();
      expect(
        mocks.db.account.filter((account) => account.providerId === "gitlab"),
      ).toEqual([]);
    }
  });

  it("allows an authenticated user to explicitly link Watcha and GitLab from settings", async () => {
    const githubCallback = await signInWithGitHub(auth);
    const sessionCookie = toCookieHeader(githubCallback);
    const ownerId = mocks.db.user[0]?.id;

    watchaProfile = {
      statusCode: 200,
      data: {
        user_id: 77,
        nickname: "OctoWatcha",
        avatar_url: "https://watcha.cn/octo.png",
      },
    };
    const watchaLink = await explicitLinkProvider(sessionCookie, "watcha");
    expect(watchaLink.status).toBe(302);
    expect(watchaLink.headers.get("location")).toBe(
      "/zh/settings/authentication",
    );

    gitlabProfile = {
      id: 1000,
      username: "octocat",
      name: "The Octocat",
      email: githubProfile.email,
      confirmed_at: null,
    };
    const gitlabLink = await explicitLinkProvider(sessionCookie, "gitlab");
    expect(gitlabLink.status).toBe(302);
    expect(gitlabLink.headers.get("location")).toBe(
      "/zh/settings/authentication",
    );

    expect(
      mocks.db.account
        .filter((account) => account.userId === ownerId)
        .map((account) => account.providerId)
        .sort(),
    ).toEqual(["github", "gitlab", "watcha"]);
  });
});

describe("Linux.do OAuth sign-up", () => {
  let auth: Auth;
  let linuxdoProfile: Record<string, unknown> = {};

  async function fakeLinuxdoFetch(input: RequestInfo | URL) {
    const url = input instanceof Request ? input.url : String(input);

    switch (url) {
      case "https://connect.linux.do/oauth2/token":
        return Response.json({ access_token: "ld_test", token_type: "bearer" });
      case "https://connect.linux.do/api/user":
        return Response.json(linuxdoProfile);
      default:
        throw new Error(`Unexpected request to ${url}`);
    }
  }

  async function signInWithLinuxdo() {
    const signIn = await auth.handler(
      new Request(`${BASE_URL}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE_URL },
        body: JSON.stringify({
          provider: "linuxdo",
          callbackURL: "/zh/usage",
          errorCallbackURL: "/zh/login",
        }),
      }),
    );
    const { url } = (await signIn.json()) as { url: string };
    const authUrl = new URL(url);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(
      `${BASE_URL}/api/auth/oauth2/callback/linuxdo`,
    );
    const state = authUrl.searchParams.get("state");

    return auth.handler(
      new Request(
        `${BASE_URL}/api/auth/callback/linuxdo?code=test-code&state=${state}`,
        { headers: { cookie: toCookieHeader(signIn) } },
      ),
    );
  }

  beforeAll(async () => {
    vi.stubGlobal("fetch", fakeLinuxdoFetch);
    vi.stubEnv("LINUXDO_CLIENT_ID", "linuxdo-client-id");
    vi.stubEnv("LINUXDO_CLIENT_SECRET", "linuxdo-client-secret");
    auth = await loadAuth("production");
  }, 60_000);

  it("signs up a user whose Linux.do username has a dash", async () => {
    // Validation of the raw `username` used to reject this before the create
    // hook ran, and the callback bounced back to the login page.
    linuxdoProfile = {
      id: 42,
      username: "foo-bar",
      name: "",
      email: "foo@example.com",
    };

    const callback = await signInWithLinuxdo();

    expect(callback.headers.get("location")).toBe("/zh/usage");
    expect(mocks.db.user).toEqual([
      expect.objectContaining({
        name: "foo-bar",
        username: "foo.bar",
        usernameNeedsSetup: false,
      }),
    ]);
  });
});

describe("dynamic auth hot-reload", () => {
  it("caches instance for unchanged settings and rebuilds when authMode or OAuth settings change", async () => {
    vi.resetModules();
    vi.stubEnv("AUTH_MODE", "self-hosted");
    vi.stubEnv("BETTER_AUTH_URL", BASE_URL);
    vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-with-at-least-32-characters");
    vi.stubEnv("GITHUB_CLIENT_ID", "");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "");
    vi.stubEnv("GITLAB_BASE_URL", "");
    vi.stubEnv("GITLAB_CLIENT_ID", "");
    vi.stubEnv("GITLAB_CLIENT_SECRET", "");

    const { getDynamicAuth, invalidateAuthInstanceCache } = await import(
      "@/lib/auth"
    );
    const { getRuntimeSettings, invalidateSystemSettingsCache } = await import(
      "@/lib/system-settings"
    );
    const {
      getEnabledLoginProvidersFromSettings,
      getEnabledOAuth2ProviderConfigsFromSettings,
    } = await import("@/lib/auth-providers");

    invalidateSystemSettingsCache();
    invalidateAuthInstanceCache();

    const first = await getDynamicAuth();
    const second = await getDynamicAuth();
    expect(second).toBe(first);
    expect(first.options.emailAndPassword?.enabled).toBe(true);

    // Switch to production mode with GitHub + GitLab configured at runtime.
    vi.stubEnv("AUTH_MODE", "production");
    vi.stubEnv("GITHUB_CLIENT_ID", "gh-live-id");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "gh-live-secret");
    vi.stubEnv("GITLAB_BASE_URL", "https://git.internal.example/");
    vi.stubEnv("GITLAB_CLIENT_ID", "gl-live-id");
    vi.stubEnv("GITLAB_CLIENT_SECRET", "gl-live-secret");
    invalidateSystemSettingsCache();

    const third = await getDynamicAuth();
    expect(third).not.toBe(first);
    expect(third.options.emailAndPassword?.enabled).toBe(false);
    expect(third.options.socialProviders?.github).toMatchObject({
      clientId: "gh-live-id",
      clientSecret: "gh-live-secret",
      enabled: true,
    });

    const settings = await getRuntimeSettings();
    const providers = getEnabledLoginProvidersFromSettings(settings);
    expect(providers.map((p) => p.id)).toEqual(
      expect.arrayContaining(["github", "gitlab"]),
    );

    const oauth2Configs = getEnabledOAuth2ProviderConfigsFromSettings(settings);
    const gitlabConfig = oauth2Configs.find((c) => c.providerId === "gitlab");
    expect(gitlabConfig).toMatchObject({
      authorizationUrl: "https://git.internal.example/oauth/authorize",
      tokenUrl: "https://git.internal.example/oauth/token",
      userInfoUrl: "https://git.internal.example/api/v4/user",
      clientId: "gl-live-id",
      clientSecret: "gl-live-secret",
    });

    // Manual cache invalidation forces a fresh instance even when settings match.
    invalidateAuthInstanceCache();
    const fourth = await getDynamicAuth();
    expect(fourth).not.toBe(third);
  }, 60_000);
});
