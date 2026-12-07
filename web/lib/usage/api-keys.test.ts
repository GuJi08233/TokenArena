import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  usageApiKeyCount: vi.fn(),
  usageApiKeyCreate: vi.fn(),
  usageApiKeyFindMany: vi.fn(),
  usageApiKeyFindFirst: vi.fn(),
  usageApiKeyFindUnique: vi.fn(),
  usageApiKeyUpdateMany: vi.fn(),
  usageApiKeyDeleteMany: vi.fn(),
  executeRaw: vi.fn(),
  transaction: vi.fn(),
}));

const txClient = {
  $executeRaw: mocks.executeRaw,
  usageApiKey: {
    count: mocks.usageApiKeyCount,
    create: mocks.usageApiKeyCreate,
    findFirst: mocks.usageApiKeyFindFirst,
    updateMany: mocks.usageApiKeyUpdateMany,
  },
};

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    usageApiKey: {
      count: mocks.usageApiKeyCount,
      create: mocks.usageApiKeyCreate,
      findMany: mocks.usageApiKeyFindMany,
      findFirst: mocks.usageApiKeyFindFirst,
      findUnique: mocks.usageApiKeyFindUnique,
      updateMany: mocks.usageApiKeyUpdateMany,
      deleteMany: mocks.usageApiKeyDeleteMany,
    },
  },
}));

import {
  createUsageApiKey,
  deleteUsageApiKey,
  extractBearerToken,
  findUsageApiKeyByRaw,
  generateUsageApiKey,
  hashUsageApiKey,
  listUsageApiKeys,
  MAX_ACTIVE_USAGE_API_KEYS,
  splitApiKeyPrefix,
  UsageApiKeyLimitError,
  updateUsageApiKey,
} from "./api-keys";

const EXPECTED_PUBLIC_SELECT = {
  id: true,
  userId: true,
  name: true,
  prefix: true,
  status: true,
  lastUsedAt: true,
  createdAt: true,
  updatedAt: true,
};

function createPublicApiKey(overrides: Record<string, unknown> = {}) {
  return {
    id: "key_123",
    userId: "user_123",
    name: "Test Key",
    prefix: "ta_abc12345",
    status: "active" as const,
    lastUsedAt: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function createApiKey(overrides: Record<string, unknown> = {}) {
  return {
    ...createPublicApiKey(),
    keyHash: hashUsageApiKey("ta_testrawkeyvalue12345678901234"),
    ...overrides,
  };
}

describe("usage api keys", () => {
  it("generates ta_ prefixed keys", () => {
    const key = generateUsageApiKey();

    expect(key.raw.startsWith("ta_")).toBe(true);
    expect(key.prefix).toBe(key.raw.slice(0, 11));
  });

  it("hashes deterministically", () => {
    expect(hashUsageApiKey("ta_test")).toBe(hashUsageApiKey("ta_test"));
  });

  it("extracts the display prefix", () => {
    expect(splitApiKeyPrefix("ta_1234567890abcdef")).toBe("ta_12345678");
  });

  it("extracts strict Bearer tokens only", () => {
    const req = (authorization?: string) =>
      new Request("https://example.com/api/usage/ingest", {
        headers: authorization ? { authorization } : {},
      });

    expect(extractBearerToken(req("Bearer ta_abc"))).toBe("ta_abc");
    expect(extractBearerToken(req("bearer   ta_abc  "))).toBe("ta_abc");
    expect(extractBearerToken(req("ta_abc"))).toBeNull();
    expect(extractBearerToken(req("Basic dXNlcjpwYXNz"))).toBeNull();
    expect(extractBearerToken(req("Bearer "))).toBeNull();
    expect(extractBearerToken(req("Bearer a b"))).toBeNull();
    expect(extractBearerToken(req())).toBeNull();
  });
});

describe("findUsageApiKeyByRaw", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null when key does not start with ta_", async () => {
    const result = await findUsageApiKeyByRaw("sk_invalidkey");

    expect(result).toBeNull();
    expect(mocks.usageApiKeyFindUnique).not.toHaveBeenCalled();
  });

  it("fails closed when key status is disabled or any non-active value", async () => {
    for (const status of ["disabled", "revoked", "pending"]) {
      mocks.usageApiKeyFindUnique.mockResolvedValueOnce(
        createApiKey({ status }),
      );

      const result = await findUsageApiKeyByRaw(
        "ta_testrawkeyvalue12345678901234",
      );

      expect(result).toBeNull();
    }
  });

  it("returns the API key on valid lookup", async () => {
    const apiKey = createApiKey();
    mocks.usageApiKeyFindUnique.mockResolvedValueOnce(apiKey);

    const result = await findUsageApiKeyByRaw(
      "ta_testrawkeyvalue12345678901234",
    );

    expect(result).toEqual(apiKey);
    expect(mocks.usageApiKeyFindUnique).toHaveBeenCalledWith({
      where: { keyHash: hashUsageApiKey("ta_testrawkeyvalue12345678901234") },
    });
  });
});

