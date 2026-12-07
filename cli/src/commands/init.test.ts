import { beforeEach, describe, expect, it, vi } from "vitest";
import { getWindowsSystemCommand } from "../utils/command";

const initMocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  saveConfig: vi.fn(),
  getOrCreateDeviceId: vi.fn(
    (config?: { deviceId?: string }) => config?.deviceId ?? "dev-12345678",
  ),
  promptConfirm: vi.fn(),
  promptPassword: vi.fn(),
  getDetectedTools: vi.fn(() => []),
  runSync: vi.fn(async () => ({ buckets: 0, sessions: 0 })),
  getServiceBackend: vi.fn(() => null),
  fetchSettings: vi.fn(async () => ({
    schemaVersion: 2 as const,
    projectMode: "hashed" as const,
    projectHashSalt: "salt",
    timezone: "UTC",
  })),
  spawn: vi.fn(() => ({ on: vi.fn(), unref: vi.fn() })),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: initMocks.spawn,
}));
vi.mock("../infrastructure/config/manager", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../infrastructure/config/manager")
  >()),
  loadConfig: initMocks.loadConfig,
  saveConfig: initMocks.saveConfig,
  getOrCreateDeviceId: initMocks.getOrCreateDeviceId,
}));
vi.mock("../infrastructure/ui/prompts", () => ({
  promptConfirm: initMocks.promptConfirm,
  promptPassword: initMocks.promptPassword,
}));
vi.mock("../services/parser-service", () => ({
  getDetectedTools: initMocks.getDetectedTools,
}));
vi.mock("../services/sync-service", () => ({
  runSync: initMocks.runSync,
}));
vi.mock("../infrastructure/service", () => ({
  getServiceBackend: initMocks.getServiceBackend,
}));
vi.mock("../infrastructure/api/client", () => ({
  ApiClient: class {
    fetchSettings = initMocks.fetchSettings;
  },
}));
vi.mock("../utils/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  getBrowserLaunchCommand,
  resolveShellAliasSetup,
  runInit,
} from "./init";

describe("getBrowserLaunchCommand", () => {
  it("uses rundll32.exe url.dll,FileProtocolHandler on Windows instead of cmd.exe", () => {
    expect(getBrowserLaunchCommand("https://example.com", "win32")).toEqual({
      command: getWindowsSystemCommand("rundll32.exe"),
      args: ["url.dll,FileProtocolHandler", "https://example.com"],
    });
  });

  it("does not route URLs with shell metacharacters through cmd.exe on Windows", () => {
    const cmd = getBrowserLaunchCommand(
      "https://example.com/path&calc.exe",
      "win32",
    );
    expect(cmd.command).toBe(getWindowsSystemCommand("rundll32.exe"));
    expect(cmd.args).toEqual([
      "url.dll,FileProtocolHandler",
      "https://example.com/path&calc.exe",
    ]);
  });

  it("uses open on macOS", () => {
    expect(getBrowserLaunchCommand("https://example.com", "darwin")).toEqual({
      command: "open",
      args: ["https://example.com"],
    });
  });

  it("uses xdg-open on Linux", () => {
    expect(getBrowserLaunchCommand("https://example.com", "linux")).toEqual({
      command: "xdg-open",
      args: ["https://example.com"],
    });
  });
});

