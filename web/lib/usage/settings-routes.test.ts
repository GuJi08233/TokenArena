import { describe, expect, it } from "vitest";
import {
  parseSettingsSectionParam,
  SETTINGS_CLI_KEY_CREATE_QUERY,
  settingsCliKeysHrefWithCreateDialog,
  settingsSectionToPath,
} from "./settings-routes";
import {
  getDetailedInitGuide,
  getInitCommand,
  shellQuote,
} from "./usage-empty-guide";

describe("settingsSectionToPath", () => {
  it('maps "cliKeys" to "cli-keys"', () => {
    expect(settingsSectionToPath("cliKeys")).toBe("cli-keys");
  });

  it('passes through "account" unchanged', () => {
    expect(settingsSectionToPath("account")).toBe("account");
  });

  it('passes through "preferences" unchanged', () => {
    expect(settingsSectionToPath("preferences")).toBe("preferences");
  });

  it('passes through "authentication" unchanged', () => {
    expect(settingsSectionToPath("authentication")).toBe("authentication");
  });
});

describe("parseSettingsSectionParam", () => {
  it("returns the matching section id for a known segment", () => {
    expect(parseSettingsSectionParam("account")).toBe("account");
    expect(parseSettingsSectionParam("cli-keys")).toBe("cliKeys");
    expect(parseSettingsSectionParam("preferences")).toBe("preferences");
    expect(parseSettingsSectionParam("authentication")).toBe("authentication");
  });

  it("returns null for an unknown segment", () => {
    expect(parseSettingsSectionParam("unknown")).toBeNull();
    expect(parseSettingsSectionParam("")).toBeNull();
  });

  it("returns null for Object.prototype property names", () => {
    for (const key of [
      "toString",
      "constructor",
      "__proto__",
      "valueOf",
      "hasOwnProperty",
    ]) {
      expect(parseSettingsSectionParam(key)).toBeNull();
    }
  });
});

describe("settingsCliKeysHrefWithCreateDialog", () => {
  it("returns the CLI keys path with create=1 query param", () => {
    expect(settingsCliKeysHrefWithCreateDialog()).toBe(
      "/settings/cli-keys?create=1",
    );
  });
});

describe("SETTINGS_CLI_KEY_CREATE_QUERY", () => {
  it("has name 'create' and value '1'", () => {
    expect(SETTINGS_CLI_KEY_CREATE_QUERY).toEqual({
      name: "create",
      value: "1",
    });
  });
});

describe("usage-empty-guide", () => {
  it("leaves safe URLs unquoted and POSIX-quotes shell metacharacters", () => {
    expect(shellQuote("https://token.yishiguji.com")).toBe(
      "https://token.yishiguji.com",
    );
    expect(shellQuote("https://evil.example;rm -rf /")).toBe(
      "'https://evil.example;rm -rf /'",
    );
    expect(shellQuote("https://evil.example/$(id)")).toBe(
      "'https://evil.example/$(id)'",
    );
    expect(shellQuote("https://evil.example/'x'")).toBe(
      "'https://evil.example/'\\''x'\\'''",
    );
    expect(getInitCommand("https://evil.example;id")).toBe(
      "tokenarena init --api-url 'https://evil.example;id'",
    );
  });

  it("defaults detailed init guide comments to English and supports zh locale", () => {
    const english = getDetailedInitGuide("https://token.yishiguji.com");
    expect(english).toContain("# Option 1:");
    expect(english).not.toContain("方式一");
    expect(english).toContain(
      "tokenarena init --api-url https://token.yishiguji.com",
    );

    const chinese = getDetailedInitGuide("https://evil.example;id", "zh");
    expect(chinese).toContain("# 方式一：");
    expect(chinese).toContain(
      "tokenarena init --api-url 'https://evil.example;id'",
    );
    expect(chinese).toContain(
      "export TOKEN_ARENA_API_URL='https://evil.example;id'",
    );
  });
});
