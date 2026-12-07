import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../infrastructure/config/manager", () => ({
  deleteConfig: vi.fn(),
  getConfigDir: vi.fn(() => "/tmp/config-dir"),
  getConfigPath: vi.fn(() => "/tmp/config-dir/config.json"),
  loadConfig: vi.fn(),
}));

vi.mock("../infrastructure/runtime/paths", () => ({
  getRuntimeDirPath: vi.fn(() => "/tmp/runtime-dir"),
  getStateDir: vi.fn(() => "/tmp/state-dir"),
}));

vi.mock("../infrastructure/service", () => ({
  getServiceBackend: vi.fn(),
}));

vi.mock("../infrastructure/ui/prompts", () => ({
  promptConfirm: vi.fn(),
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  rmdirSync: vi.fn(),
  rmSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

vi.mock("../utils/logger", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  existsSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { deleteConfig, loadConfig } from "../infrastructure/config/manager";
import { getServiceBackend } from "../infrastructure/service";
import { promptConfirm } from "../infrastructure/ui/prompts";
import { createMockServiceBackend } from "../testing/service-backend";
import { logger } from "../utils/logger";
import { removeShellAlias, runUninstall, stripShellAlias } from "./uninstall";

describe("runUninstall", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readFileSync).mockReturnValue("");
  });

  it("returns immediately when no local artifacts", async () => {
    vi.mocked(existsSync).mockReturnValue(false);
    vi.mocked(getServiceBackend).mockReturnValue(null);
    await runUninstall();
    expect(logger.info).toHaveBeenCalled();
    expect(promptConfirm).not.toHaveBeenCalled();
  });

  it("cancels uninstall when user declines", async () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(loadConfig).mockReturnValue({
      apiKey: "ta_test",
      apiUrl: "https://example.com",
    });
    vi.mocked(getServiceBackend).mockReturnValue(null);
    vi.mocked(promptConfirm).mockResolvedValue(false);
    await runUninstall();
    expect(deleteConfig).not.toHaveBeenCalled();
  });

  it("performs full uninstall using rmdirSync on empty configDir", async () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(loadConfig).mockReturnValue({
      apiKey: "ta_test",
      apiUrl: "https://example.com",
    });
    vi.mocked(getServiceBackend).mockReturnValue(null);
    vi.mocked(promptConfirm).mockResolvedValue(true);
    await runUninstall();
    expect(deleteConfig).toHaveBeenCalled();
    expect(rmdirSync).toHaveBeenCalledWith("/tmp/config-dir");
    expect(rmSync).not.toHaveBeenCalledWith(
      "/tmp/config-dir",
      expect.anything(),
    );
    expect(rmSync).toHaveBeenCalledWith("/tmp/state-dir", {
      recursive: true,
      force: true,
    });
    expect(rmSync).toHaveBeenCalledWith("/tmp/runtime-dir", {
      recursive: true,
      force: true,
    });
  });

  it("silently skips non-empty configDir when rmdirSync throws", async () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(loadConfig).mockReturnValue({
      apiKey: "ta_test",
      apiUrl: "https://example.com",
    });
    vi.mocked(getServiceBackend).mockReturnValue(null);
    vi.mocked(promptConfirm).mockResolvedValue(true);
    vi.mocked(rmdirSync).mockImplementation(() => {
      const err = new Error("ENOTEMPTY") as NodeJS.ErrnoException;
      err.code = "ENOTEMPTY";
      throw err;
    });

    await expect(runUninstall()).resolves.toBeUndefined();
    expect(rmdirSync).toHaveBeenCalledWith("/tmp/config-dir");
  });

  it("handles installed service backend", async () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(loadConfig).mockReturnValue({
      apiKey: "ta_test",
      apiUrl: "https://example.com",
    });
    const mockBackend = createMockServiceBackend({
      displayName: "test-service",
      isInstalled: vi.fn(() => true),
      getDefinitionPath: vi.fn(() => "/tmp/service"),
    });
    vi.mocked(getServiceBackend).mockReturnValue(mockBackend);
    vi.mocked(promptConfirm)
      .mockResolvedValueOnce(true) // confirm uninstall
      .mockResolvedValueOnce(true); // remove service
    await runUninstall();
    expect(mockBackend.uninstall).toHaveBeenCalledWith(true);
  });

  it("handles service uninstall failure gracefully", async () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(loadConfig).mockReturnValue({
      apiKey: "ta_test",
      apiUrl: "https://example.com",
    });
    const mockBackend = createMockServiceBackend({
      displayName: "test-service",
      isInstalled: vi.fn(() => true),
      getDefinitionPath: vi.fn(() => "/tmp/service"),
      uninstall: vi.fn(() => Promise.reject(new Error("failed"))),
    });
    vi.mocked(getServiceBackend).mockReturnValue(mockBackend);
    vi.mocked(promptConfirm)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true);
    await runUninstall();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("skips service uninstall when user declines", async () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(loadConfig).mockReturnValue({
      apiKey: "ta_test",
      apiUrl: "https://example.com",
    });
    const mockBackend = createMockServiceBackend({
      displayName: "test-service",
      isInstalled: vi.fn(() => true),
      getDefinitionPath: vi.fn(() => "/tmp/service"),
    });
    vi.mocked(getServiceBackend).mockReturnValue(mockBackend);
    vi.mocked(promptConfirm)
      .mockResolvedValueOnce(true) // confirm uninstall
      .mockResolvedValueOnce(false); // skip service uninstall
    await runUninstall();
    expect(mockBackend.uninstall).not.toHaveBeenCalled();
  });
});

