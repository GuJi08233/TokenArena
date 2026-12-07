import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { getParser } from "./registry";
import { getWorkBuddyProjectsDir, WorkBuddyParser } from "./workbuddy";

const makeTempDir = useTempDirs("tokenarena-workbuddy-");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("WorkBuddy paths", () => {
  it("uses the native config directory by default", () => {
    expect(getWorkBuddyProjectsDir({})).toBe(
      join(homedir(), ".workbuddy", "projects"),
    );
  });

  it("appends projects to WORKBUDDY_CONFIG_DIR and expands home", () => {
    expect(
      getWorkBuddyProjectsDir({ WORKBUDDY_CONFIG_DIR: " /tmp/workbuddy " }),
    ).toBe(join("/tmp/workbuddy", "projects"));
    expect(
      getWorkBuddyProjectsDir({ WORKBUDDY_CONFIG_DIR: "~/custom-workbuddy" }),
    ).toBe(join(homedir(), "custom-workbuddy", "projects"));
  });
});

describe("WorkBuddyParser", () => {
  it("parses rawUsage under the WorkBuddy source", async () => {
    const projectsDir = makeTempDir();
    const projectDir = join(projectsDir, "work-project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "s1.jsonl"),
      `${JSON.stringify({
        id: "a1",
        sessionId: "s1",
        timestamp: Date.parse("2026-12-01T12:00:00.000Z"),
        type: "message",
        role: "assistant",
        cwd: "/work/project",
        providerData: {
          model: "glm-5",
          rawUsage: { prompt_tokens: 10, completion_tokens: 2 },
        },
      })}\n`,
    );

    const result = await new WorkBuddyParser(projectsDir).parse();

    expect(result.buckets[0]).toMatchObject({
      source: "workbuddy",
      model: "glm-5",
      totalTokens: 12,
    });
  });

  it("lists main and subagent transcripts but not sidecar files", () => {
    const projectsDir = makeTempDir();
    const projectDir = join(projectsDir, "work-project");
    const main = join(projectDir, "s1.jsonl");
    const subagent = join(projectDir, "s1", "subagents", "agent-1.jsonl");
    const sidecar = join(projectDir, "s1", "tool-results", "result.jsonl");
    for (const filePath of [main, subagent, sidecar]) {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, "");
    }
    writeFileSync(join(projectDir, "notes.txt"), "");

    const parser = new WorkBuddyParser(projectsDir);

    expect(parser.listSourceFiles()).toEqual([main, subagent].sort());
  });

  it("returns an empty result for a missing directory", async () => {
    const parser = new WorkBuddyParser(join(makeTempDir(), "missing"));

    expect(parser.isInstalled()).toBe(false);
    expect(parser.listSourceFiles()).toEqual([]);
    await expect(parser.parse()).resolves.toEqual({
      buckets: [],
      sessions: [],
    });
  });

  it("resolves WORKBUDDY_CONFIG_DIR dynamically after module import and construction", async () => {
    const configDir = makeTempDir();
    const projectDir = join(configDir, "projects", "dynamic-project");
    mkdirSync(projectDir, { recursive: true });
    const sessionFile = join(projectDir, "s-dyn.jsonl");
    writeFileSync(
      sessionFile,
      `${JSON.stringify({
        id: "a-dyn",
        sessionId: "s-dyn",
        timestamp: Date.parse("2026-12-01T12:00:00.000Z"),
        type: "message",
        role: "assistant",
        cwd: "/work/dynamic",
        providerData: {
          model: "glm-5",
          rawUsage: { prompt_tokens: 25, completion_tokens: 5 },
        },
      })}\n`,
    );

    const registered = getParser("workbuddy");
    expect(registered).toBeInstanceOf(WorkBuddyParser);

    vi.stubEnv("WORKBUDDY_CONFIG_DIR", configDir);

    expect(registered?.tool.dataDir).toBe(join(configDir, "projects"));
    expect(registered?.isInstalled?.()).toBe(true);
    expect(registered?.listSourceFiles?.()).toEqual([sessionFile]);
    const result = await registered?.parse();
    expect(result?.buckets[0]).toMatchObject({
      source: "workbuddy",
      project: "dynamic",
      totalTokens: 30,
    });
  });
});