describe("createUsageApiKey", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.usageApiKeyCount.mockResolvedValue(0);
    mocks.executeRaw.mockResolvedValue(1);
    mocks.transaction.mockImplementation(
      async (fn: (client: typeof txClient) => unknown) => fn(txClient),
    );
  });

  it("creates a key inside an advisory-locked transaction without returning keyHash", async () => {
    const savedKey = createPublicApiKey({ name: "My Key" });
    mocks.usageApiKeyCreate.mockResolvedValueOnce(savedKey);

    const result = await createUsageApiKey("user_123", "  My Key  ");

    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: expect.any(Number),
    });
    expect(mocks.executeRaw).toHaveBeenCalledOnce();
    expect(mocks.usageApiKeyCount).toHaveBeenCalledWith({
      where: { userId: "user_123", status: "active" },
    });
    expect(mocks.usageApiKeyCreate).toHaveBeenCalledWith({
      data: {
        userId: "user_123",
        name: "My Key",
        prefix: expect.any(String),
        keyHash: expect.any(String),
      },
      select: EXPECTED_PUBLIC_SELECT,
    });
    expect(result.rawKey.startsWith("ta_")).toBe(true);
    expect(result.apiKey).toEqual(savedKey);
    expect("keyHash" in result.apiKey).toBe(false);
  });

  it("rejects creating more than MAX_ACTIVE_USAGE_API_KEYS active keys", async () => {
    mocks.usageApiKeyCount.mockResolvedValueOnce(MAX_ACTIVE_USAGE_API_KEYS);

    await expect(createUsageApiKey("user_123", "Extra Key")).rejects.toThrow(
      UsageApiKeyLimitError,
    );
    expect(mocks.usageApiKeyCreate).not.toHaveBeenCalled();
  });
});

describe("listUsageApiKeys", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns keys for the user ordered by createdAt desc without keyHash", async () => {
    const keys = [
      createPublicApiKey({ id: "key_2" }),
      createPublicApiKey({ id: "key_1" }),
    ];
    mocks.usageApiKeyFindMany.mockResolvedValueOnce(keys);

    const result = await listUsageApiKeys("user_123");

    expect(mocks.usageApiKeyFindMany).toHaveBeenCalledWith({
      where: { userId: "user_123" },
      orderBy: { createdAt: "desc" },
      select: EXPECTED_PUBLIC_SELECT,
    });
    expect(result).toEqual(keys);
  });
});

describe("updateUsageApiKey", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.executeRaw.mockResolvedValue(1);
    mocks.transaction.mockImplementation(
      async (fn: (client: typeof txClient) => unknown) => fn(txClient),
    );
  });

  it("returns null when key not found for user", async () => {
    mocks.usageApiKeyFindFirst.mockResolvedValueOnce(null);

    const result = await updateUsageApiKey("user_123", "key_999", {
      name: "New",
    });

    expect(result).toBeNull();
    expect(mocks.usageApiKeyUpdateMany).not.toHaveBeenCalled();
  });

  it("updates via scoped updateMany and returns public fields without keyHash", async () => {
    const updated = createPublicApiKey({ name: "Updated" });
    mocks.usageApiKeyFindFirst
      .mockResolvedValueOnce({ id: "key_123", status: "active" })
      .mockResolvedValueOnce(updated);
    mocks.usageApiKeyUpdateMany.mockResolvedValueOnce({ count: 1 });

    const result = await updateUsageApiKey("user_123", "key_123", {
      name: "  Updated  ",
    });

    expect(mocks.executeRaw).toHaveBeenCalledOnce();
    expect(mocks.usageApiKeyUpdateMany).toHaveBeenCalledWith({
      where: { id: "key_123", userId: "user_123" },
      data: { name: "Updated", status: undefined },
    });
    expect(mocks.usageApiKeyFindFirst).toHaveBeenLastCalledWith({
      where: { id: "key_123", userId: "user_123" },
      select: EXPECTED_PUBLIC_SELECT,
    });
    expect(result).toEqual(updated);
  });

  it("returns null instead of throwing if concurrently deleted before updateMany", async () => {
    mocks.usageApiKeyFindFirst.mockResolvedValueOnce({
      id: "key_123",
      status: "active",
    });
    mocks.usageApiKeyUpdateMany.mockResolvedValueOnce({ count: 0 });

    const result = await updateUsageApiKey("user_123", "key_123", {
      name: "Race",
    });

    expect(result).toBeNull();
  });

  it("rejects re-enabling a disabled key when already at the active key cap", async () => {
    mocks.usageApiKeyFindFirst.mockResolvedValueOnce({
      id: "key_123",
      status: "disabled",
    });
    mocks.usageApiKeyCount.mockResolvedValueOnce(MAX_ACTIVE_USAGE_API_KEYS);

    await expect(
      updateUsageApiKey("user_123", "key_123", { status: "active" }),
    ).rejects.toThrow(UsageApiKeyLimitError);
    expect(mocks.usageApiKeyUpdateMany).not.toHaveBeenCalled();
  });
});

describe("deleteUsageApiKey", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns false when key not found for user", async () => {
    mocks.usageApiKeyDeleteMany.mockResolvedValueOnce({ count: 0 });

    const result = await deleteUsageApiKey("user_123", "key_999");

    expect(result).toBe(false);
    expect(mocks.usageApiKeyDeleteMany).toHaveBeenCalledWith({
      where: { id: "key_999", userId: "user_123" },
    });
  });

  it("deletes atomically via deleteMany scoped by userId and returns true", async () => {
    mocks.usageApiKeyDeleteMany.mockResolvedValueOnce({ count: 1 });

    const result = await deleteUsageApiKey("user_123", "key_123");

    expect(mocks.usageApiKeyDeleteMany).toHaveBeenCalledWith({
      where: { id: "key_123", userId: "user_123" },
    });
    expect(result).toBe(true);
  });
});