describe("removeShellAlias", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not rewrite shell RC when no TokenArena alias is present", () => {
    vi.mocked(readFileSync).mockReturnValue(
      'export PATH="$HOME/bin:$PATH"\nexport EDITOR=vim\n',
    );

    const removed = removeShellAlias({
      currentPlatform: "linux",
      env: { SHELL: "/bin/zsh" },
      homeDir: "/home/tester",
      exists: () => true,
    });

    expect(removed).toBe(false);
    expect(writeFileSync).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("removes zsh alias block without joining adjacent lines", () => {
    vi.mocked(readFileSync).mockReturnValue(
      'export FOO=1\n# TokenArena alias\nalias ta="tokenarena"\nexport BAR=2\n',
    );

    const removed = removeShellAlias({
      currentPlatform: "linux",
      env: { SHELL: "/bin/zsh" },
      homeDir: "/home/tester",
      exists: () => true,
    });

    expect(removed).toBe(true);
    expect(writeFileSync).toHaveBeenCalledWith(
      "/home/tester/.zshrc",
      "export FOO=1\nexport BAR=2\n",
      "utf-8",
    );
  });

  it("removes fish alias block", () => {
    expect(
      stripShellAlias(
        'set -gx EDITOR nvim\n\n# TokenArena alias\nalias ta "tokenarena"\n',
      ),
    ).toBe("set -gx EDITOR nvim\n");
  });

  it("cleans up Windows PowerShell $PROFILE alias installed by init", () => {
    const profilePath =
      "C:\\Users\\tester\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1";
    vi.mocked(readFileSync).mockReturnValue(
      "Set-PSReadLineOption -EditMode Windows\r\n\r\n# TokenArena alias\r\nSet-Alias -Name ta -Value tokenarena\r\n",
    );

    const removed = removeShellAlias({
      currentPlatform: "win32",
      env: {},
      homeDir: "C:\\Users\\tester",
      exists: (path) => path === profilePath,
      resolvePowerShellProfilePath: () => profilePath,
    });

    expect(removed).toBe(true);
    expect(writeFileSync).toHaveBeenCalledWith(
      profilePath,
      "Set-PSReadLineOption -EditMode Windows\r\n",
      "utf-8",
    );
    expect(logger.info).toHaveBeenCalledWith(
      `Removed shell alias from ${profilePath}`,
    );
  });
});
