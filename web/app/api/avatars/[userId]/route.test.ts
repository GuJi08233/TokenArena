import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    userAvatar: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: mocks.prisma,
}));

import { GET } from "./route";

describe("GET /api/avatars/[userId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 404 when avatar does not exist", async () => {
    mocks.prisma.userAvatar.findUnique.mockResolvedValue(null);

    const res = await GET(
      new NextRequest("http://localhost:3000/api/avatars/missing"),
      { params: Promise.resolve({ userId: "missing" }) },
    );

    expect(res.status).toBe(404);
  });

  it("serves avatar bytes with immutable cache when versioned and sandbox CSP", async () => {
    const bytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    mocks.prisma.userAvatar.findUnique.mockResolvedValue({
      data: bytes,
      mimeType: "image/png",
      sha256: "abc123def456",
    });

    const res = await GET(
      new NextRequest(
        "http://localhost:3000/api/avatars/user-1?v=abc123def456",
      ),
      { params: Promise.resolve({ userId: "user-1" }) },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(res.headers.get("etag")).toBe('"abc123def456"');
    const body = new Uint8Array(await res.arrayBuffer());
    expect(body).toEqual(bytes);
  });

  it("returns 304 when If-None-Match matches ETag", async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff]);
    mocks.prisma.userAvatar.findUnique.mockResolvedValue({
      data: bytes,
      mimeType: "image/jpeg",
      sha256: "etag-hash",
    });

    const res = await GET(
      new NextRequest("http://localhost:3000/api/avatars/user-1?v=etag-hash", {
        headers: { "if-none-match": '"etag-hash"' },
      }),
      { params: Promise.resolve({ userId: "user-1" }) },
    );

    expect(res.status).toBe(304);
  });
});
