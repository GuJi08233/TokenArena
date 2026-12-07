import { describe, expect, it } from "vitest";
import {
  buildSystemdServiceContent,
  getLinuxSystemdServiceFile,
} from "./linux-systemd";

describe("buildSystemdServiceContent", () => {
  it("writes a restart-on-failure unit for daemon service mode", () => {
    const content = buildSystemdServiceContent({
      environment: {
        PATH: "/usr/local/bin:/usr/bin",
        TOKEN_ARENA_DEV: "1",
      },
      execPath: "/usr/local/bin/node",
      args: ["/tmp/tokenarena/dist/index.js", "daemon", "--service"],
    });

    expect(content).toContain(
      'ExecStart="/usr/local/bin/node" "/tmp/tokenarena/dist/index.js" "daemon" "--service"',
    );
    expect(content).toContain("Restart=on-failure");
    expect(content).toContain('Environment="TOKEN_ARENA_DEV=1"');
  });

  it("escapes % specifiers in Environment and ExecStart, and $ variables in ExecStart", () => {
    const content = buildSystemdServiceContent({
      environment: {
        PATH: "/usr/bin:/opt/%u/bin",
        XDG_CONFIG_HOME: "/home/%h/$HOME/config",
      },
      execPath: "/opt/%u/$DIR/node",
      args: ["/tmp/100%/$HOME/dist/index.js", "daemon", "--service"],
    });

    expect(content).toContain(
      'ExecStart="/opt/%%u/$$DIR/node" "/tmp/100%%/$$HOME/dist/index.js" "daemon" "--service"',
    );
    expect(content).toContain('Environment="PATH=/usr/bin:/opt/%%u/bin"');
    expect(content).toContain(
      'Environment="XDG_CONFIG_HOME=/home/%%h/$HOME/config"',
    );
  });

  it("rejects CR, LF, and NUL directive injection in paths and environment values", () => {
    expect(() =>
      buildSystemdServiceContent({
        environment: { PATH: "/usr/bin\nExecStartPre=/bin/sh -c pwned" },
        execPath: "/usr/bin/node",
        args: ["/tmp/index.js"],
      }),
    ).toThrow(/illegal control characters/);

    expect(() =>
      buildSystemdServiceContent({
        environment: { PATH: "/usr/bin" },
        execPath: "/usr/bin/node\rExecStart=/bin/sh",
        args: ["/tmp/index.js"],
      }),
    ).toThrow(/illegal control characters/);

    expect(() =>
      buildSystemdServiceContent({
        environment: { PATH: "/usr/bin" },
        execPath: "/usr/bin/node",
        args: ["/tmp/index.js\u0000"],
      }),
    ).toThrow(/illegal control characters/);

    expect(() =>
      buildSystemdServiceContent({
        environment: { "BAD=KEY": "1" },
        execPath: "/usr/bin/node",
        args: ["/tmp/index.js"],
      }),
    ).toThrow(/must not contain '='/);
  });
});

describe("getLinuxSystemdServiceFile", () => {
  it("uses the user systemd directory", () => {
    expect(getLinuxSystemdServiceFile("/Users/tester")).toBe(
      "/Users/tester/.config/systemd/user/tokenarena.service",
    );
  });

  it("honors XDG_CONFIG_HOME when provided", () => {
    expect(
      getLinuxSystemdServiceFile("/Users/tester", {
        XDG_CONFIG_HOME: "/custom/config",
      }),
    ).toBe("/custom/config/systemd/user/tokenarena.service");
  });

  it("falls back to ~/.config when XDG_CONFIG_HOME is unset", () => {
    expect(getLinuxSystemdServiceFile("/Users/tester", {})).toBe(
      "/Users/tester/.config/systemd/user/tokenarena.service",
    );
  });
});
