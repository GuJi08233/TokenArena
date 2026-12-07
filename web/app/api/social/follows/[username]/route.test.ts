import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FOLLOW_MUTATION_RATE_LIMIT,
  resetSocialRouteGuards,
} from "@/lib/social/route-guards";

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  getOptionalSession: vi.fn(),
  synchronizeSocialAchievementsIfDue: vi.fn(),
  prisma: {
    user: { findUnique: vi.fn() },
    follow: {
      createMany: vi.fn(),
      deleteMany: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: mocks.after,
}));
vi.mock("@/lib/achievements/queries", () => ({
  synchronizeSocialAchievementsIfDue: mocks.synchronizeSocialAchievementsIfDue,
}));
vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));

import { DELETE, PATCH, POST } from "./route";

function context(username: string) {
  return { params: Promise.resolve({ username }) } as never;
}

function request(
  method: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
) {
  const headers: Record<string, string> = {
    ...(body === undefined ? {} : { "content-type": "application/json" }),
    ...extraHeaders,
  };
  return new Request("https://example.com/api/social/follows/bob", {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function target(publicProfileEnabled: boolean) {
  return {
    id: "user-bob",
    usagePreference: { publicProfileEnabled },
  };
}

async function runScheduledWork() {
  await Promise.all(mocks.after.mock.calls.map(([callback]) => callback()));
}

describe("follow route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSocialRouteGuards();
    mocks.getOptionalSession.mockResolvedValue({
      user: { id: "user-alice" },
    });
    mocks.prisma.user.findUnique.mockResolvedValue(target(true));
    mocks.synchronizeSocialAchievementsIfDue.mockResolvedValue(undefined);
  });

  it("requires a session", async () => {
    mocks.getOptionalSession.mockResolvedValue(null);

    const response = await POST(request("POST"), context("bob"));

    expect(response.status).toBe(401);
    expect(mocks.prisma.follow.createMany).not.toHaveBeenCalled();
  });

  it("rejects cross-origin requests on POST, DELETE, and PATCH", async () => {
    const crossOriginHeaders = {
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    };

    const postRes = await POST(
      request("POST", undefined, crossOriginHeaders),
      context("bob"),
    );
    expect(postRes.status).toBe(403);
    await expect(postRes.json()).resolves.toEqual({
      error: "FORBIDDEN_ORIGIN",
    });

    const deleteRes = await DELETE(
      request("DELETE", undefined, crossOriginHeaders),
      context("bob"),
    );
    expect(deleteRes.status).toBe(403);
    await expect(deleteRes.json()).resolves.toEqual({
      error: "FORBIDDEN_ORIGIN",
    });

    const patchRes = await PATCH(
      request("PATCH", { tag: "friend" }, crossOriginHeaders),
      context("bob"),
    );
    expect(patchRes.status).toBe(403);
    await expect(patchRes.json()).resolves.toEqual({
      error: "FORBIDDEN_ORIGIN",
    });

    expect(mocks.getOptionalSession).not.toHaveBeenCalled();
  });

  it("rejects non-JSON Content-Type on PATCH with 415", async () => {
    const response = await PATCH(
      new Request("https://example.com/api/social/follows/bob", {
        method: "PATCH",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ tag: "friend" }),
      }),
      context("bob"),
    );

    expect(response.status).toBe(415);
    await expect(response.json()).resolves.toEqual({
      error: "UNSUPPORTED_MEDIA_TYPE",
    });
    expect(mocks.prisma.follow.updateMany).not.toHaveBeenCalled();
  });

  it("refuses to follow a private profile or yourself", async () => {
    // A private profile answers like a missing user.
    mocks.prisma.user.findUnique.mockResolvedValueOnce(target(false));
    expect((await POST(request("POST"), context("bob"))).status).toBe(404);

    mocks.prisma.user.findUnique.mockResolvedValueOnce({
      ...target(true),
      id: "user-alice",
    });
    expect((await POST(request("POST"), context("alice"))).status).toBe(400);

    mocks.prisma.user.findUnique.mockResolvedValueOnce(null);
    expect((await POST(request("POST"), context("nobody"))).status).toBe(404);

    expect(mocks.prisma.follow.createMany).not.toHaveBeenCalled();
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("answers a new follow before re-evaluating both users", async () => {
    mocks.prisma.follow.createMany.mockResolvedValue({ count: 1 });

    const response = await POST(request("POST"), context("bob"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(mocks.prisma.follow.createMany).toHaveBeenCalledWith({
      data: [{ followerId: "user-alice", followingId: "user-bob" }],
      skipDuplicates: true,
    });
    // A failed award pass used to report a saved follow as failed.
    expect(mocks.synchronizeSocialAchievementsIfDue).not.toHaveBeenCalled();

    await runScheduledWork();
    expect(mocks.synchronizeSocialAchievementsIfDue.mock.calls).toEqual([
      ["user-alice"],
      ["user-bob"],
    ]);
  });

  it("does not replay anyone's history for a follow that already exists", async () => {
    mocks.prisma.follow.createMany.mockResolvedValue({ count: 0 });

    const response = await POST(request("POST"), context("bob"));

    expect(response.status).toBe(200);
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("schedules nothing after an unfollow", async () => {
    // Social awards are issued once each, so an unfollow cannot award
    // anything; scheduling a replay per unfollow let a follow toggle queue
    // full-history replays of every target.
    mocks.prisma.follow.deleteMany.mockResolvedValue({ count: 1 });

    const response = await DELETE(request("DELETE"), context("bob"));

    expect(response.status).toBe(200);
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("returns 404 on DELETE for a private profile when not following (no enumeration oracle)", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue(target(false));
    mocks.prisma.follow.deleteMany.mockResolvedValue({ count: 0 });

    const response = await DELETE(request("DELETE"), context("bob"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "NOT_FOUND" });
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("returns 200 on DELETE when unfollowing an existing follow of a private profile", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue(target(false));
    mocks.prisma.follow.deleteMany.mockResolvedValue({ count: 1 });

    const response = await DELETE(request("DELETE"), context("bob"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("answers 400 for an unknown follow tag instead of throwing", async () => {
    const response = await PATCH(
      request("PATCH", { tag: "nemesis" }),
      context("bob"),
    );

    expect(response.status).toBe(400);
    expect(mocks.prisma.follow.updateMany).not.toHaveBeenCalled();
  });

  it("updates a follow tag without touching achievements", async () => {
    mocks.prisma.follow.updateMany.mockResolvedValue({ count: 1 });

    const response = await PATCH(
      request("PATCH", { tag: null }),
      context("bob"),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      tag: null,
    });
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it("rate limits excessive follow mutations per user with 429 and Retry-After", async () => {
    mocks.prisma.follow.createMany.mockResolvedValue({ count: 0 });
    mocks.prisma.follow.deleteMany.mockResolvedValue({ count: 0 });

    for (let i = 0; i < FOLLOW_MUTATION_RATE_LIMIT.limit; i += 1) {
      const res = await POST(request("POST"), context("bob"));
      expect(res.status).toBe(200);
    }

    const blockedPost = await POST(request("POST"), context("bob"));
    expect(blockedPost.status).toBe(429);
    expect(Number(blockedPost.headers.get("retry-after"))).toBeGreaterThan(0);
    await expect(blockedPost.json()).resolves.toMatchObject({
      error: "RATE_LIMITED",
    });

    const blockedDelete = await DELETE(request("DELETE"), context("bob"));
    expect(blockedDelete.status).toBe(429);

    const blockedPatch = await PATCH(
      request("PATCH", { tag: null }),
      context("bob"),
    );
    expect(blockedPatch.status).toBe(429);
  });
});
