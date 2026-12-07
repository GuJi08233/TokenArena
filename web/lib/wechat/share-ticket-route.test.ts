import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetRateLimiters,
  WECHAT_SHARE_TICKET_RATE_LIMIT,
} from "@/lib/rate-limit";

const mocks = vi.hoisted(() => ({
  getOptionalSession: vi.fn(),
  findUnique: vi.fn(),
  isWechatShareConfigured: vi.fn(),
  createWechatProfileShareTicketPayload: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: mocks.findUnique,
    },
  },
}));

vi.mock("@/lib/wechat/share-server", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/wechat/share-server")
  >("@/lib/wechat/share-server");

  return {
    ...actual,
    isWechatShareConfigured: mocks.isWechatShareConfigured,
    createWechatProfileShareTicketPayload:
      mocks.createWechatProfileShareTicketPayload,
  };
});

function buildJsonPost(
  body: unknown = { source: "chat", locale: "zh" },
  headers: Record<string, string> = {},
) {
  return new Request(
    "https://example.com/api/integrations/wechat/share-ticket",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    },
  );
}

describe("wechat share ticket route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimiters();
  });

  it("rejects cross-site CSRF requests with 403", async () => {
    const { POST } = await import(
      "@/app/api/integrations/wechat/share-ticket/route"
    );
    const response = await POST(
      buildJsonPost(
        { source: "chat", locale: "zh" },
        { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
      ),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "FORBIDDEN_ORIGIN",
    });
  });

  it("rejects non-JSON Content-Type with 415", async () => {
    mocks.getOptionalSession.mockResolvedValue({ user: { id: "user_1" } });

    const { POST } = await import(
      "@/app/api/integrations/wechat/share-ticket/route"
    );
    const response = await POST(
      new Request("https://example.com/api/integrations/wechat/share-ticket", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ source: "chat", locale: "zh" }),
      }),
    );

    expect(response.status).toBe(415);
  });

  it("returns 401 when unauthenticated", async () => {
    mocks.getOptionalSession.mockResolvedValue(null);

    const { POST } = await import(
      "@/app/api/integrations/wechat/share-ticket/route"
    );
    const response = await POST(buildJsonPost());

    expect(response.status).toBe(401);
  });

  it("returns 403 when public profile is disabled", async () => {
    mocks.getOptionalSession.mockResolvedValue({
      user: { id: "user_1" },
    });
    mocks.isWechatShareConfigured.mockReturnValue(true);
    mocks.findUnique.mockResolvedValue({
      name: "Alice",
      username: "alice",
      usagePreference: {
        bio: null,
        publicProfileEnabled: false,
        locale: "zh",
      },
    });

    const { POST } = await import(
      "@/app/api/integrations/wechat/share-ticket/route"
    );
    const response = await POST(buildJsonPost());

    expect(response.status).toBe(403);
  });

  it("returns share payload with no-store header for a public profile", async () => {
    mocks.getOptionalSession.mockResolvedValue({
      user: { id: "user_1" },
    });
    mocks.isWechatShareConfigured.mockReturnValue(true);
    mocks.findUnique.mockResolvedValue({
      name: "Alice",
      username: "alice",
      usagePreference: {
        bio: "Hello",
        publicProfileEnabled: true,
        locale: "zh",
      },
    });
    mocks.createWechatProfileShareTicketPayload.mockResolvedValue({
      appid: "wx_app_123",
      ticket: "ticket_123",
      url: "https://tokenarena.example/zh/u/alice",
      title: "Alice 的 Token Arena 主页",
      desc: "Hello",
      thumburl: "https://tokenarena.example/logo_green.svg",
      source: "chat",
      timeout: 30000,
    });

    const { POST } = await import(
      "@/app/api/integrations/wechat/share-ticket/route"
    );
    const response = await POST(buildJsonPost());

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({
      appid: "wx_app_123",
      ticket: "ticket_123",
      url: "https://tokenarena.example/zh/u/alice",
    });
  });

  it("sanitizes upstream 502 errors so internal IP/Zod details are never leaked", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    mocks.getOptionalSession.mockResolvedValue({ user: { id: "user_1" } });
    mocks.isWechatShareConfigured.mockReturnValue(true);
    mocks.findUnique.mockResolvedValue({
      name: "Alice",
      username: "alice",
      usagePreference: { bio: null, publicProfileEnabled: true, locale: "en" },
    });
    mocks.createWechatProfileShareTicketPayload.mockRejectedValue(
      new Error("WECHAT_ACCESS_TOKEN_ERR_40164: invalid ip 203.0.113.10"),
    );

    const { POST } = await import(
      "@/app/api/integrations/wechat/share-ticket/route"
    );
    const response = await POST(buildJsonPost());

    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "WECHAT_SHARE_FAILED",
    });
    expect(consoleErrorSpy).toHaveBeenCalledOnce();
    consoleErrorSpy.mockRestore();
  });

  it("rate limits excessive share-ticket requests per user with 429", async () => {
    mocks.getOptionalSession.mockResolvedValue({ user: { id: "user_rl" } });
    mocks.isWechatShareConfigured.mockReturnValue(true);
    mocks.findUnique.mockResolvedValue({
      name: "Alice",
      username: "alice",
      usagePreference: { bio: null, publicProfileEnabled: true, locale: "en" },
    });
    mocks.createWechatProfileShareTicketPayload.mockResolvedValue({
      appid: "wx_app_123",
      ticket: "ticket_123",
      url: "https://tokenarena.example/en/u/alice",
      title: "Alice's Token Arena profile",
      desc: "See their AI usage stats",
      thumburl: "https://tokenarena.example/logo_green.svg",
      source: "chat",
      timeout: 30000,
    });

    const { POST } = await import(
      "@/app/api/integrations/wechat/share-ticket/route"
    );

    for (let i = 0; i < WECHAT_SHARE_TICKET_RATE_LIMIT.limit; i++) {
      expect((await POST(buildJsonPost())).status).toBe(200);
    }

    const blocked = await POST(buildJsonPost());
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(
      1,
    );
  });
});
