import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn<(request: Request) => Promise<Response>>(),
  post: vi.fn<(request: Request) => Promise<Response>>(),
}));

vi.mock("@/lib/auth", () => {
  const mockAuth = {};
  return {
    auth: mockAuth,
    getDynamicAuth: async () => mockAuth,
  };
});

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

  it("rejects POST requests whose declared content-length exceeds 64 KiB", async () => {
    const request = new Request(
      "https://token.yishiguji.com/api/auth/sign-up/email",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(65 * 1024),
        },
        body: "{}",
      },
    );

    const response = await POST(request);

    expect(response.status).toBe(413);
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("rejects streamed POST bodies exceeding 64 KiB without content-length", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(65 * 1024));
        controller.close();
      },
    });
    const request = new Request(
      "https://token.yishiguji.com/api/auth/update-user",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit,
    );

    const response = await POST(request);

    expect(response.status).toBe(413);
    expect(mocks.post).not.toHaveBeenCalled();
  });
});
