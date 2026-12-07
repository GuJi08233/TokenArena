import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ParseResult } from "../domain/types";
import { useTempDirs } from "../testing/temp-dir";

const mocks = vi.hoisted(() => ({ stateDir: "", version: "1.2.3" }));

vi.mock("../infrastructure/runtime/paths", () => ({
  getStateDir: () => mocks.stateDir,
}));
vi.mock("../infrastructure/runtime/cli-version", () => ({
  getCliVersion: () => mocks.version,
}));

import {
  computeCompositeFingerprint,
  computeFileFingerprint,
  computeScanFingerprint,
  computeWalDbFingerprint,
  createFileParseCache,
  getFileParseCachePath,
  getParseCachePath,
  loadCachedParseResult,
  loadCachedRawEntries,
  RAW_ENTRY_RETENTION_DAYS,
  saveCachedParseResult,
  saveCachedRawEntries,
} from "./parse-cache";

const makeTempDir = useTempDirs("tokenarena-cache-");

let sourceDir: string;

/** Write a file and backdate it past the settle window. */
function writeSettled(name: string, content: string) {
  const path = join(sourceDir, name);
  writeFileSync(path, content);
  const old = new Date(Date.now() - 60_000);
  utimesSync(path, old, old);
  return path;
}

function buildResult(totalTokens: number): ParseResult {
  return {
    buckets: [
      {
        source: "claude-code",
        model: "m",
        project: "p",
        bucketStart: "2026-04-01T12:00:00.000Z",
        hostname: "h",
        inputTokens: totalTokens,
        outputTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        totalTokens,
      },
    ],
    sessions: [],
  };
}

beforeEach(() => {
  mocks.stateDir = makeTempDir();
  mocks.version = "1.2.3";
  sourceDir = makeTempDir();
  mkdirSync(sourceDir, { recursive: true });
});

describe("computeScanFingerprint", () => {
  it("is stable for unchanged files", () => {
    const file = writeSettled("a.jsonl", "one");

    expect(computeScanFingerprint([file])).toBe(computeScanFingerprint([file]));
  });

  it("ignores the order the files were listed in", () => {
    const a = writeSettled("a.jsonl", "one");
    const b = writeSettled("b.jsonl", "two");

    expect(computeScanFingerprint([a, b])).toBe(computeScanFingerprint([b, a]));
  });

  it("changes when a file's contents change", () => {
    const file = writeSettled("a.jsonl", "one");
    const before = computeScanFingerprint([file]);
    writeSettled("a.jsonl", "one-but-longer");

    expect(computeScanFingerprint([file])).not.toBe(before);
  });

  it("changes when a file is added", () => {
    const a = writeSettled("a.jsonl", "one");
    const before = computeScanFingerprint([a]);
    const b = writeSettled("b.jsonl", "two");

    expect(computeScanFingerprint([a, b])).not.toBe(before);
  });

  it("changes when the CLI version changes", () => {
    const file = writeSettled("a.jsonl", "one");
    const before = computeScanFingerprint([file]);
    mocks.version = "9.9.9";

    expect(computeScanFingerprint([file])).not.toBe(before);
  });

  it("refuses to fingerprint a file that was just written", () => {
    const path = join(sourceDir, "fresh.jsonl");
    writeFileSync(path, "still being appended to");

    expect(computeScanFingerprint([path])).toBeNull();
  });

  it("refuses to fingerprint a file that has disappeared", () => {
    expect(
      computeScanFingerprint([join(sourceDir, "missing.jsonl")]),
    ).toBeNull();
  });
});