describe("resolveShellAliasSetup", () => {
  it("returns a PowerShell profile on Windows when no SHELL is set", () => {
    const setup = resolveShellAliasSetup({
      currentPlatform: "win32",
      env: {},
      homeDir: "C:\\Users\\tester",
      resolvePowerShellProfilePath: () =>
        "C:\\Users\\tester\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1",
    });

    expect(setup).toEqual({
      aliasLine: "Set-Alias -Name ta -Value tokenarena",
      aliasPatterns: [
        "set-alias -name ta",
        "set-alias ta",
        "new-alias ta",
        "function ta",
      ],
      configFile:
        "C:\\Users\\tester\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1",
      shellLabel: "PowerShell",
      sourceHint: ". $PROFILE",
    });
  });

  it("keeps using Unix shell config when Git Bash provides SHELL on Windows", () => {
    const setup = resolveShellAliasSetup({
      currentPlatform: "win32",
      env: {
        SHELL: "C:\\Program Files\\Git\\bin\\bash.exe",
      },
      exists: () => false,
      homeDir: "C:\\Users\\tester",
    });

    expect(setup?.configFile).toBe("C:\\Users\\tester\\.bashrc");
    expect(setup?.shellLabel).toBe("bash");
  });

  it("returns zsh setup on macOS with zsh", () => {
    const setup = resolveShellAliasSetup({
      currentPlatform: "darwin",
      env: { SHELL: "/bin/zsh" },
      homeDir: "/Users/tester",
    });

    expect(setup?.shellLabel).toBe("zsh");
    expect(setup?.configFile).toBe("/Users/tester/.zshrc");
    expect(setup?.aliasLine).toContain("alias ta=");
  });

  it("returns bash setup with .bashrc on Linux", () => {
    const setup = resolveShellAliasSetup({
      currentPlatform: "linux",
      env: { SHELL: "/bin/bash" },
      homeDir: "/home/tester",
      exists: () => false,
    });

    expect(setup?.shellLabel).toBe("bash");
    expect(setup?.configFile).toBe("/home/tester/.bashrc");
  });

  it("returns bash setup with .bash_profile on macOS when it exists", () => {
    const setup = resolveShellAliasSetup({
      currentPlatform: "darwin",
      env: { SHELL: "/bin/bash" },
      homeDir: "/Users/tester",
      exists: (path: string) => path.endsWith(".bash_profile"),
    });

    expect(setup?.shellLabel).toBe("bash");
    expect(setup?.configFile).toBe("/Users/tester/.bash_profile");
  });

  it("returns fish setup", () => {
    const setup = resolveShellAliasSetup({
      currentPlatform: "linux",
      env: { SHELL: "/usr/bin/fish" },
      homeDir: "/home/tester",
    });

    expect(setup?.shellLabel).toBe("fish");
    expect(setup?.configFile).toContain("fish/config.fish");
  });

  it("returns null for unknown shell", () => {
    const setup = resolveShellAliasSetup({
      currentPlatform: "linux",
      env: { SHELL: "/usr/bin/nushell" },
      homeDir: "/home/tester",
    });

    expect(setup).toBeNull();
  });
});

describe("runInit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    initMocks.loadConfig.mockReturnValue(null);
    initMocks.promptConfirm.mockResolvedValue(false);
    initMocks.promptPassword.mockResolvedValue("ta_new_key_123456");
  });

  it("strips trailing slashes on --api-url and preserves existing syncInterval and logLevel on re-init", async () => {
    initMocks.loadConfig.mockReturnValue({
      apiKey: "ta_old_key_123456",
      apiUrl: "https://old.example.com",
      deviceId: "dev-existing-1",
      syncInterval: 600_000,
      logLevel: "debug",
    });
    initMocks.promptConfirm
      .mockResolvedValueOnce(true) // overwrite existing config
      .mockResolvedValueOnce(false); // skip shell alias

    await runInit({ apiUrl: "https://custom.example.com/tokenarena///" });

    expect(initMocks.saveConfig).toHaveBeenCalledWith({
      apiKey: "ta_new_key_123456",
      apiUrl: "https://custom.example.com/tokenarena",
      deviceId: "dev-existing-1",
      syncInterval: 600_000,
      logLevel: "debug",
    });
    expect(initMocks.runSync).toHaveBeenCalledWith(
      {
        apiKey: "ta_new_key_123456",
        apiUrl: "https://custom.example.com/tokenarena",
        deviceId: "dev-existing-1",
        syncInterval: 600_000,
        logLevel: "debug",
      },
      { source: "init" },
    );
  });

  it("rejects --api-url containing query strings before opening browser", async () => {
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });

    try {
      await expect(
        runInit({ apiUrl: "https://example.com?inject=1" }),
      ).rejects.toThrow("exit");
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(initMocks.spawn).not.toHaveBeenCalled();
      expect(initMocks.saveConfig).not.toHaveBeenCalled();
    } finally {
      exitSpy.mockRestore();
    }
  });
});
