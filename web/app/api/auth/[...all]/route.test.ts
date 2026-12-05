import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn<(request: Request) => Promise<Response>>(),
  post: vi.fn<(request: Request) => Promise<Response>>(),
}));

vi.mock("@/lib/auth", () => ({
  auth: {},
}));

vi.mock("better-auth/next-js", () => ({
  toNextJsHandler: () => ({
    GET: mocks.get,
    POST: mocks.post,
  }),
}));

import { GET, POST } from "./route";

describe("/api/auth/[...all] route", () => {
  beforeEach(() => {
    mocks.get.mockReset().mockResolvedValue(new Response("ok"));
    mocks.post.mockReset().mockResolvedValue(new Response("ok"));
  });

  it("rewrites legacy /api/auth/oauth2/callback/:id GET requests to /api/auth/callback/:id", async () => {
    const request = new Request(
      "https://token.yishiguji.com/api/auth/oauth2/callback/gitlab?code=abc&state=xyz",
      {
        headers: { cookie: "better-auth.state=123" },
      },
    );

    await GET(request);

    expect(mocks.get).toHaveBeenCalledOnce();
    const forwarded = mocks.get.mock.calls[0]?.[0];
    expect(forwarded?.url).toBe(
      "https://token.yishiguji.com/api/auth/callback/gitlab?code=abc&state=xyz",
    );
    expect(forwarded?.headers.get("cookie")).toBe("better-auth.state=123");
  });

  it("passes non-legacy auth routes through untouched", async () => {
    const request = new Request(
      "https://token.yishiguji.com/api/auth/sign-in/social",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "github" }),
      },
    );

    await POST(request);

    expect(mocks.post).toHaveBeenCalledOnce();
    expect(mocks.post.mock.calls[0]?.[0]).toBe(request);
  });
});
