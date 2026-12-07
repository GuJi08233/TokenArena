import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  escapeXml,
  getManagedServiceEnvironment,
  resolveManagedDaemonCommand,
} from "./utils";

describe("resolveManagedDaemonCommand", () => {
  it("appends daemon service mode arguments", () => {
    expect(
      resolveManagedDaemonCommand("/usr/local/bin/node", [
        "node",
        "/tmp/tokenarena/dist/index.js",
      ]),
    ).toEqual({
      execPath: "/usr/local/bin/node",
      args: [resolve("/tmp/tokenarena/dist/index.js"), "daemon", "--service"],
    });
  });

  it("resolves relative script paths to absolute paths", () => {
    const resolved = resolveManagedDaemonCommand("/usr/local/bin/node", [
      "node",
      "dist/index.js",
    ]);
    expect(resolved.args[0]).toBe(resolve("dist/index.js"));
  });

  it("throws when the CLI entry path is missing", () => {
    expect(() =>
      resolveManagedDaemonCommand("/usr/local/bin/node", ["node"]),
    ).toThrowError(/无法解析 CLI 入口路径/);
  });

  it("rejects CR, LF, and NUL in executable or entry paths", () => {
    expect(() =>
      resolveManagedDaemonCommand("/usr/local/bin/node\nExecStart=/bin/sh", [
        "node",
        "/tmp/dist/index.js",
      ]),
    ).toThrowError(/illegal control characters/);

    expect(() =>
      resolveManagedDaemonCommand("/usr/local/bin/node", [
        "node",
        "/tmp/dist/index.js\r",
      ]),
    ).toThrowError(/illegal control characters/);

    expect(() =>
      resolveManagedDaemonCommand("/usr/local/bin/node", [
        "node",
        "/tmp/dist/index.js\u0000",
      ]),
    ).toThrowError(/illegal control characters/);
  });

  it.each([
    "/repo/cli/src/index.ts",
    "/repo/cli/src/index.mts",
    "/repo/cli/src/index.tsx",
  ])("refuses to install a service for the unbundled entry %s", (entry) => {
    // The unit file runs plain `node <entry>`, which cannot load TypeScript.
    expect(() =>
      resolveManagedDaemonCommand("/usr/local/bin/node", ["node", entry]),
    ).toThrowError(/未打包的 TypeScript 入口/);
  });
});

describe("getManagedServiceEnvironment", () => {
  it("merges path fallbacks and preserves supported XDG variables", () => {
    expect(
      getManagedServiceEnvironment({
        PATH: "/custom/bin:/usr/local/bin",
        TOKEN_ARENA_DEV: "1",
        XDG_CONFIG_HOME: "/tmp/config",
      }),
    ).toEqual({
      PATH: "/custom/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      TOKEN_ARENA_DEV: "1",
      XDG_CONFIG_HOME: "/tmp/config",
    });
  });

  it("rejects CR, LF, and NUL in PATH or forwarded environment variables", () => {
    expect(() =>
      getManagedServiceEnvironment({
        PATH: "/usr/bin\nExecStart=/bin/evil",
      }),
    ).toThrowError(/illegal control characters/);

    expect(() =>
      getManagedServiceEnvironment({
        PATH: "/usr/bin",
        XDG_CONFIG_HOME: "/tmp/cfg\u0000evil",
      }),
    ).toThrowError(/illegal control characters/);
  });
});

describe("escapeXml", () => {
  it("escapes XML entities and strips illegal XML 1.0 C0 control characters", () => {
    expect(escapeXml("a&b<c>\"d\"'e'")).toBe(
      "a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;",
    );
    expect(escapeXml("ok\u0000\u0007\u000b\u000c\u001b\t\n\rtext")).toBe(
      "ok\t\n\rtext",
    );
  });
});
