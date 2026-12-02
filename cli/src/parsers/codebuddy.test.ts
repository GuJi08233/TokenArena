import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { CodeBuddyParser, getCodeBuddyProjectsDir } from "./codebuddy";

const makeTempDir = useTempDirs("tokenarena-codebuddy-");

describe("CodeBuddy paths", () => {
  it("uses the native config directory by default", () => {
    expect(getCodeBuddyProjectsDir({})).toBe(
      join(homedir(), ".codebuddy", "projects"),
    );
  });

  it("appends projects to CODEBUDDY_CONFIG_DIR", () => {
    expect(
      getCodeBuddyProjectsDir({ CODEBUDDY_CONFIG_DIR: " /tmp/codebuddy " }),
    ).toBe(join("/tmp/codebuddy", "projects"));
  });
});

describe("CodeBuddyParser", () => {
  it("deduplicates steps and strips the custom-local model prefix", async () => {
    const projectsDir = makeTempDir();
    const projectDir = join(projectsDir, "project");
    mkdirSync(projectDir, { recursive: true });
    const call = (id: string, stepSeq: number, inputTokens: number) => ({
      id,
      sessionId: "s1",
      timestamp: Date.parse("2026-12-01T12:00:00.000Z"),
      type: "function_call",
      providerData: {
        messageId: "m1",
        stepSeq,
        requestModelId: "custom-local:deepseek-flash",
        model: "display-alias",
        rawUsage: {
          prompt_tokens: inputTokens,
          completion_tokens: 2,
          prompt_cache_hit_tokens: 10,
        },
      },
    });
    writeFileSync(
      join(projectDir, "s1.jsonl"),
      `${[call("c1", 1, 100), call("c1-copy", 1, 100), call("c2", 2, 50)]
        .map((row) => JSON.stringify(row))
        .join("\n")}\n`,
    );

    const result = await new CodeBuddyParser(projectsDir).parse();

    expect(result.buckets[0]).toMatchObject({
      source: "codebuddy",
      model: "deepseek-flash",
      inputTokens: 130,
      outputTokens: 4,
      cachedTokens: 20,
      totalTokens: 154,
    });
  });

  it("lists main and subagent transcripts", () => {
    const projectsDir = makeTempDir();
    const main = join(projectsDir, "project", "s1.jsonl");
    const subagent = join(projectsDir, "project", "s1", "subagents", "a.jsonl");
    for (const filePath of [main, subagent]) {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, "");
    }

    const parser = new CodeBuddyParser(projectsDir);

    expect(parser.listSourceFiles()).toEqual([main, subagent].sort());
  });

  it("returns an empty result for a missing directory", async () => {
    const parser = new CodeBuddyParser(join(makeTempDir(), "missing"));

    expect(parser.isInstalled()).toBe(false);
    expect(parser.listSourceFiles()).toEqual([]);
    await expect(parser.parse()).resolves.toEqual({
      buckets: [],
      sessions: [],
    });
  });

  it("skips scanning when CodeBuddy points to the same directory as WorkBuddy", async () => {
    const sharedDir = makeTempDir();
    const projectDir = join(sharedDir, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "s1.jsonl"),
      `${JSON.stringify({
        id: "c1",
        sessionId: "s1",
        timestamp: Date.parse("2026-12-01T12:00:00.000Z"),
        type: "function_call",
        providerData: {
          messageId: "m1",
          stepSeq: 1,
          model: "glm-5",
          rawUsage: { prompt_tokens: 100, completion_tokens: 20 },
        },
      })}\n`,
    );

    const parser = new CodeBuddyParser(sharedDir, () => [sharedDir]);
    expect(parser.isInstalled()).toBe(false);
    expect(parser.listSourceFiles()).toEqual([]);
    await expect(parser.parse()).resolves.toEqual({
      buckets: [],
      sessions: [],
    });
  });
});
