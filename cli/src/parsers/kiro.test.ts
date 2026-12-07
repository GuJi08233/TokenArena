import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  KiroParser,
  type ModelWindow,
  normalizeModelName,
  parseDbTimestamp,
  resolveModel,
} from "./kiro";

const makeTempDir = useTempDirs("tokenarena-kiro-");

function makeTimeline(
  windows: Array<{ startMs: number; endMs: number; model: string }>,
): ModelWindow[] {
  const sorted = [...windows]
    .sort((a, b) => a.startMs - b.startMs)
    .map((w) => ({ ...w, prefixMaxEndMs: w.endMs }));
  let running = -Infinity;
  for (const w of sorted) {
    if (w.endMs > running) running = w.endMs;
    w.prefixMaxEndMs = running;
  }
  return sorted;
}

function createKiroSqliteDb(
  basePath: string,
  rows: Array<{
    model: string;
    tokens_prompt: number | null;
    tokens_generated: number | null;
    timestamp: string | number | null;
  }>,
): string {
  const devData = join(basePath, "dev_data");
  mkdirSync(devData, { recursive: true });
  const dbPath = join(devData, "devdata.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE tokens_generated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        model TEXT,
        tokens_prompt INTEGER,
        tokens_generated INTEGER,
        timestamp TEXT
      )
    `);
    const insert = db.prepare(
      "INSERT INTO tokens_generated (model, tokens_prompt, tokens_generated, timestamp) VALUES (?, ?, ?, ?)",
    );
    for (const row of rows) {
      insert.run(
        row.model,
        row.tokens_prompt,
        row.tokens_generated,
        row.timestamp,
      );
    }
  } finally {
    db.close();
  }
  return dbPath;
}

describe("KiroParser helpers", () => {
  it("parses bare SQLite timestamps, Z/offset ISO timestamps, and numeric epochs", () => {
    expect(parseDbTimestamp("2026-03-01 12:34:56")?.toISOString()).toBe(
      "2026-03-01T12:34:56.000Z",
    );
    expect(parseDbTimestamp("2026-03-01T12:34:56Z")?.toISOString()).toBe(
      "2026-03-01T12:34:56.000Z",
    );
    expect(parseDbTimestamp("2026-03-01T20:34:56+08:00")?.toISOString()).toBe(
      "2026-03-01T12:34:56.000Z",
    );
    expect(parseDbTimestamp(1_772_368_496)?.toISOString()).toBe(
      "2026-03-01T12:34:56.000Z",
    );
    expect(parseDbTimestamp(1_772_368_496_000)?.toISOString()).toBe(
      "2026-03-01T12:34:56.000Z",
    );
    expect(parseDbTimestamp("1772368496")?.toISOString()).toBe(
      "2026-03-01T12:34:56.000Z",
    );
    expect(parseDbTimestamp(0)).toBeNull();
    expect(parseDbTimestamp("")).toBeNull();
    expect(parseDbTimestamp(null)).toBeNull();
    expect(parseDbTimestamp("not-a-timestamp")).toBeNull();
  });

  it("normalizes uppercase enum names and Bedrock version suffixes without mangling model versions", () => {
    expect(normalizeModelName("CLAUDE_SONNET_4_20250514_V1_0")).toBe(
      "claude-sonnet-4",
    );
    expect(normalizeModelName("CLAUDE_SONNET_4_5_V1_0")).toBe(
      "claude-sonnet-4-5",
    );
    expect(normalizeModelName("CLAUDE_SONNET_4_V1")).toBe("claude-sonnet-4");
    expect(normalizeModelName("claude-sonnet-4-20250514-v1:0")).toBe(
      "claude-sonnet-4",
    );
    expect(normalizeModelName("claude-sonnet-4-5-v1:0")).toBe(
      "claude-sonnet-4-5",
    );
    expect(normalizeModelName("deepseek-v3")).toBe("deepseek-v3");
    expect(normalizeModelName("   ")).toBeNull();
    expect(normalizeModelName(null)).toBeNull();
  });

  it("breaks resolveModel ties in favor of the earlier index across left, right, and enclosing windows", () => {
    const base = Date.UTC(2026, 3, 1, 12, 0, 0);

    // Equal distance on the left: index 0 and index 1 both end at base + 10_000;
    // query at base + 20_000 must pick earlier index ("model-a").
    const leftTie = makeTimeline([
      { startMs: base, endMs: base + 10_000, model: "model-a" },
      { startMs: base + 5_000, endMs: base + 10_000, model: "model-b" },
    ]);
    expect(resolveModel(leftTie, new Date(base + 20_000))).toBe("model-a");

    // Equal distance across left and right: left index 0 wins over right index 1.
    const crossTie = makeTimeline([
      { startMs: base, endMs: base + 10_000, model: "left-model" },
      { startMs: base + 30_000, endMs: base + 40_000, model: "right-model" },
    ]);
    expect(resolveModel(crossTie, new Date(base + 20_000))).toBe("left-model");

    // Equal distance on the right: earlier index wins.
    const rightTie = makeTimeline([
      { startMs: base + 30_000, endMs: base + 40_000, model: "right-first" },
      { startMs: base + 30_000, endMs: base + 50_000, model: "right-second" },
    ]);
    expect(resolveModel(rightTie, new Date(base + 20_000))).toBe("right-first");

    // Overlapping enclosing windows: earliest index wins.
    const enclosingTie = makeTimeline([
      { startMs: base, endMs: base + 60_000, model: "outer-first" },
      { startMs: base + 10_000, endMs: base + 30_000, model: "inner-second" },
    ]);
    expect(resolveModel(enclosingTie, new Date(base + 20_000))).toBe(
      "outer-first",
    );

    // Strictly outside 10-minute tolerance returns null.
    expect(
      resolveModel(leftTie, new Date(base + 10_000 + 10 * 60 * 1000)),
    ).toBeNull();
  });
});

describe("KiroParser", () => {
  it("reads devdata.sqlite readonly, resolves models from .chat timeline, and handles Z/offset/epoch timestamps", async () => {
    const base = makeTempDir();
    const t1 = Date.UTC(2026, 3, 1, 10, 0, 0);
    const t2 = Date.UTC(2026, 3, 1, 11, 0, 0);

    createKiroSqliteDb(base, [
      {
        model: "agent",
        tokens_prompt: 1000,
        tokens_generated: 250,
        timestamp: "2026-04-01 10:00:00",
      },
      {
        model: "CLAUDE_SONNET_4_5_V1_0",
        tokens_prompt: 500,
        tokens_generated: 100,
        timestamp: "2026-04-01T11:00:00Z",
      },
      {
        model: "claude-sonnet-4-20250514-v1:0",
        tokens_prompt: 300,
        tokens_generated: 50,
        timestamp: "2026-04-01T19:00:00+08:00",
      },
      {
        model: "agent",
        tokens_prompt: -50,
        tokens_generated: 0,
        timestamp: "2026-04-01T11:00:00Z",
      },
      {
        model: "agent",
        tokens_prompt: 200,
        tokens_generated: 100,
        timestamp: null,
      },
    ]);

    const chatDir = join(base, "workspace-hash");
    mkdirSync(chatDir, { recursive: true });
    writeFileSync(
      join(chatDir, "chat-1.chat"),
      JSON.stringify({
        metadata: {
          modelId: "CLAUDE_SONNET_4_20250514_V1_0",
          startTime: t1 - 60_000,
          endTime: t1 + 60_000,
        },
      }),
    );

    const parser = new KiroParser({ basePath: base });
    expect(parser.isInstalled()).toBe(true);
    const inputs = parser.listCacheInputs();
    expect(inputs.sqliteDbs).toEqual([
      join(base, "dev_data", "devdata.sqlite"),
    ]);
    expect(inputs.files).toEqual([join(chatDir, "chat-1.chat")]);

    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.partial).toBeUndefined();

    const sonnet4At10 = result.buckets.find(
      (b) =>
        b.model === "claude-sonnet-4" &&
        b.bucketStart === new Date(t1).toISOString(),
    );
    expect(sonnet4At10).toMatchObject({
      source: "kiro",
      inputTokens: 1000,
      outputTokens: 250,
      totalTokens: 1250,
    });

    const sonnet45At11 = result.buckets.find(
      (b) =>
        b.model === "claude-sonnet-4-5" &&
        b.bucketStart === new Date(t2).toISOString(),
    );
    expect(sonnet45At11).toMatchObject({
      inputTokens: 500,
      outputTokens: 100,
      totalTokens: 600,
    });

    const sonnet4At11 = result.buckets.find(
      (b) =>
        b.model === "claude-sonnet-4" &&
        b.bucketStart === new Date(t2).toISOString(),
    );
    expect(sonnet4At11).toMatchObject({
      inputTokens: 300,
      outputTokens: 50,
      totalTokens: 350,
    });
  });

  it("reads tokens_generated.jsonl using per-row timestamps, guards token counts, and marks corrupt lines partial", async () => {
    const base = makeTempDir();
    const devData = join(base, "dev_data");
    mkdirSync(devData, { recursive: true });
    const jsonlPath = join(devData, "tokens_generated.jsonl");
    const mtimeDate = new Date("2026-04-02T09:00:00.000Z");

    writeFileSync(
      jsonlPath,
      [
        JSON.stringify({
          model: "CLAUDE_SONNET_4_5_V1_0",
          promptTokens: 400,
          generatedTokens: 120,
          timestamp: "2026-04-01T15:00:00Z",
        }),
        JSON.stringify({
          model: "agent",
          promptTokens: 80,
          generatedTokens: 20,
        }),
        JSON.stringify({
          model: "agent",
          promptTokens: -10,
          generatedTokens: true,
          timestamp: "2026-04-01T15:00:00Z",
        }),
        "{corrupt json",
      ].join("\n"),
    );
    utimesSync(jsonlPath, mtimeDate, mtimeDate);

    const parser = new KiroParser({ basePath: base });
    expect(parser.listCacheInputs()).toEqual({
      sqliteDbs: [],
      files: [jsonlPath],
    });

    const result = await parser.parse();
    expect(result.partial).toBe(true);
    expect(result.buckets).toHaveLength(2);

    const explicitRow = result.buckets.find(
      (b) => b.bucketStart === "2026-04-01T15:00:00.000Z",
    );
    expect(explicitRow).toMatchObject({
      model: "claude-sonnet-4-5",
      inputTokens: 400,
      outputTokens: 120,
      totalTokens: 520,
    });

    const fallbackRow = result.buckets.find(
      (b) => b.bucketStart === "2026-04-02T09:00:00.000Z",
    );
    expect(fallbackRow).toMatchObject({
      model: "kiro-agent",
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100,
    });
  });

  it("returns empty result when base path or data files are absent", async () => {
    const missing = new KiroParser({ basePath: join(makeTempDir(), "absent") });
    expect(missing.isInstalled()).toBe(false);
    expect(await missing.parse()).toEqual({ buckets: [], sessions: [] });

    const emptyBase = makeTempDir();
    const emptyParser = new KiroParser({ basePath: emptyBase });
    expect(emptyParser.isInstalled()).toBe(true);
    expect(await emptyParser.parse()).toEqual({ buckets: [], sessions: [] });
  });
});
