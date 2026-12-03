import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  AntigravityParser,
  getAntigravityConversationDirs,
  normalizeAntigravityModel,
} from "./antigravity";
import { getParser } from "./registry";
import {
  decodeProtobuf,
  getProtobufString,
  getProtobufVarint,
  ProtobufDecodeError,
} from "./shared/protobuf";

let sqlite: typeof import("node:sqlite") | undefined;
try {
  sqlite = await import("node:sqlite");
} catch {
  // The integration case is only for runtimes with Node's SQLite module.
}

const temp = useTempDirs("tokenarena-antigravity-");
const at = Date.UTC(2026, 11, 2, 10, 0, 0);

function varint(value: number | bigint): number[] {
  let remaining = BigInt(value);
  const bytes: number[] = [];
  while (remaining >= 0x80n) {
    bytes.push(Number((remaining & 0x7fn) | 0x80n));
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return bytes;
}

function varintField(fieldNumber: number, value: number | bigint): number[] {
  return [...varint((fieldNumber << 3) | 0), ...varint(value)];
}

function bytesField(
  fieldNumber: number,
  value: Uint8Array | number[],
): number[] {
  const bytes = value instanceof Uint8Array ? value : Uint8Array.from(value);
  return [...varint((fieldNumber << 3) | 2), ...varint(bytes.length), ...bytes];
}

function fixed64Field(fieldNumber: number, value: bigint): number[] {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return [...varint((fieldNumber << 3) | 1), ...bytes];
}

function fixed32Field(fieldNumber: number, value: number): number[] {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return [...varint((fieldNumber << 3) | 5), ...bytes];
}

function message(...fields: number[][]): Uint8Array {
  return Uint8Array.from(fields.flat());
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function timestampBytes(millis: number, extraNanos = 0): Uint8Array {
  const seconds = BigInt(Math.floor(millis / 1000));
  const nanos = BigInt(millis % 1000) * 1_000_000n + BigInt(extraNanos);
  return message(varintField(1, seconds), varintField(2, nanos));
}

interface UsageOptions {
  input?: number;
  output?: number;
  cacheWrite?: number;
  cacheRead?: number;
  responseId?: string;
  extra?: number[][];
}

function usageBytes(options: UsageOptions = {}): Uint8Array {
  return message(
    varintField(2, options.input ?? 0),
    varintField(3, options.output ?? 0),
    varintField(4, options.cacheWrite ?? 0),
    varintField(5, options.cacheRead ?? 0),
    ...(options.responseId === undefined
      ? []
      : [bytesField(11, utf8(options.responseId))]),
    ...(options.extra ?? []),
  );
}

interface StepOptions {
  millis?: number;
  usage?: Uint8Array;
  generatorIdx?: number;
  extra?: number[][];
}

function stepMetadata(options: StepOptions = {}): Uint8Array {
  return message(
    bytesField(1, timestampBytes(options.millis ?? at)),
    bytesField(9, options.usage ?? usageBytes()),
    bytesField(20, message(varintField(3, options.generatorIdx ?? 0))),
    ...(options.extra ?? []),
  );
}

function generatorData(
  models: Record<number, string>,
  extra: number[][] = [],
): Uint8Array {
  return message(
    bytesField(
      1,
      message(
        ...Object.entries(models).map(([fieldNumber, model]) =>
          bytesField(Number(fieldNumber), utf8(model)),
        ),
      ),
    ),
    ...extra,
  );
}

function unknownFields(): number[][] {
  return [
    varintField(50, 123),
    fixed64Field(51, 0x0102030405060708n),
    bytesField(52, utf8("unknown")),
    fixed32Field(53, 0x01020304),
  ];
}

type Channel = "antigravity" | "antigravity-insiders";

interface DatabaseFixture {
  generators: Record<string, unknown>[];
  steps: Record<string, unknown>[];
  metadata?: Record<string, unknown>[];
}

function databasePath(homeDir: string, channel: Channel, stem: string): string {
  const directory = join(homeDir, ".gemini", channel, "conversations");
  mkdirSync(directory, { recursive: true });
  return join(directory, `${stem}.db`);
}

function addDatabase(
  homeDir: string,
  channel: Channel,
  stem: string,
  _generators: Record<string, unknown>[],
  _steps: Record<string, unknown>[],
): string {
  const dbPath = databasePath(homeDir, channel, stem);
  writeFileSync(dbPath, "test double");
  return dbPath;
}

function parserFor(homeDir: string, databases: Map<string, DatabaseFixture>) {
  const queryRows = vi.fn(
    async (path: string, query: string): Promise<unknown[]> => {
      const database = databases.get(path);
      if (!database) throw new Error(`unexpected database: ${path}`);
      if (query.includes("FROM gen_metadata")) return database.generators;
      if (query.includes("FROM steps")) return database.steps;
      if (query.includes("FROM trajectory_metadata_blob")) {
        return database.metadata ?? [];
      }
      throw new Error(`unexpected query: ${query}`);
    },
  );
  return {
    parser: new AntigravityParser({
      homeDir,
      queryRows: async <TRow>(path: string, query: string) =>
        (await queryRows(path, query)) as TRow[],
    }),
    queryRows,
  };
}

describe("minimal protobuf decoder", () => {
  it("decodes wire types 0/1/2/5 and consumes unknown fields", () => {
    const fields = decodeProtobuf(
      message(varintField(1, 7), ...unknownFields()),
    );
    expect(fields).toHaveLength(5);
    expect(getProtobufVarint(fields, 1)).toBe(7n);
    expect(fields.find((field) => field.fieldNumber === 51)).toMatchObject({
      wireType: 1,
      value: 0x0102030405060708n,
    });
    expect(fields.find((field) => field.fieldNumber === 53)).toMatchObject({
      wireType: 5,
      value: 0x01020304,
    });
  });

  it("rejects invalid tags, wire types, varints, lengths, and fixed fields", () => {
    const invalid = [
      Uint8Array.of(0x00),
      Uint8Array.of(0x03),
      Uint8Array.of(0x04),
      Uint8Array.of(0x06),
      Uint8Array.of(0x07),
      Uint8Array.of(0x80),
      Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x00),
      Uint8Array.of(0x08, 0x80),
      Uint8Array.of(0x08, 0x80, 0x00),
      Uint8Array.of(0x08, ...Array<number>(10).fill(0xff)),
      Uint8Array.of(0x09, 0x00),
      Uint8Array.of(0x0a, 0x80),
      Uint8Array.of(0x0a, 0x02, 0x00),
      Uint8Array.of(0x0d, 0x00),
    ];
    for (const bytes of invalid) {
      expect(() => decodeProtobuf(bytes)).toThrow(ProtobufDecodeError);
    }
  });

  it("rejects wrong known-field wire types and invalid UTF-8", () => {
    const fields = decodeProtobuf(message(bytesField(1, Uint8Array.of(0xff))));
    expect(() => getProtobufVarint(fields, 1)).toThrow(ProtobufDecodeError);
    expect(() => getProtobufString(fields, 1)).toThrow(ProtobufDecodeError);
  });
});

describe("AntigravityParser", () => {
  it("registers both native conversation directories without a cache list", () => {
    const homeDir = temp();
    expect(getAntigravityConversationDirs(homeDir)).toEqual([
      join(homeDir, ".gemini", "antigravity", "conversations"),
      join(homeDir, ".gemini", "antigravity-insiders", "conversations"),
    ]);
    expect(getAntigravityConversationDirs()).toEqual([
      join(homedir(), ".gemini", "antigravity", "conversations"),
      join(homedir(), ".gemini", "antigravity-insiders", "conversations"),
    ]);
    expect(getParser("antigravity")).toBeInstanceOf(AntigravityParser);
    expect(new AntigravityParser({ homeDir })).not.toHaveProperty(
      "listSourceFiles",
    );
  });

  it("reads usage and model fallbacks while preserving fresh input and full output", async () => {
    const homeDir = temp();
    const generators: Record<string, unknown>[] = [
      {
        idx: 1,
        data: generatorData(
          {
            19: "gemini-3-pro-preview-a",
            21: "ignored-model",
            22: "also-ignored",
          },
          unknownFields(),
        ),
      },
      { idx: 2, data: generatorData({ 19: "", 21: "gemini-3-flash-b" }) },
      { idx: 3, data: generatorData({ 22: "gemini-2.5-pro-c" }) },
      { idx: 4, data: generatorData({ 19: "claude-sonnet-a" }) },
    ];
    const steps: Record<string, unknown>[] = [
      {
        idx: 1,
        metadata: stepMetadata({
          generatorIdx: 1,
          usage: usageBytes({
            input: 100,
            output: 20,
            cacheWrite: 30,
            cacheRead: 40,
            responseId: "r1",
            extra: unknownFields(),
          }),
          extra: unknownFields(),
        }),
      },
      {
        idx: 2,
        metadata: stepMetadata({
          millis: at + 1000,
          generatorIdx: 2,
          usage: usageBytes({ input: 10, output: 5, cacheRead: 2 }),
        }),
      },
      {
        idx: 3,
        metadata: stepMetadata({
          millis: at + 2000,
          generatorIdx: 3,
          usage: usageBytes({ input: 7, output: 3 }),
        }),
      },
      {
        idx: 4,
        metadata: stepMetadata({
          millis: at + 3000,
          generatorIdx: 4,
          usage: usageBytes({ input: 9, output: 4 }),
        }),
      },
    ];
    const dbPath = addDatabase(
      homeDir,
      "antigravity",
      "session-a",
      generators,
      steps,
    );
    const { parser, queryRows } = parserFor(
      homeDir,
      new Map([[dbPath, { generators, steps }]]),
    );

    const result = await parser.parse();
    expect(result.partial).toBeUndefined();
    expect(result.incomplete).toBeUndefined();
    expect(queryRows).toHaveBeenCalledTimes(3);
    expect(queryRows.mock.calls.map(([, query]) => query)).toEqual([
      "SELECT idx, hex(data) AS data FROM gen_metadata ORDER BY idx",
      "SELECT idx, hex(metadata) AS metadata FROM steps ORDER BY idx",
      "SELECT hex(data) AS data FROM trajectory_metadata_blob",
    ]);
    expect(result.buckets).toHaveLength(4);
    expect(
      result.buckets.find((bucket) => bucket.model === "gemini-3-pro-preview"),
    ).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 0,
      cachedTokens: 40,
      cacheCreationTokens: 30,
      totalTokens: 190,
    });
    expect(
      result.buckets.find((bucket) => bucket.model === "gemini-3-flash"),
    ).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 17 });
    expect(
      result.buckets.find((bucket) => bucket.model === "gemini-2.5-pro"),
    ).toMatchObject({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });
    expect(
      result.buckets.find((bucket) => bucket.model === "claude-sonnet-a"),
    ).toMatchObject({ inputTokens: 9, outputTokens: 4, totalTokens: 13 });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      messageCount: 4,
      inputTokens: 126,
      outputTokens: 32,
      cachedTokens: 42,
      cacheCreationTokens: 30,
      totalTokens: 230,
    });
  });

  it("normalizes only Gemini single-letter deployment suffixes", () => {
    expect(normalizeAntigravityModel(" gemini-3-pro-preview-a ")).toBe(
      "gemini-3-pro-preview",
    );
    expect(normalizeAntigravityModel("gemini-2.5-flash-B")).toBe(
      "gemini-2.5-flash",
    );
    expect(normalizeAntigravityModel("gemini-embedding-001")).toBe(
      "gemini-embedding-001",
    );
    expect(normalizeAntigravityModel("gemini-a")).toBe("gemini-a");
    expect(normalizeAntigravityModel("claude-sonnet-a")).toBe(
      "claude-sonnet-a",
    );
  });

  it("keeps the later step per response and distinct steps without responseIds", async () => {
    const homeDir = temp();
    const steps: Record<string, unknown>[] = [
      {
        idx: 3,
        metadata: stepMetadata({
          millis: at + 2000,
          usage: usageBytes({ input: 6, output: 2 }),
        }),
      },
      {
        idx: 1,
        metadata: stepMetadata({
          usage: usageBytes({ input: 10, output: 1, responseId: "shared" }),
        }),
      },
      {
        idx: 4,
        metadata: stepMetadata({
          millis: at + 3000,
          usage: usageBytes({ input: 5, output: 1 }),
        }),
      },
      {
        idx: 2,
        metadata: stepMetadata({
          millis: at + 1000,
          usage: usageBytes({ input: 20, output: 2, responseId: "shared" }),
        }),
      },
    ];
    const dbPath = addDatabase(homeDir, "antigravity", "session-a", [], steps);
    const { parser } = parserFor(
      homeDir,
      new Map([[dbPath, { generators: [], steps }]]),
    );

    const result = await parser.parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 31,
      outputTokens: 5,
      totalTokens: 36,
    });
    expect(result.sessions[0]).toMatchObject({ messageCount: 3 });
  });

  it("deduplicates within each database and keeps Stable/Insiders response namespaces separate", async () => {
    const homeDir = temp();
    const stableGenerators = [
      { idx: 1, data: generatorData({ 19: "gemini-stable-a" }) },
    ];
    const stableSteps = [
      {
        idx: 1,
        metadata: stepMetadata({
          generatorIdx: 1,
          usage: usageBytes({ input: 100, output: 10, responseId: "shared" }),
        }),
      },
    ];
    const insidersGenerators = [
      { idx: 1, data: generatorData({ 19: "gemini-insiders-b" }) },
    ];
    const insidersSteps = [
      {
        idx: 1,
        metadata: stepMetadata({
          generatorIdx: 1,
          usage: usageBytes({ input: 999, output: 99, responseId: "shared" }),
        }),
      },
      {
        idx: 2,
        metadata: stepMetadata({
          millis: at + 1000,
          generatorIdx: 1,
          usage: usageBytes({ input: 7, output: 3 }),
        }),
      },
    ];
    const stablePath = addDatabase(
      homeDir,
      "antigravity",
      "session-a",
      stableGenerators,
      stableSteps,
    );
    const insidersPath = addDatabase(
      homeDir,
      "antigravity-insiders",
      "session-a",
      insidersGenerators,
      insidersSteps,
    );
    writeFileSync(
      join(homeDir, ".gemini", "antigravity", "conversations", "notes.txt"),
      "ignored",
    );
    const { parser, queryRows } = parserFor(
      homeDir,
      new Map<string, DatabaseFixture>([
        [stablePath, { generators: stableGenerators, steps: stableSteps }],
        [
          insidersPath,
          { generators: insidersGenerators, steps: insidersSteps },
        ],
      ]),
    );

    const result = await parser.parse();
    expect(queryRows).toHaveBeenCalledTimes(6);
    expect(result.buckets).toHaveLength(2);
    expect(
      result.buckets.find((bucket) => bucket.model === "gemini-stable"),
    ).toMatchObject({ inputTokens: 100, outputTokens: 10, totalTokens: 110 });
    expect(
      result.buckets.find((bucket) => bucket.model === "gemini-insiders"),
    ).toMatchObject({
      inputTokens: 1006,
      outputTokens: 102,
      totalTokens: 1108,
    });
    expect(result.sessions).toHaveLength(2);
    expect(
      new Set(result.sessions.map((session) => session.sessionHash)).size,
    ).toBe(2);
  });

  it("ignores a later zero snapshot instead of erasing a known response", async () => {
    const homeDir = temp();
    const steps = [
      {
        idx: 1,
        metadata: stepMetadata({
          usage: usageBytes({ input: 10, output: 2, responseId: "shared" }),
        }),
      },
      {
        idx: 2,
        metadata: stepMetadata({
          millis: at + 1000,
          usage: usageBytes({ responseId: "shared" }),
        }),
      },
    ];
    const dbPath = addDatabase(homeDir, "antigravity", "session-a", [], steps);
    const { parser } = parserFor(
      homeDir,
      new Map([[dbPath, { generators: [], steps }]]),
    );

    const result = await parser.parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
    });
  });

  it("keeps Stable and Insiders response ids in separate namespaces", async () => {
    const homeDir = temp();
    const stableSteps = [
      {
        idx: 1,
        metadata: stepMetadata({
          usage: usageBytes({ input: 10, output: 2, responseId: "shared" }),
        }),
      },
    ];
    const insidersSteps = [
      {
        idx: 1,
        metadata: stepMetadata({
          usage: usageBytes({ input: 7, output: 3, responseId: "shared" }),
        }),
      },
    ];
    const stablePath = addDatabase(
      homeDir,
      "antigravity",
      "same-id",
      [],
      stableSteps,
    );
    const insidersPath = addDatabase(
      homeDir,
      "antigravity-insiders",
      "same-id",
      [],
      insidersSteps,
    );
    const { parser } = parserFor(
      homeDir,
      new Map([
        [stablePath, { generators: [], steps: stableSteps }],
        [insidersPath, { generators: [], steps: insidersSteps }],
      ]),
    );

    const result = await parser.parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].totalTokens).toBe(22);
    expect(result.sessions).toHaveLength(2);
  });

  it("returns empty for missing databases and incomplete for unreadable schemas", async () => {
    const missingHome = temp();
    const missingQuery = vi.fn();
    const missingParser = new AntigravityParser({
      homeDir: missingHome,
      queryRows: missingQuery,
    });
    expect(missingParser.isInstalled()).toBe(false);
    expect(await missingParser.parse()).toEqual({ buckets: [], sessions: [] });
    expect(missingQuery).not.toHaveBeenCalled();

    for (const error of [
      new Error("database is locked"),
      new Error("no such table: steps"),
    ]) {
      const homeDir = temp();
      const dbPath = addDatabase(homeDir, "antigravity", "session-a", [], []);
      const stderr = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
      try {
        const result = await new AntigravityParser({
          homeDir,
          queryRows: async () => {
            throw error;
          },
        }).parse();
        expect(result).toEqual({ buckets: [], sessions: [], incomplete: true });
      } finally {
        stderr.mockRestore();
      }
      expect(dbPath).toContain("session-a.db");
    }
  });

  it("keeps valid rows but marks malformed protobuf partial", async () => {
    const homeDir = temp();
    const generators = [
      { idx: 1, data: generatorData({ 19: "gemini-valid-a" }) },
      { idx: 2, data: Uint8Array.of(0xff) },
    ];
    const steps = [
      {
        idx: 1,
        metadata: stepMetadata({
          generatorIdx: 1,
          usage: usageBytes({ input: 10, output: 2, responseId: "good" }),
        }),
      },
      { idx: 2, metadata: Uint8Array.of(0xff) },
      {
        idx: 3,
        metadata: stepMetadata({
          millis: at + 2000,
          generatorIdx: 2,
          usage: usageBytes({ input: 5, output: 1 }),
        }),
      },
      {
        idx: 4,
        metadata: message(
          bytesField(
            1,
            message(varintField(1, 0), varintField(2, 1_000_000_000)),
          ),
          bytesField(9, usageBytes({ input: 999 })),
        ),
      },
    ];
    const dbPath = addDatabase(
      homeDir,
      "antigravity",
      "session-a",
      generators,
      steps,
    );
    const { parser } = parserFor(
      homeDir,
      new Map([[dbPath, { generators, steps }]]),
    );

    const result = await parser.parse();
    expect(result.partial).toBe(true);
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets).toHaveLength(2);
    expect(
      result.buckets.find((bucket) => bucket.model === "gemini-valid"),
    ).toMatchObject({ inputTokens: 10, outputTokens: 2, totalTokens: 12 });
    expect(
      result.buckets.find((bucket) => bucket.model === "unknown"),
    ).toMatchObject({ inputTokens: 5, outputTokens: 1, totalTokens: 6 });
  });

  it("decodes hex-encoded BLOBs returned by the sqlite3 CLI fallback and marks empty timestamps on billed steps partial", async () => {
    const homeDir = temp();
    const generators = [
      {
        idx: 1,
        data: Buffer.from(generatorData({ 19: "gemini-3.8-flash-a" }))
          .toString("hex")
          .toUpperCase(),
      },
    ];
    const steps = [
      {
        idx: 1,
        metadata: Buffer.from(
          stepMetadata({
            generatorIdx: 1,
            usage: usageBytes({
              input: 40,
              output: 10,
              cacheRead: 5,
              responseId: "hex-resp",
            }),
          }),
        )
          .toString("hex")
          .toUpperCase(),
      },
      {
        idx: 2,
        metadata: Buffer.from(
          message(
            bytesField(1, []),
            bytesField(9, usageBytes({ input: 20, output: 5 })),
          ),
        ).toString("hex"),
      },
    ];
    const dbPath = addDatabase(
      homeDir,
      "antigravity",
      "insiders-looking-stable-name",
      generators,
      steps,
    );
    const { parser } = parserFor(
      homeDir,
      new Map([[dbPath, { generators, steps }]]),
    );

    const result = await parser.parse();
    expect(result.partial).toBe(true);
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      model: "gemini-3.8-flash",
      inputTokens: 40,
      outputTokens: 10,
      cachedTokens: 5,
      totalTokens: 55,
    });
  });

  it("treats omitted field 20.3 as proto3 default 0 while falling back to unknown when field 20 or idx 0 is absent", async () => {
    const homeDir = temp();
    const generators = [
      { idx: 0, data: generatorData({ 19: "gemini-4-neon-a" }) },
    ];
    const stepsWithGenZero = [
      {
        idx: 1,
        metadata: message(
          bytesField(1, timestampBytes(at)),
          bytesField(
            9,
            usageBytes({
              input: 100,
              output: 20,
              responseId: "r-default-zero",
            }),
          ),
          bytesField(
            20,
            message(
              bytesField(1, utf8("traj-1")),
              varintField(2, 1),
              bytesField(4, utf8("exec-1")),
            ),
          ),
        ),
      },
      {
        idx: 2,
        metadata: message(
          bytesField(1, timestampBytes(at + 1000)),
          bytesField(
            9,
            usageBytes({ input: 15, output: 5, responseId: "r-no-f20" }),
          ),
        ),
      },
    ];
    const stepsWithoutGenZero = [
      {
        idx: 1,
        metadata: message(
          bytesField(1, timestampBytes(at + 2000)),
          bytesField(
            9,
            usageBytes({ input: 30, output: 10, responseId: "r-missing-gen0" }),
          ),
          bytesField(
            20,
            message(
              bytesField(1, utf8("traj-2")),
              varintField(2, 1),
              bytesField(4, utf8("exec-2")),
            ),
          ),
        ),
      },
    ];

    const withGenZeroPath = addDatabase(
      homeDir,
      "antigravity",
      "session-gen0",
      generators,
      stepsWithGenZero,
    );
    const withoutGenZeroPath = addDatabase(
      homeDir,
      "antigravity",
      "session-no-gen0",
      [],
      stepsWithoutGenZero,
    );
    const { parser } = parserFor(
      homeDir,
      new Map<string, DatabaseFixture>([
        [withGenZeroPath, { generators, steps: stepsWithGenZero }],
        [withoutGenZeroPath, { generators: [], steps: stepsWithoutGenZero }],
      ]),
    );

    const result = await parser.parse();
    expect(result.partial).toBeUndefined();
    expect(result.incomplete).toBeUndefined();
    expect(
      result.buckets.find((bucket) => bucket.model === "gemini-4-neon"),
    ).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
    });
    expect(
      result.buckets.find((bucket) => bucket.model === "unknown"),
    ).toMatchObject({
      inputTokens: 45,
      outputTokens: 15,
      totalTokens: 60,
    });
  });

  it("folds subagent conversations into the root conversation while keeping per-step dedupe and channel isolation", async () => {
    const homeDir = temp();
    const rootId = "11111111-1111-4111-8111-111111111111";
    const childId = "22222222-2222-4222-8222-222222222222";
    const grandchildId = "33333333-3333-4333-8333-333333333333";

    const rootPath = databasePath(homeDir, "antigravity", rootId);
    const childPath = databasePath(homeDir, "antigravity", childId);
    const grandchildPath = databasePath(homeDir, "antigravity", grandchildId);
    const insidersChildPath = databasePath(
      homeDir,
      "antigravity-insiders",
      childId,
    );
    for (const p of [rootPath, childPath, grandchildPath, insidersChildPath]) {
      writeFileSync(p, "test double");
    }

    const { parser } = parserFor(
      homeDir,
      new Map<string, DatabaseFixture>([
        [
          rootPath,
          {
            generators: [
              { idx: 0, data: generatorData({ 19: "gemini-4-hydrogen" }) },
            ],
            steps: [
              {
                // Intentionally share idx=0 without responseId with child to ensure no key collision.
                idx: 0,
                metadata: stepMetadata({
                  millis: at,
                  generatorIdx: 0,
                  usage: usageBytes({ input: 1000, output: 200 }),
                }),
              },
            ],
            metadata: [{ data: message(bytesField(6, utf8(rootId))) }],
          },
        ],
        [
          childPath,
          {
            generators: [
              { idx: 0, data: generatorData({ 19: "gemini-4-neon" }) },
            ],
            steps: [
              {
                idx: 0,
                metadata: stepMetadata({
                  millis: at + 60_000,
                  generatorIdx: 0,
                  usage: usageBytes({ input: 300, output: 100 }),
                }),
              },
            ],
            metadata: [
              {
                data: message(
                  bytesField(5, utf8(rootId)),
                  bytesField(6, utf8(rootId)),
                ),
              },
            ],
          },
        ],
        [
          grandchildPath,
          {
            generators: [
              { idx: 0, data: generatorData({ 19: "gemini-4-neon" }) },
            ],
            steps: [
              {
                idx: 0,
                metadata: stepMetadata({
                  millis: at + 120_000,
                  generatorIdx: 0,
                  usage: usageBytes({ input: 50, output: 25 }),
                }),
              },
            ],
            metadata: [
              {
                data: message(
                  bytesField(5, utf8(childId)),
                  bytesField(6, utf8(rootId)),
                ),
              },
            ],
          },
        ],
        [
          insidersChildPath,
          {
            generators: [
              { idx: 0, data: generatorData({ 19: "gemini-4-neon" }) },
            ],
            steps: [
              {
                idx: 0,
                metadata: stepMetadata({
                  millis: at + 30_000,
                  generatorIdx: 0,
                  usage: usageBytes({ input: 10, output: 5 }),
                }),
              },
            ],
            // Points to a root ID that only exists in stable channel; must stay separate.
            metadata: [
              {
                data: message(
                  bytesField(5, utf8(rootId)),
                  bytesField(6, utf8(rootId)),
                ),
              },
            ],
          },
        ],
      ]),
    );

    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.partial).toBeUndefined();
    expect(result.sessions).toHaveLength(2);

    const foldedRoot = result.sessions.find((s) => s.totalTokens === 1675);
    expect(foldedRoot).toMatchObject({
      primaryModel: "gemini-4-hydrogen",
      inputTokens: 1350,
      outputTokens: 325,
      totalTokens: 1675,
      durationSeconds: 120,
    });
    expect(foldedRoot?.modelUsages).toHaveLength(2);
    expect(result.sessions.find((s) => s.totalTokens === 15)).toBeDefined();
  });

  it("tolerates missing trajectory_metadata_blob table in legacy databases", async () => {
    const homeDir = temp();
    const dbPath = databasePath(homeDir, "antigravity", "legacy-session");
    writeFileSync(dbPath, "test double");

    const parser = new AntigravityParser({
      homeDir,
      queryRows: async <TRow>(_path: string, query: string) => {
        if (query.includes("FROM gen_metadata")) {
          return [
            { idx: 0, data: generatorData({ 19: "gemini-4-hydrogen" }) },
          ] as TRow[];
        }
        if (query.includes("FROM steps")) {
          return [
            {
              idx: 0,
              metadata: stepMetadata({
                millis: at,
                generatorIdx: 0,
                usage: usageBytes({ input: 100, output: 50 }),
              }),
            },
          ] as TRow[];
        }
        throw new Error("no such table: trajectory_metadata_blob");
      },
    });

    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.partial).toBeUndefined();
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.totalTokens).toBe(150);
  });
});

