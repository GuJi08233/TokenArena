import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  tx: {
    systemSetting: {
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
  prisma: {
    systemSetting: {
      findMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock("./prisma", () => ({ prisma: mocks.prisma }));

import { encryptSecretValue, isEncryptedSecretValue } from "./crypto-secrets";
import { prisma } from "./prisma";
import {
  getAdminSettingsView,
  getRuntimeSettings,
  invalidateSystemSettingsCache,
  readModerationSettings,
  saveSystemSettings,
} from "./system-settings";

describe("system-settings", () => {
  const originalSecret = process.env.BETTER_AUTH_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    invalidateSystemSettingsCache();
    process.env.BETTER_AUTH_SECRET = "test-secret-key-0123456789abcdef";
    mocks.prisma.systemSetting.findMany.mockResolvedValue([]);
    mocks.prisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mocks.tx) => Promise<void>) => fn(mocks.tx),
    );
  });

  it("falls back to env vars when DB settings are empty", async () => {
    const runtime = await getRuntimeSettings({
      AUTH_MODE: "production",
      GITHUB_CLIENT_ID: "gh-env-id",
      GITHUB_CLIENT_SECRET: "gh-env-secret",
    });

    expect(runtime.authMode).toBe("production");
    expect(runtime.oauth.github.clientId).toBe("gh-env-id");
    expect(runtime.oauth.github.clientSecret).toBe("gh-env-secret");
    expect(runtime.moderation.enabled).toBe(false);
    expect(runtime.moderation.mode).toBe("shadow");
    expect(runtime.moderation.models).toEqual(["drex-latest"]);
    expect(runtime.moderation.quarantineThreshold).toBe(0.85);
    expect(runtime.moderation.minVotes).toBe(1);
  });

  it("reads current moderation policy without the runtime cache and propagates queue read failures", async () => {
    expect((await getRuntimeSettings()).moderation.enabled).toBe(false);
    const encrypted = encryptSecretValue("test-provider-key");
    mocks.prisma.systemSetting.findMany.mockResolvedValueOnce([
      { key: "moderation.enabled", value: "true", isSecret: false },
      { key: "moderation.mode", value: "enforce", isSecret: false },
      { key: "moderation.apiKey", value: encrypted, isSecret: true },
      { key: "moderation.models", value: "m1,m2,m1", isSecret: false },
    ]);
    await expect(readModerationSettings(prisma)).resolves.toMatchObject({
      enabled: true,
      mode: "enforce",
      apiKey: "test-provider-key",
      models: ["m1", "m2"],
      minVotes: 2,
    });
    mocks.prisma.systemSetting.findMany.mockRejectedValueOnce(
      new Error("offline"),
    );
    await expect(readModerationSettings(prisma)).rejects.toThrow("offline");
  });

  it("prefers decrypted DB settings over env vars and masks secrets in admin view", async () => {
    const encrypted = encryptSecretValue("gh-db-secret");
    mocks.prisma.systemSetting.findMany.mockResolvedValue([
      { key: "oauth.github.clientId", value: "gh-db-id", isSecret: false },
      { key: "oauth.github.clientSecret", value: encrypted, isSecret: true },
      { key: "moderation.enabled", value: "true", isSecret: false },
      { key: "moderation.mode", value: "enforce", isSecret: false },
    ]);

    const runtime = await getRuntimeSettings({
      GITHUB_CLIENT_ID: "gh-env-id",
      GITHUB_CLIENT_SECRET: "gh-env-secret",
    });

    expect(runtime.oauth.github.clientId).toBe("gh-db-id");
    expect(runtime.oauth.github.clientSecret).toBe("gh-db-secret");
    expect(runtime.moderation.enabled).toBe(true);
    expect(runtime.moderation.mode).toBe("enforce");

    const view = await getAdminSettingsView({
      GITHUB_CLIENT_ID: "gh-env-id",
      GITHUB_CLIENT_SECRET: "gh-env-secret",
    });

    expect(view["oauth.github.clientSecret"]).toEqual({
      key: "oauth.github.clientSecret",
      isSecret: true,
      configured: true,
      source: "db",
    });
    expect(JSON.stringify(view)).not.toContain("gh-db-secret");
  });

  it("encrypts secret keys on save and deletes cleared keys", async () => {
    await saveSystemSettings(
      {
        "moderation.apiKey": "sk-secret-123",
        "integrations.gaSecret": "",
      },
      "admin-1",
    );

    expect(mocks.tx.systemSetting.upsert).toHaveBeenCalledTimes(1);
    const upsertArg = mocks.tx.systemSetting.upsert.mock.calls[0]?.[0];
    expect(upsertArg.create.isSecret).toBe(true);
    expect(isEncryptedSecretValue(upsertArg.create.value)).toBe(true);
    expect(upsertArg.create.value).not.toContain("sk-secret-123");
    expect(mocks.tx.systemSetting.deleteMany).toHaveBeenCalledWith({
      where: { key: "integrations.gaSecret" },
    });
    process.env.BETTER_AUTH_SECRET = originalSecret;
  });

  it("falls back pricingAi apiBaseUrl and apiKey to moderation settings when unset", async () => {
    const encryptedModerationKey = encryptSecretValue("sk-mod-shared");
    mocks.prisma.systemSetting.findMany.mockResolvedValue([
      { key: "pricing.ai.enabled", value: "true", isSecret: false },
      {
        key: "moderation.apiBaseUrl",
        value: "https://api.example.com",
        isSecret: false,
      },
      {
        key: "moderation.apiKey",
        value: encryptedModerationKey,
        isSecret: true,
      },
    ]);

    const runtime = await getRuntimeSettings({});
    expect(runtime.pricingAi).toEqual({
      enabled: true,
      apiBaseUrl: "https://api.example.com",
      apiKey: "sk-mod-shared",
      models: ["subq-snap-1.3"],
      minConfidence: 0.85,
      minVotes: 1,
    });
  });
});
