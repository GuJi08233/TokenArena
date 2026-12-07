import { beforeEach, describe, expect, it, vi } from "vitest";

const cliMocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  runDaemon: vi.fn(async () => {}),
  runServiceCommand: vi.fn(async () => {}),
  setLevel: vi.fn(),
}));

vi.mock("./infrastructure/config/manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./infrastructure/config/manager")>()),
  loadConfig: cliMocks.loadConfig,
}));
vi.mock("./commands/daemon", () => ({
  runDaemon: cliMocks.runDaemon,
}));
vi.mock("./commands/service", () => ({
  runServiceCommand: cliMocks.runServiceCommand,
}));
vi.mock("./services/register-parsers.js", () => ({
  ensureParsersRegistered: vi.fn(),
}));
vi.mock("./utils/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./utils/logger")>();
  return {
    ...actual,
    logger: {
      ...actual.logger,
      setLevel: cliMocks.setLevel,
    },
  };
});

import { createCli, parseIntervalMs } from "./cli";

describe("createCli", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cliMocks.loadConfig.mockReturnValue(null);
  });

  it("registers the daemon and service commands", () => {
    const program = createCli();
    const commandNames = program.commands.map((command) => command.name());

    expect(commandNames).toContain("daemon");
    expect(commandNames).toContain("service");
  });

  it("registers the status show option", () => {
    const program = createCli();
    const statusCommand = program.commands.find(
      (command) => command.name() === "status",
    );

    expect(statusCommand?.options.map((option) => option.long)).toContain(
      "--show",
    );
  });

  it("validates --interval values without passing previousValue as parseInt radix", async () => {
    expect(parseIntervalMs("60000")).toBe(60000);
    expect(() => parseIntervalMs("0")).toThrow(/positive integer/);
    expect(() => parseIntervalMs("-100")).toThrow(/positive integer/);
    expect(() => parseIntervalMs("100ms")).toThrow(/positive integer/);
    expect(() => parseIntervalMs("0x10")).toThrow(/positive integer/);

    const program = createCli();
    program.exitOverride();
    await program.parseAsync([
      "node",
      "tokenarena",
      "daemon",
      "--interval",
      "60000",
      "--interval",
      "120000",
    ]);

    expect(cliMocks.runDaemon).toHaveBeenCalledWith({ interval: 120000 });
  });

  it("rejects invalid --interval option via Commander", async () => {
    const program = createCli();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {} });
    for (const command of program.commands) {
      command.exitOverride();
      command.configureOutput({ writeErr: () => {} });
    }

    await expect(
      program.parseAsync(["node", "tokenarena", "daemon", "--interval", "abc"]),
    ).rejects.toThrow(/positive integer/);
    expect(cliMocks.runDaemon).not.toHaveBeenCalled();
  });

  it("reports unknown command from parsed program.args instead of global process.argv", async () => {
    const program = createCli();
    program.exitOverride();
    const errors: string[] = [];
    program.configureOutput({
      writeErr: (str) => {
        errors.push(str);
      },
    });

    await expect(
      program.parseAsync(["node", "tokenarena", "nonexistent-cmd"]),
    ).rejects.toThrow(/unknown command 'nonexistent-cmd'/);
    expect(errors.join("")).toContain("unknown command 'nonexistent-cmd'");
  });

  it("wires configured logLevel via logger.setLevel before running commands", async () => {
    cliMocks.loadConfig.mockReturnValue({
      apiKey: "ta_test",
      apiUrl: "https://example.com",
      logLevel: "debug",
    });

    const program = createCli();
    program.exitOverride();
    await program.parseAsync(["node", "tokenarena", "service", "status"]);

    expect(cliMocks.setLevel).toHaveBeenCalledWith("debug");
    expect(cliMocks.runServiceCommand).toHaveBeenCalledWith({
      action: "status",
    });
  });
});