describe.skipIf(!sqlite)("Antigravity SQLite integration", () => {
  it("reads real BLOBs read-only and keeps Stable/Insiders response namespaces separate", async () => {
    if (!sqlite) return;
    const database = sqlite;
    const homeDir = temp();
    const stablePath = databasePath(homeDir, "antigravity", "session-a");
    const insidersPath = databasePath(
      homeDir,
      "antigravity-insiders",
      "session-a",
    );

    const createDatabase = (
      path: string,
      model: string,
      steps: { idx: number; metadata: Uint8Array }[],
    ) => {
      const writer = new database.DatabaseSync(path);
      try {
        writer.exec(
          "CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB NOT NULL); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB NOT NULL);",
        );
        writer
          .prepare("INSERT INTO gen_metadata(idx, data) VALUES (?, ?)")
          .run(1, generatorData({ 19: model }));
        const insert = writer.prepare(
          "INSERT INTO steps(idx, metadata) VALUES (?, ?)",
        );
        for (const step of steps) insert.run(step.idx, step.metadata);
      } finally {
        writer.close();
      }
    };

    createDatabase(stablePath, "gemini-stable-a", [
      {
        idx: 1,
        metadata: stepMetadata({
          generatorIdx: 1,
          usage: usageBytes({ input: 100, output: 10, responseId: "shared" }),
        }),
      },
    ]);
    createDatabase(insidersPath, "gemini-insiders-b", [
      {
        idx: 1,
        metadata: stepMetadata({
          generatorIdx: 1,
          usage: usageBytes({ input: 999, output: 99, responseId: "shared" }),
        }),
      },
      {
        idx: 2,
        metadata: stepMetadata({
          millis: at + 1000,
          generatorIdx: 1,
          usage: usageBytes({ input: 7, output: 3 }),
        }),
      },
    ]);
    const stableBefore = readFileSync(stablePath);
    const insidersBefore = readFileSync(insidersPath);

    const result = await new AntigravityParser({ homeDir }).parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.partial).toBeUndefined();
    expect(result.buckets).toHaveLength(2);
    expect(
      result.buckets.find((bucket) => bucket.model === "gemini-stable"),
    ).toMatchObject({ inputTokens: 100, outputTokens: 10, totalTokens: 110 });
    expect(
      result.buckets.find((bucket) => bucket.model === "gemini-insiders"),
    ).toMatchObject({
      inputTokens: 1006,
      outputTokens: 102,
      totalTokens: 1108,
    });
    expect(result.sessions).toHaveLength(2);
    expect(readFileSync(stablePath)).toEqual(stableBefore);
    expect(readFileSync(insidersPath)).toEqual(insidersBefore);
  });
});
