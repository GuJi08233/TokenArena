import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getOptionalSession: vi.fn(),
  tx: {
    userAvatar: {
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
    user: {
      update: vi.fn(),
    },
  },
  prisma: {
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: mocks.prisma,
}));

import { resetRateLimiters } from "@/lib/rate-limit";
import { AVATAR_MAX_BYTES } from "@/lib/user-avatar";
import { DELETE, POST } from "./route";

const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function makeUploadRequest(file: Blob | null) {
  const formData = new FormData();
  if (file) {
    formData.append("file", file, "avatar.png");
  }
  return new Request("http://localhost:3000/api/user/avatar", {
    method: "POST",
    body: formData,
  });
}

describe("/api/user/avatar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimiters();
    mocks.getOptionalSession.mockResolvedValue({
      user: { id: "user-1" },
    });
    mocks.prisma.$transaction.mockImplementation(
      async (callback: (tx: typeof mocks.tx) => Promise<unknown>) =>
        callback(mocks.tx),
    );
  });

  it("rejects unauthenticated uploads and deletes", async () => {
    mocks.getOptionalSession.mockResolvedValue(null);

    const postRes = await POST(makeUploadRequest(new Blob([VALID_PNG])));
    expect(postRes.status).toBe(401);

    const delRes = await DELETE();
    expect(delRes.status).toBe(401);
  });

  it("rejects SVG disguised as PNG", async () => {
    const svg = new Blob(["<svg><script>alert(1)</script></svg>"], {
      type: "image/png",
    });

    const res = await POST(makeUploadRequest(svg));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "INVALID_IMAGE_TYPE",
    });
    expect(mocks.tx.userAvatar.upsert).not.toHaveBeenCalled();
  });

  it("rejects oversized files", async () => {
    const big = new Uint8Array(AVATAR_MAX_BYTES + 10);
    big.set(VALID_PNG, 0);

    const res = await POST(makeUploadRequest(new Blob([big])));
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toMatchObject({
      error: "IMAGE_TOO_LARGE",
    });
  });

  it("stores valid PNG and updates user.image", async () => {
    const res = await POST(makeUploadRequest(new Blob([VALID_PNG])));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = (await res.json()) as { image: string };
    expect(body.image).toMatch(/^\/api\/avatars\/user-1\?v=[a-f0-9]{12}$/);
    expect(mocks.tx.userAvatar.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.tx.user.update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { image: body.image },
    });
  });

  it("deletes stored avatar and clears user.image", async () => {
    const res = await DELETE();
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ image: null });
    expect(mocks.tx.userAvatar.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user-1" },
    });
    expect(mocks.tx.user.update).toHaveBeenCalledWith({
      where: { id: "user-1" },
      data: { image: null },
    });
  });
});