describe("parse cache round trip", () => {
  it("returns the stored result for a matching fingerprint", () => {
    const file = writeSettled("a.jsonl", "one");
    const fingerprint = computeScanFingerprint([file]);

    saveCachedParseResult("claude-code", fingerprint, buildResult(7));

    expect(loadCachedParseResult("claude-code", fingerprint)).toEqual(
      buildResult(7),
    );
  });

  it("misses when the inputs changed", () => {
    const file = writeSettled("a.jsonl", "one");
    saveCachedParseResult(
      "claude-code",
      computeScanFingerprint([file]),
      buildResult(7),
    );
    writeSettled("a.jsonl", "one-but-longer");

    expect(
      loadCachedParseResult("claude-code", computeScanFingerprint([file])),
    ).toBeNull();
  });

  it("never reads or writes without a fingerprint", () => {
    saveCachedParseResult("claude-code", null, buildResult(7));

    expect(loadCachedParseResult("claude-code", null)).toBeNull();
  });

  it("does not cache an incomplete scan", () => {
    const file = writeSettled("a.jsonl", "one");
    const fingerprint = computeScanFingerprint([file]);

    saveCachedParseResult("claude-code", fingerprint, {
      ...buildResult(7),
      incomplete: true,
    });

    expect(loadCachedParseResult("claude-code", fingerprint)).toBeNull();
  });

  it("misses instead of throwing on a corrupt cache file", () => {
    const file = writeSettled("a.jsonl", "one");
    const fingerprint = computeScanFingerprint([file]);
    saveCachedParseResult("claude-code", fingerprint, buildResult(7));
    writeFileSync(getParseCachePath("claude-code"), "{ not json");

    expect(loadCachedParseResult("claude-code", fingerprint)).toBeNull();
  });

  it("misses on a cache written by an older format", () => {
    const file = writeSettled("a.jsonl", "one");
    const fingerprint = computeScanFingerprint([file]);
    saveCachedParseResult("claude-code", fingerprint, buildResult(7));
    writeFileSync(
      getParseCachePath("claude-code"),
      JSON.stringify({ formatVersion: 0, fingerprint, result: buildResult(7) }),
    );

    expect(loadCachedParseResult("claude-code", fingerprint)).toBeNull();
  });

  it("keeps each tool's cache separate", () => {
    const file = writeSettled("a.jsonl", "one");
    const fingerprint = computeScanFingerprint([file]);

    saveCachedParseResult("claude-code", fingerprint, buildResult(7));

    expect(loadCachedParseResult("codex", fingerprint)).toBeNull();
  });
});

