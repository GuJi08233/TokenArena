import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildWechatProfileSharePayload,
  createWechatProfileShareTicketPayload,
  getWechatAccessToken,
  resetWechatAccessTokenCache,
} from "./share-server";

describe("wechat share server utilities", () => {
  const env = {
    APP_ORIGIN: process.env.APP_ORIGIN,
    NEXT_PUBLIC_APP_ORIGIN: process.env.NEXT_PUBLIC_APP_ORIGIN,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    WECHAT_OPEN_APP_ID: process.env.WECHAT_OPEN_APP_ID,
    WECHAT_OPEN_APP_SECRET: process.env.WECHAT_OPEN_APP_SECRET,
  };

  beforeEach(() => {
    delete process.env.APP_ORIGIN;
    process.env.NEXT_PUBLIC_APP_ORIGIN = "https://tokenarena.example";
    process.env.WECHAT_OPEN_APP_ID = "wx_app_123";
    process.env.WECHAT_OPEN_APP_SECRET = "secret_123";
    resetWechatAccessTokenCache();
  });

  afterEach(() => {
    process.env.APP_ORIGIN = env.APP_ORIGIN;
    process.env.NEXT_PUBLIC_APP_ORIGIN = env.NEXT_PUBLIC_APP_ORIGIN;
    process.env.BETTER_AUTH_URL = env.BETTER_AUTH_URL;
    process.env.WECHAT_OPEN_APP_ID = env.WECHAT_OPEN_APP_ID;
    process.env.WECHAT_OPEN_APP_SECRET = env.WECHAT_OPEN_APP_SECRET;
    resetWechatAccessTokenCache();
    vi.restoreAllMocks();
  });

  it("builds a zh profile share payload with absolute URLs", () => {
    const payload = buildWechatProfileSharePayload({
      appid: "wx_app_123",
      ticket: "ticket_123",
      locale: "zh",
      username: "alice",
      displayName: "Alice",
      bio: "一个热爱 AI 的人",
      source: "timeline",
    });

    expect(payload).toEqual({
      appid: "wx_app_123",
      ticket: "ticket_123",
      url: "https://tokenarena.example/zh/u/alice",
      title: "Alice 的 Token Arena 主页",
      desc: "一个热爱 AI 的人",
      thumburl: "https://tokenarena.example/logo_green.svg",
      source: "timeline",
      timeout: 30000,
    });
  });

  it("fetches stable_token via POST body with timeout and reuses cached token", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: "access_token_1",
          expires_in: 7200,
        }),
        { status: 200 },
      ),
    );

    await expect(getWechatAccessToken(fetchMock)).resolves.toBe(
      "access_token_1",
    );
    await expect(getWechatAccessToken(fetchMock)).resolves.toBe(
      "access_token_1",
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.weixin.qq.com/cgi-bin/stable_token",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          grant_type: "client_credential",
          appid: "wx_app_123",
          secret: "secret_123",
        }),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it.each([
    40001, 42001,
  ])("clears cached token and retries once on WeChat errcode %d", async (errcode) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ access_token: "stale_token", expires_in: 7200 }),
      )
      .mockResolvedValueOnce(
        Response.json({ errcode, errmsg: "invalid credential" }),
      )
      .mockResolvedValueOnce(
        Response.json({ access_token: "fresh_token", expires_in: 7200 }),
      )
      .mockResolvedValueOnce(Response.json({ ticket: "ticket_fresh" }));

    const payload = await createWechatProfileShareTicketPayload(
      {
        username: "alice",
        displayName: "Alice",
        locale: "en",
        source: "chat",
      },
      fetchMock,
    );

    expect(payload.ticket).toBe("ticket_fresh");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[1]?.[0]).toContain("access_token=stale_token");
    expect(fetchMock.mock.calls[3]?.[0]).toContain("access_token=fresh_token");
  });
});
