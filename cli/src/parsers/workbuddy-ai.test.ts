import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { getWorkBuddyAIProjectsDir, WorkBuddyAIParser } from "./workbuddy-ai";

const makeTempDir = useTempDirs("tokenarena-workbuddy-ai-");

describe("WorkBuddyAIParser", () => {
  it("uses its own native directory", () => {
    expect(getWorkBuddyAIProjectsDir()).toBe(
      join(homedir(), ".workbuddy-ai", "projects"),
    );
  });

  it("lists every transcript it parses", () => {
    const projectsDir = makeTempDir();
    const main = join(projectsDir, "project", "s1.jsonl");
    const subagent = join(projectsDir, "project", "s1", "subagents", "a.jsonl");
    for (const filePath of [main, subagent]) {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, "");
    }

    const parser = new WorkBuddyAIParser(projectsDir);

    expect(parser.listSourceFiles()).toEqual([main, subagent].sort());
  });

  it("returns an empty result for a missing directory", async () => {
    const parser = new WorkBuddyAIParser(join(makeTempDir(), "missing"));

    expect(parser.isInstalled()).toBe(false);
    expect(parser.listSourceFiles()).toEqual([]);
    await expect(parser.parse()).resolves.toEqual({
      buckets: [],
      sessions: [],
    });
  });
});
