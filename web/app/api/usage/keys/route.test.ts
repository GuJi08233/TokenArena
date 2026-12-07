import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getOptionalSession: vi.fn(),
  createUsageApiKey: vi.fn(),
  listUsageApiKeys: vi.fn(),
  updateUsageApiKey: vi.fn(),
  deleteUsageApiKey: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/usage/api-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/usage/api-keys")>();
  return {
    ...actual,
    createUsageApiKey: mocks.createUsageApiKey,
    listUsageApiKeys: mocks.listUsageApiKeys,
    updateUsageApiKey: mocks.updateUsageApiKey,
    deleteUsageApiKey: mocks.deleteUsageApiKey,
  };
});

import {
  resetRateLimiters,
  USAGE_KEY_CREATE_RATE_LIMIT,
} from "@/lib/rate-limit";
import {
  MAX_ACTIVE_USAGE_API_KEYS,
  UsageApiKeyLimitError,
} from "@/lib/usage/api-keys";
import { DELETE, PATCH } from "./[id]/route";
import { GET, POST } from "./route";

function jsonRequest(
  method: string,
  body: string,
  headers: Record<string, string> = {},
) {
  return new Request("https://example.com/api/usage/keys", {
    method,
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

describe("usage key routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimiters();
    mocks.getOptionalSession.mockResolvedValue({ user: { id: "user-1" } });
  });

  it("sets Cache-Control: no-store on GET responses", async () => {
    mocks.listUsageApiKeys.mockResolvedValueOnce([{ id: "key-1" }]);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("blocks cross-site CSRF requests on POST, PATCH, and DELETE with 403", async () => {
    const csrfHeaders = {
      "sec-fetch-site": "cross-site",
      origin: "https://evil.example",
    };

    const postRes = await POST(
      jsonRequest("POST", JSON.stringify({ name: "CLI" }), csrfHeaders),
    );
    expect(postRes.status).toBe(403);

    const patchRes = await PATCH(
      jsonRequest("PATCH", JSON.stringify({ name: "CLI" }), csrfHeaders),
      { params: Promise.resolve({ id: "key-1" }) } as never,
    );
    expect(patchRes.status).toBe(403);

    const deleteRes = await DELETE(
      new Request("https://example.com/api/usage/keys/key-1", {
        method: "DELETE",
        headers: csrfHeaders,
      }),
      { params: Promise.resolve({ id: "key-1" }) } as never,
    );
    expect(deleteRes.status).toBe(403);
    expect(mocks.deleteUsageApiKey).not.toHaveBeenCalled();
  });

  it("blocks non-JSON Content-Type on POST and PATCH with 415", async () => {
    const postRes = await POST(
      new Request("https://example.com/api/usage/keys", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ name: "CLI" }),
      }),
    );
    expect(postRes.status).toBe(415);

    const patchRes = await PATCH(
      new Request("https://example.com/api/usage/keys/key-1", {
        method: "PATCH",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "name=CLI",
      }),
      { params: Promise.resolve({ id: "key-1" }) } as never,
    );
    expect(patchRes.status).toBe(415);
  });

  it("answers 400 instead of 500 for a malformed or invalid key body", async () => {
    // `schema.parse(await request.json())` threw on both.
    for (const body of ["{not json", JSON.stringify({ name: "" })]) {
      const response = await POST(jsonRequest("POST", body));

      expect(response.status).toBe(400);
    }
    expect(mocks.createUsageApiKey).not.toHaveBeenCalled();
  });

  it("creates a key from a valid body with Cache-Control: no-store", async () => {
    mocks.createUsageApiKey.mockResolvedValue({
      apiKey: { id: "key-1" },
      rawKey: "ta_raw",
    });

    const response = await POST(
      jsonRequest("POST", JSON.stringify({ name: " CLI " })),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.createUsageApiKey).toHaveBeenCalledWith("user-1", "CLI");
  });

  it("answers 400 for an update without any field", async () => {
    const response = await PATCH(jsonRequest("PATCH", "{}"), {
      params: Promise.resolve({ id: "key-1" }),
    } as never);

    expect(response.status).toBe(400);
    expect(mocks.updateUsageApiKey).not.toHaveBeenCalled();
  });

  it("answers 409 when creating or re-enabling a key exceeds the active key limit", async () => {
    mocks.createUsageApiKey.mockRejectedValueOnce(
      new UsageApiKeyLimitError(MAX_ACTIVE_USAGE_API_KEYS),
    );
    const createRes = await POST(
      jsonRequest("POST", JSON.stringify({ name: "Overflow" })),
    );

    expect(createRes.status).toBe(409);
    await expect(createRes.json()).resolves.toEqual({
      error: "API_KEY_LIMIT_REACHED",
      maxActiveKeys: MAX_ACTIVE_USAGE_API_KEYS,
    });

    mocks.updateUsageApiKey.mockRejectedValueOnce(
      new UsageApiKeyLimitError(MAX_ACTIVE_USAGE_API_KEYS),
    );
    const patchRes = await PATCH(
      jsonRequest("PATCH", JSON.stringify({ status: "active" })),
      {
        params: Promise.resolve({ id: "key-1" }),
      } as never,
    );

    expect(patchRes.status).toBe(409);
    await expect(patchRes.json()).resolves.toEqual({
      error: "API_KEY_LIMIT_REACHED",
      maxActiveKeys: MAX_ACTIVE_USAGE_API_KEYS,
    });
  });

  it("rate limits excessive key creation requests with 429 and Retry-After", async () => {
    mocks.createUsageApiKey.mockResolvedValue({
      apiKey: { id: "key-1" },
      rawKey: "ta_raw",
    });

    const allowedResponses = await Promise.all(
      Array.from({ length: USAGE_KEY_CREATE_RATE_LIMIT.limit }, (_, i) =>
        POST(jsonRequest("POST", JSON.stringify({ name: `Key ${i}` }))),
      ),
    );
    for (const res of allowedResponses) {
      expect(res.status).toBe(200);
    }

    const blocked = await POST(
      jsonRequest("POST", JSON.stringify({ name: "Key too many" })),
    );

    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(
      1,
    );
    await expect(blocked.json()).resolves.toMatchObject({
      error: "RATE_LIMITED",
    });
  });
});
