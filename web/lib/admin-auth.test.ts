import { describe, expect, it, vi } from "vitest";

vi.mock("./session", () => ({ getOptionalSession: vi.fn() }));
vi.mock("./prisma", () => ({ prisma: { user: { findUnique: vi.fn() } } }));

import { isEnvAdmin, isUserAdmin } from "./admin-auth";

describe("admin-auth", () => {
  it("defaults to non-admin when neither DB role nor env vars match", () => {
    expect(
      isUserAdmin(
        { role: "user", email: "dev@example.com", username: "dev" },
        {},
      ),
    ).toBe(false);
  });

  it("grants admin via DB role", () => {
    expect(
      isUserAdmin(
        { role: "admin", email: "dev@example.com", username: "dev" },
        {},
      ),
    ).toBe(true);
  });

  it("grants admin via ADMIN_EMAILS or ADMIN_USERNAMES case-insensitively", () => {
    expect(
      isEnvAdmin(
        { email: "Admin@Example.com", username: "other" },
        { ADMIN_EMAILS: "owner@test.com, admin@example.com" },
      ),
    ).toBe(true);

    expect(
      isEnvAdmin(
        { email: "a@b.com", username: "GuJi" },
        { ADMIN_USERNAMES: "guji, other" },
      ),
    ).toBe(true);
  });
});
