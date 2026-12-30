import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnualSummaryData } from "@/lib/annual/types";

const mocks = vi.hoisted(() => ({
  getOptionalSession: vi.fn(),
  getAnnualSummaryForUser: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/annual/queries", () => ({
  getAnnualSummaryForUser: mocks.getAnnualSummaryForUser,
}));

import { GET } from "./route";

function makeContext(year: string) {
  return { params: Promise.resolve({ year }) } as never;
}

describe("GET /api/annual/[year]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getOptionalSession.mockResolvedValue({
      user: { id: "user-alice", username: "alice" },
    });
  });

  it("returns 401 when unauthenticated with private no-store headers", async () => {
    mocks.getOptionalSession.mockResolvedValue(null);

    const response = await GET(
      new Request("https://example.com/api/annual/2026"),
      makeContext("2026"),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({ error: "UNAUTHORIZED" });
    expect(mocks.getAnnualSummaryForUser).not.toHaveBeenCalled();
  });

  it.each([
    "2023",
    "2099",
    "abc",
    "2026.5",
  ])("returns 400 when year param %s is invalid", async (badYear) => {
    const response = await GET(
      new Request(`https://example.com/api/annual/${badYear}`),
      makeContext(badYear),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({ error: "INVALID_YEAR" });
    expect(mocks.getAnnualSummaryForUser).not.toHaveBeenCalled();
  });

  it("returns 404 when the authenticated user record cannot be found", async () => {
    mocks.getAnnualSummaryForUser.mockResolvedValue(null);

    const response = await GET(
      new Request("https://example.com/api/annual/2026"),
      makeContext("2026"),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual({ error: "NOT_FOUND" });
  });

  it("returns 200 with personal AnnualSummaryData JSON and private no-store headers", async () => {
    const sample = {
      year: 2026,
      hasData: true,
      user: { id: "user-alice", username: "alice" },
    } as unknown as AnnualSummaryData;
    mocks.getAnnualSummaryForUser.mockResolvedValue(sample);

    const response = await GET(
      new Request("https://example.com/api/annual/2026"),
      makeContext("2026"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toEqual(sample);
    expect(mocks.getAnnualSummaryForUser).toHaveBeenCalledWith({
      userId: "user-alice",
      year: 2026,
    });
  });
});