describe("WAL-aware composite fingerprinting", () => {
  function backdate(path: string, ageMs = 60_000) {
    const old = new Date(Date.now() - ageMs);
    utimesSync(path, old, old);
  }

  it("is stable for settled SQLite databases and invalidates on WAL changes", () => {
    const dbPath = writeSettled(
      "usage.db",
      "SQLite format 3\0".padEnd(100, "a"),
    );
    const first = computeCompositeFingerprint({ sqliteDbs: [dbPath] });
    expect(first).not.toBeNull();
    expect(computeCompositeFingerprint({ sqliteDbs: [dbPath] })).toBe(first);

    // Adding an uncheckpointed WAL file invalidates the fingerprint.
    const walPath = `${dbPath}-wal`;
    writeFileSync(walPath, "wal-header-v1".padEnd(128, "1"));
    // Fresh WAL within SETTLE_MS refuses caching.
    expect(computeCompositeFingerprint({ sqliteDbs: [dbPath] })).toBeNull();

    backdate(walPath);
    const withWal1 = computeCompositeFingerprint({ sqliteDbs: [dbPath] });
    expect(withWal1).not.toBeNull();
    expect(withWal1).not.toBe(first);

    // In-place WAL overwrite with identical size and identical mtime still
    // invalidates via WAL header/tail bytes.
    const walMtime = new Date(Date.now() - 60_000);
    utimesSync(walPath, walMtime, walMtime);
    const beforeOverwrite = computeCompositeFingerprint({
      sqliteDbs: [dbPath],
    });
    writeFileSync(walPath, "wal-header-v2".padEnd(128, "2"));
    utimesSync(walPath, walMtime, walMtime);
    const afterOverwrite = computeCompositeFingerprint({
      sqliteDbs: [dbPath],
    });
    expect(afterOverwrite).not.toBeNull();
    expect(afterOverwrite).not.toBe(beforeOverwrite);
  });

  it("refuses to cache when a non-empty rollback journal is present", () => {
    const dbPath = writeSettled(
      "usage.db",
      "SQLite format 3\0".padEnd(100, "a"),
    );
    const journalPath = `${dbPath}-journal`;
    writeFileSync(journalPath, "active-journal");
    backdate(journalPath);

    expect(computeCompositeFingerprint({ sqliteDbs: [dbPath] })).toBeNull();
    expect(computeWalDbFingerprint(dbPath)).toBeNull();
  });

  it("combines plain files and SQLite databases", () => {
    const dbPath = writeSettled(
      "usage.db",
      "SQLite format 3\0".padEnd(100, "a"),
    );
    const auxFile = writeSettled("bots.json", "[]");
    const before = computeCompositeFingerprint({
      files: [auxFile],
      sqliteDbs: [dbPath],
    });
    writeSettled("bots.json", '[{"id":1}]');
    const after = computeCompositeFingerprint({
      files: [auxFile],
      sqliteDbs: [dbPath],
    });

    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it("invalidates composite fingerprint when -shm header bytes change with same size and mtime", () => {
    const dbPath = writeSettled(
      "usage.db",
      "SQLite format 3\0".padEnd(100, "a"),
    );
    const shmPath = `${dbPath}-shm`;
    const shmMtime = new Date(Date.now() - 60_000);
    writeFileSync(shmPath, "shm-header-v1".padEnd(256, "a"));
    utimesSync(shmPath, shmMtime, shmMtime);

    const before = computeCompositeFingerprint({ sqliteDbs: [dbPath] });
    expect(before).not.toBeNull();

    writeFileSync(shmPath, "shm-header-v2".padEnd(256, "a"));
    utimesSync(shmPath, shmMtime, shmMtime);

    const after = computeCompositeFingerprint({ sqliteDbs: [dbPath] });
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it("re-applies retention window filtering when replaying cached raw entries", () => {
    const file = writeSettled("a.jsonl", "one");
    const fp = computeScanFingerprint([file]);
    const now = Date.now();
    const recentTs = now - 5 * 24 * 60 * 60_000;
    const borderlineTs =
      now - (RAW_ENTRY_RETENTION_DAYS - 1) * 24 * 60 * 60_000;

    saveCachedRawEntries("codex", fp, [
      {
        ts: recentTs,
        source: "codex",
        model: "gpt-5",
        project: "demo",
        inputTokens: 10,
        outputTokens: 5,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 15,
      },
      {
        ts: borderlineTs,
        source: "codex",
        model: "gpt-5",
        project: "demo",
        inputTokens: 20,
        outputTokens: 5,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 25,
      },
    ]);

    // 3 days later, borderlineTs has aged past the 90-day retention cutoff.
    const replayed = loadCachedRawEntries(
      "codex",
      fp,
      now + 3 * 24 * 60 * 60_000,
    );
    expect(replayed).toHaveLength(1);
    expect(replayed?.[0]?.ts).toBe(recentTs);
  });
});

describe("per-file incremental cache", () => {
  it("persists settled entries, prunes removed keys, and invalidates on CLI version change", () => {
    const a = writeSettled("a.jsonl", "line-a");
    const b = writeSettled("b.jsonl", "line-b");
    const fpA = computeFileFingerprint(a);
    const fpB = computeFileFingerprint(b);
    expect(fpA).not.toBeNull();
    expect(fpB).not.toBeNull();

    const writer = createFileParseCache("codex");
    writer.set(a, fpA, { tokens: 10 });
    writer.set(b, fpB, { tokens: 20 });
    writer.flush();

    const reader = createFileParseCache("codex");
    expect(reader.get(a, fpA)).toEqual({ tokens: 10 });
    expect(reader.get(b, fpB)).toEqual({ tokens: 20 });

    reader.prune(new Set([a]));
    reader.flush();

    const afterPrune = createFileParseCache("codex");
    expect(afterPrune.get(a, fpA)).toEqual({ tokens: 10 });
    expect(afterPrune.get(b, fpB)).toBeUndefined();

    // Corrupt file degrades gracefully to cache miss.
    writeFileSync(getFileParseCachePath("codex"), "{bad-json");
    expect(createFileParseCache("codex").get(a, fpA)).toBeUndefined();

    // Version bump invalidates cached entries.
    const v1Writer = createFileParseCache("codex");
    v1Writer.set(a, fpA, { tokens: 10 });
    v1Writer.flush();
    mocks.version = "2.0.0";
    expect(createFileParseCache("codex").get(a, fpA)).toBeUndefined();
  });

  it("refuses to fingerprint fresh or missing files", () => {
    const fresh = join(sourceDir, "fresh.jsonl");
    writeFileSync(fresh, "active");
    expect(computeFileFingerprint(fresh)).toBeNull();
    expect(computeFileFingerprint(join(sourceDir, "absent.jsonl"))).toBeNull();
  });

  it("replays unchanged settled files in ClaudeCodeParser, CodexParser, and AgyParser", async () => {
    const backdate = (path: string) => {
      const old = new Date(Date.now() - 60_000);
      utimesSync(path, old, old);
    };

    // 1. CodexParser incremental file cache
    const codexDir = join(sourceDir, "codex");
    mkdirSync(codexDir, { recursive: true });
    const rolloutA = join(codexDir, "rollout-a.jsonl");
    const rolloutB = join(codexDir, "rollout-b.jsonl");
    const makeRollout = (id: string, input: number) =>
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-01T10:00:00.000Z",
          payload: { id, cwd: "/work/demo" },
        }),
        JSON.stringify({
          type: "turn_context",
          timestamp: "2026-12-01T10:00:01.000Z",
          payload: { model: "gpt-5" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-01T10:00:02.000Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: input, output_tokens: 10 },
            },
          },
        }),
      ].join("\n");

    writeFileSync(rolloutA, makeRollout("t-a", 100));
    backdate(rolloutA);
    writeFileSync(rolloutB, makeRollout("t-b", 200));

    const { CodexParser } = await import("../parsers/codex");
    const codexParser = new CodexParser(codexDir);
    const codexCache1 = createFileParseCache("codex");
    const firstCodex = await codexParser.parseWithFileCache(codexCache1);
    codexCache1.flush();

    // Update only the active rollout; settled rolloutA comes from file cache.
    writeFileSync(rolloutB, makeRollout("t-b", 500));
    const codexCache2 = createFileParseCache("codex");
    const secondCodex = await codexParser.parseWithFileCache(codexCache2);
    const fullCodex = await codexParser.parse();

    expect(firstCodex.buckets[0]?.inputTokens).toBe(300);
    expect(secondCodex).toEqual(fullCodex);
    expect(secondCodex.buckets[0]?.inputTokens).toBe(600);

    // 2. ClaudeCodeParser incremental file cache
    const claudeRoot = join(sourceDir, "claude");
    const claudeProj = join(claudeRoot, "projects", "-work-demo");
    mkdirSync(claudeProj, { recursive: true });
    const claudeFile = join(claudeProj, "s1.jsonl");
    writeFileSync(
      claudeFile,
      JSON.stringify({
        type: "assistant",
        uuid: "u1",
        timestamp: "2026-12-01T10:00:01.000Z",
        requestId: "r1",
        message: {
          id: "m1",
          model: "claude-sonnet-4",
          stop_reason: "end_turn",
          usage: { input_tokens: 40, output_tokens: 20 },
        },
      }),
    );
    backdate(claudeFile);

    const { ClaudeCodeParser } = await import("../parsers/claude-code");
    const claudeParser = new ClaudeCodeParser(() => [claudeRoot]);
    const claudeCache1 = createFileParseCache("claude-code");
    const firstClaude = await claudeParser.parseWithFileCache(claudeCache1);
    claudeCache1.flush();
    const claudeCache2 = createFileParseCache("claude-code");
    const secondClaude = await claudeParser.parseWithFileCache(claudeCache2);
    expect(secondClaude).toEqual(firstClaude);
    expect(secondClaude.buckets[0]?.totalTokens).toBe(60);

    // 3. AgyParser incremental file cache
    const agyBrain = join(sourceDir, "agy-brain");
    const agyLog = join(
      agyBrain,
      "s1",
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    mkdirSync(join(agyBrain, "s1", ".system_generated", "logs"), {
      recursive: true,
    });
    writeFileSync(
      agyLog,
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-01T10:00:01Z",
        model: "gemini-4-neon",
        input_tokens: 80,
        output_tokens: 20,
      }),
    );
    backdate(agyLog);

    const { AgyParser } = await import("../parsers/agy");
    const agyParser = new AgyParser({ brainRoots: [agyBrain] });
    const agyCache1 = createFileParseCache("agy");
    const firstAgy = await agyParser.parseWithFileCache(agyCache1);
    agyCache1.flush();
    const agyCache2 = createFileParseCache("agy");
    const secondAgy = await agyParser.parseWithFileCache(agyCache2);
    expect(secondAgy).toEqual(firstAgy);
    expect(secondAgy.buckets[0]?.totalTokens).toBe(100);
  });
});
