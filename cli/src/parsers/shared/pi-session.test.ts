import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../../testing/temp-dir";
import {
  findDirectJsonlFiles,
  PiSessionParser,
  type PiSessionSource,
} from "./pi-session";

const readPaths = vi.hoisted(() => [] as string[]);

vi.mock("../../infrastructure/fs/utils", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infrastructure/fs/utils")>();
  return {
    ...actual,
    readFileSafe: (path: string) => {
      readPaths.push(path);
      return actual.readFileSafe(path);
    },
  };
});

const makeTempDir = useTempDirs();

function writeSession(path: string, id: string, input: number) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(
    path,
    [
      {
        type: "session",
        id,
        cwd: `/work/${id}`,
        timestamp: "2026-03-26T10:00:00Z",
      },
      {
        type: "message",
        id: `${id}-request`,
        timestamp: "2026-03-26T10:00:01Z",
        message: {
          role: "assistant",
          model: "shared-model",
          usage: { input },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
}

describe("PiSessionParser", () => {
  it("lists every file parse reads across recursive and flat sources", async () => {
    const root = makeTempDir("tokenarena-shared-pi-");
    const recursiveDir = join(root, "recursive");
    const flatDir = join(root, "flat");
    const recursiveFile = join(recursiveDir, "nested", "recursive.jsonl");
    const flatFile = join(flatDir, "flat.jsonl");
    const ignoredNestedFile = join(flatDir, "nested", "ignored.jsonl");
    writeSession(recursiveFile, "recursive", 2);
    writeSession(flatFile, "flat", 3);
    writeSession(ignoredNestedFile, "ignored", 100);

    const sources: PiSessionSource[] = [
      { directory: recursiveDir },
      { directory: flatDir, findFiles: findDirectJsonlFiles },
    ];
    const parser = new PiSessionParser(
      { id: "shared-pi", name: "Shared Pi", dataDir: root },
      sources,
    );
    const listed = parser.listSourceFiles();

    expect(listed).toEqual(expect.arrayContaining([recursiveFile, flatFile]));
    expect(listed).toHaveLength(2);
    expect(listed).not.toContain(ignoredNestedFile);

    readPaths.length = 0;
    const result = await parser.parse();

    expect(readPaths).toEqual(listed);
    expect(result.buckets).toHaveLength(2);
    expect(result.buckets[0]).toMatchObject({
      source: "shared-pi",
      project: "recursive",
      inputTokens: 2,
      totalTokens: 2,
    });
    expect(result.buckets[1]).toMatchObject({
      source: "shared-pi",
      project: "flat",
      inputTokens: 3,
      totalTokens: 3,
    });
  });

  it("returns no sessions when no source files exist", async () => {
    const parser = new PiSessionParser(
      { id: "shared-pi", name: "Shared Pi", dataDir: "missing" },
      [{ directory: "missing" }],
    );

    expect(parser.listSourceFiles()).toEqual([]);
    expect(parser.isInstalled()).toBe(false);
    await expect(parser.parse()).resolves.toEqual({
      buckets: [],
      sessions: [],
    });
  });

  it("marks malformed JSONL lines partial while retaining valid usage", async () => {
    const root = makeTempDir("tokenarena-shared-pi-partial-");
    const filePath = join(root, "s1.jsonl");
    writeSession(filePath, "s1", 7);
    writeFileSync(filePath, "\n{broken\n", { flag: "a" });

    const parser = new PiSessionParser(
      { id: "shared-pi", name: "Shared Pi", dataDir: root },
      [{ directory: root, findFiles: findDirectJsonlFiles }],
    );

    const result = await parser.parse();
    expect(result.partial).toBe(true);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 7,
      totalTokens: 7,
    });
  });
});
