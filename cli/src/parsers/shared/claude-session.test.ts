import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../../testing/temp-dir";
import type { FileParseCache } from "../types";

const unreadablePaths = vi.hoisted(() => new Set<string>());

vi.mock("../../infrastructure/fs/utils", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infrastructure/fs/utils")>();
  return {
    ...actual,
    readFileSafe: (filePath: string) => {
      if (unreadablePaths.has(filePath)) return null;
      return actual.readFileSafe(filePath);
    },
  };
});

import { ClaudeSessionParser, getClaudeRoots } from "./claude-session";

const makeTempDir = useTempDirs("tokenarena-claude-session-");

function createMemoryFileCache(): {
  cache: FileParseCache;
  setCalls: string[];
} {
  const store = new Map<string, { fingerprint: string; value: unknown }>();
  const setCalls: string[] = [];
  return {
    setCalls,
    cache: {
      get<T>(key: string, fingerprint: string | null): T | undefined {
        if (!fingerprint) return undefined;
        const entry = store.get(key);
        return entry && entry.fingerprint === fingerprint
          ? (entry.value as T)
          : undefined;
      },
      set<T>(key: string, fingerprint: string | null, value: T): void {
        if (!fingerprint) return;
        setCalls.push(key);
        store.set(key, { fingerprint, value });
      },
      prune(activeKeys: ReadonlySet<string>): void {
        for (const key of store.keys()) {
          if (!activeKeys.has(key)) store.delete(key);
        }
      },
      flush(): void {},
    },
  };
}

function writeSettledFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf-8");
  const old = new Date(Date.now() - 60_000);
  utimesSync(filePath, old, old);
}

const VALID_ASSISTANT_LINE = JSON.stringify({
  type: "assistant",
  uuid: "u-valid",
  timestamp: "2026-04-01T12:00:00.000Z",
  requestId: "req-1",
  message: {
    id: "msg-1",
    model: "claude-sonnet-4-5",
    stop_reason: "end_turn",
    usage: { input_tokens: 120, output_tokens: 30 },
  },
});

describe("getClaudeRoots", () => {
  it("expands ~ and ~/ (and ~\\) without mangling ~otheruser paths", () => {
    const home = "/home/tester";
    expect(getClaudeRoots({ CLAUDE_CONFIG_DIR: "~" }, home)).toEqual([
      join(home, ".claude"),
      home,
    ]);
    expect(
      getClaudeRoots({ CLAUDE_CONFIG_DIR: "~/.claude-work/" }, home),
    ).toEqual([join(home, ".claude"), join(home, ".claude-work")]);
    expect(
      getClaudeRoots({ CLAUDE_CONFIG_DIR: "~\\.claude-win" }, home),
    ).toEqual([join(home, ".claude"), join(home, ".claude-win")]);
    expect(
      getClaudeRoots({ CLAUDE_CONFIG_DIR: "~alice/.claude" }, home),
    ).toEqual([join(home, ".claude"), "~alice/.claude"]);
  });
});

describe("ClaudeSessionParser partial/cache behavior", () => {
  it("marks corrupt JSONL lines partial, retains valid rows, and does not store partial files in fileCache", async () => {
    const root = makeTempDir();
    const corruptFile = join(root, "projects", "-work-app", "corrupt.jsonl");
    const cleanFile = join(root, "projects", "-work-app", "clean.jsonl");

    writeSettledFile(
      corruptFile,
      [VALID_ASSISTANT_LINE, "{truncated json line"].join("\n"),
    );
    writeSettledFile(
      cleanFile,
      JSON.stringify({
        type: "assistant",
        uuid: "u-clean",
        timestamp: "2026-04-01T12:01:00.000Z",
        requestId: "req-2",
        message: {
          id: "msg-2",
          model: "claude-sonnet-4-5",
          stop_reason: "end_turn",
          usage: { input_tokens: 50, output_tokens: 20 },
        },
      }),
    );

    const parser = new ClaudeSessionParser(
      { id: "claude-test", name: "Claude Test", dataDir: root },
      { roots: () => [root] },
    );

    const { cache, setCalls } = createMemoryFileCache();
    const result = await parser.parseWithFileCache(cache);

    expect(result.partial).toBe(true);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 170,
      outputTokens: 50,
      totalTokens: 220,
    });
    // Clean file was cached, corrupt file was NOT cached.
    expect(setCalls.some((k) => k.startsWith(`${cleanFile}\u0000`))).toBe(true);
    expect(setCalls.some((k) => k.startsWith(`${corruptFile}\u0000`))).toBe(
      false,
    );
  });

  it("marks existing files that fail to read (readFileSafe === null) as partial and skips caching them", async () => {
    const root = makeTempDir();
    const lockedFile = join(root, "projects", "-work-app", "locked.jsonl");
    writeSettledFile(lockedFile, VALID_ASSISTANT_LINE);
    unreadablePaths.add(lockedFile);

    try {
      const parser = new ClaudeSessionParser(
        { id: "claude-test", name: "Claude Test", dataDir: root },
        { roots: () => [root] },
      );

      const { cache, setCalls } = createMemoryFileCache();
      const result = await parser.parseWithFileCache(cache);

      expect(result.partial).toBe(true);
      expect(result.buckets).toEqual([]);
      expect(setCalls).toEqual([]);
    } finally {
      unreadablePaths.delete(lockedFile);
    }
  });
});
