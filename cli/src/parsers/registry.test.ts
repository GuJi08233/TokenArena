import { describe, expect, it } from "vitest";
import {
  detectInstalledTools,
  getAllTools,
  getParser,
  isToolInstalled,
  registerParser,
} from "./registry";
import type { IParser } from "./types";

describe("detectInstalledTools", () => {
  it("uses parser-specific installation detection when available", () => {
    const parser: IParser = {
      tool: {
        id: "test-installed-via-hook",
        name: "Test Tool",
        dataDir: "Z:\\path-that-does-not-exist",
      },
      parse: async () => ({ buckets: [], sessions: [] }),
      isInstalled: () => true,
    };

    registerParser(parser);

    const detected = detectInstalledTools().map((tool) => tool.id);
    expect(detected).toContain("test-installed-via-hook");
  });

  it("updates existing TOOLS entry in place when re-registering a tool ID", () => {
    const id = "test-reregister-tool";
    const first: IParser = {
      tool: { id, name: "First Name", dataDir: "/tmp/first" },
      parse: async () => ({ buckets: [], sessions: [] }),
      isInstalled: () => false,
    };
    const second: IParser = {
      tool: { id, name: "Updated Name", dataDir: "/tmp/second" },
      parse: async () => ({ buckets: [], sessions: [] }),
      isInstalled: () => true,
    };

    registerParser(first);
    registerParser(second);

    const matchingTools = getAllTools().filter((tool) => tool.id === id);
    expect(matchingTools).toHaveLength(1);
    expect(matchingTools[0]).toEqual({
      id,
      name: "Updated Name",
      dataDir: "/tmp/second",
    });
    expect(getParser(id)).toBe(second);
    expect(isToolInstalled(id)).toBe(true);
  });

  it("guards throwing isInstalled hooks so one broken tool cannot crash detection", () => {
    const brokenId = "test-throwing-tool";
    const healthyId = "test-healthy-after-throwing";

    registerParser({
      tool: { id: brokenId, name: "Broken Tool", dataDir: "/tmp/broken" },
      parse: async () => ({ buckets: [], sessions: [] }),
      isInstalled: () => {
        throw new Error("EACCES: permission denied");
      },
    });
    registerParser({
      tool: { id: healthyId, name: "Healthy Tool", dataDir: "/tmp/healthy" },
      parse: async () => ({ buckets: [], sessions: [] }),
      isInstalled: () => true,
    });

    expect(isToolInstalled(brokenId)).toBe(false);
    const detected = detectInstalledTools().map((tool) => tool.id);
    expect(detected).not.toContain(brokenId);
    expect(detected).toContain(healthyId);
  });
});
