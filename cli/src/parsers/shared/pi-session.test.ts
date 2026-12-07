import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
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

  it("ignores symlinked .jsonl directories in findDirectJsonlFiles without marking partial", async () => {
    const root = makeTempDir("tokenarena-shared-pi-symlink-");
    const targetDir = join(root, "real-dir");
    mkdirSync(targetDir, { recursive: true });
    const symlinkPath = join(root, "link-dir.jsonl");
    symlinkSync(targetDir, symlinkPath);
    const realFile = join(root, "real.jsonl");
    writeSession(realFile, "s-real", 11);

    expect(findDirectJsonlFiles(root)).toEqual([realFile]);

    const parser = new PiSessionParser(
      { id: "shared-pi", name: "Shared Pi", dataDir: root },
      [{ directory: root, findFiles: findDirectJsonlFiles }],
    );
    const result = await parser.parse();
    expect(result.partial).toBeUndefined();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].totalTokens).toBe(11);
  });

  it("guards non-string id/cwd, rejects invalid timestamps, scopes timestampless usageIdentity by sessionId, and deduplicates forked user/zero-usage events", async () => {
    const root = makeTempDir("tokenarena-shared-pi-edge-");

    // Non-string id & cwd + invalid timestamp values (null, false, 0)
    writeFileSync(
      join(root, "a-weird.jsonl"),
      [
        { type: "session", id: 12345, cwd: { bad: true }, timestamp: false },
        {
          type: "message",
          id: "m-1",
          timestamp: null,
          message: {
            role: "assistant",
            model: "m1",
            usage: { input: 10 },
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );

    // Two distinct sessions with identical row.id and no row timestamp must NOT collide
    writeFileSync(
      join(root, "b-sess1.jsonl"),
      [
        {
          type: "session",
          id: "sess-one",
          cwd: "/work/app",
          timestamp: "2026-03-26T10:00:00Z",
        },
        {
          type: "message",
          id: "shared-local-id",
          message: { role: "assistant", model: "m1", usage: { input: 20 } },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );
    writeFileSync(
      join(root, "c-sess2.jsonl"),
      [
        {
          type: "session",
          id: "sess-two",
          cwd: "/work/app",
          timestamp: "2026-03-26T10:00:00Z",
        },
        {
          type: "message",
          id: "shared-local-id",
          message: { role: "assistant", model: "m1", usage: { input: 20 } },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );

    // Two forked files sharing the same sessionId should deduplicate user + zero-usage assistant events
    const sharedRows = [
      {
        type: "session",
        id: "forked-sess",
        cwd: "/work/forked",
        timestamp: "2026-03-26T11:00:00Z",
      },
      {
        type: "message",
        id: "u-1",
        timestamp: "2026-03-26T11:00:01Z",
        message: { role: "user", content: "hello" },
      },
      {
        type: "message",
        id: "a-zero",
        timestamp: "2026-03-26T11:00:02Z",
        message: { role: "assistant", usage: { input: 0, output: 0 } },
      },
      {
        type: "message",
        id: "a-billed",
        timestamp: "2026-03-26T11:00:03Z",
        message: { role: "assistant", model: "m1", usage: { input: 50 } },
      },
    ];
    writeFileSync(
      join(root, "d-fork-1.jsonl"),
      sharedRows.map((r) => JSON.stringify(r)).join("\n"),
    );
    writeFileSync(
      join(root, "e-fork-2.jsonl"),
      [
        ...sharedRows,
        {
          type: "message",
          id: "u-2",
          timestamp: "2026-03-26T11:00:10Z",
          message: { role: "user", content: "follow-up" },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );

    const parser = new PiSessionParser(
      { id: "shared-pi", name: "Shared Pi", dataDir: root },
      [{ directory: root, findFiles: findDirectJsonlFiles }],
    );

    const result = await parser.parse();
    expect(result.partial).toBeUndefined();

    // Both sess-one and sess-two retained (20 + 20 = 40 for project "app")
    const appBucket = result.buckets.find((b) => b.project === "app");
    expect(appBucket?.totalTokens).toBe(40);

    // Forked session deduplicated user (2 unique: u-1, u-2) and assistant (2 unique: a-zero, a-billed)
    const forkedSession = result.sessions.find((s) => s.project === "forked");
    expect(forkedSession).toMatchObject({
      userMessageCount: 2,
      messageCount: 4,
      totalTokens: 50,
    });
  });
});
