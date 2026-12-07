import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { CrushParser, getCrushDbPaths, resolveCrushProjectName } from "./crush";

const makeTempDir = useTempDirs("tokenarena-crush-");

interface TestRow {
  [column: string]: unknown;
}

function writeProjectsFile(home: string, projects: unknown[]) {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "projects.json"),
    JSON.stringify({ projects }),
    "utf-8",
  );
}

function writeCrushDb(dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "crush.db"), "");
}

describe("getCrushDbPaths", () => {
  it("resolves data dirs from the global projects.json index", () => {
    const home = makeTempDir();
    const dataDir = join(home, "project-one", ".crush");
    writeProjectsFile(home, [
      { path: join(home, "project-one"), data_dir: dataDir },
      { path: "/somewhere/else", data_dir: "D:\\work\\two\\.crush" },
      { path: "/no-data-dir" },
      { path: "/blank-data-dir", data_dir: "   " },
    ]);

    expect(getCrushDbPaths(() => [home])).toEqual([
      join(dataDir, "crush.db"),
      join("D:\\work\\two\\.crush", "crush.db"),
    ]);
  });

  it("merges projects.json across roots without duplicates", () => {
    const xdg = makeTempDir();
    const fallback = makeTempDir();
    const dataDir = join(xdg, "shared", ".crush");
    writeProjectsFile(xdg, [{ data_dir: dataDir }]);
    writeProjectsFile(fallback, [{ data_dir: dataDir }]);

    expect(getCrushDbPaths(() => [xdg, fallback])).toEqual([
      join(dataDir, "crush.db"),
    ]);
  });

  it("keeps scanning when projects.json is corrupt", () => {
    const broken = makeTempDir();
    writeFileSync(join(broken, "projects.json"), "{not json", "utf-8");
    const healthy = makeTempDir();
    const dataDir = join(healthy, "project", ".crush");
    writeProjectsFile(healthy, [{ data_dir: dataDir }]);

    expect(getCrushDbPaths(() => [broken, healthy])).toEqual([
      join(dataDir, "crush.db"),
    ]);
  });

  it("returns nothing when no index exists", () => {
    expect(getCrushDbPaths(() => [makeTempDir()])).toEqual([]);
  });
});

describe("CrushParser", () => {
  it("turns session snapshot counters into one entry per session", async () => {
    const dbPath = join(makeTempDir(), "crush.db");
    writeFileSync(dbPath, "");

    const parser = new CrushParser(
      () => [dbPath],
      async (_db, query) => {
        if (query.includes("FROM sessions")) {
          return [
            {
              id: "ses-1",
              parentSessionId: null,
              promptTokens: 1000,
              completionTokens: 300,
              updatedAt: 1768471300,
            },
            {
              id: "ses-empty",
              parentSessionId: null,
              promptTokens: 0,
              completionTokens: 0,
              updatedAt: 1768471300,
            },
          ] as TestRow[];
        }
        return [
          {
            sessionId: "ses-1",
            role: "user",
            model: null,
            createdAt: 1768471200,
          },
          {
            sessionId: "ses-1",
            role: "assistant",
            model: "claude-sonnet-4-5",
            createdAt: 1768471250,
          },
        ] as TestRow[];
      },
    );

    const result = await parser.parse();

    expect(result.incomplete).toBeUndefined();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "crush",
      model: "claude-sonnet-4-5",
      inputTokens: 1000,
      outputTokens: 300,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 1300,
    });
    // The entry is timestamped at the session's last assistant message, so
    // the 30-minute bucket contains that instant.
    const bucketStartMs = Date.parse(result.buckets[0].bucketStart);
    expect(Number.isNaN(bucketStartMs)).toBe(false);
    expect(bucketStartMs).toBeLessThanOrEqual(1768471250 * 1000);
    expect(bucketStartMs).toBeGreaterThan(1768471250 * 1000 - 30 * 60 * 1000);
    // ses-1 emits real user + assistant sessionEvents from messages; ses-empty
    // falls back to its updated_at timestamp.
    expect(result.sessions).toHaveLength(2);
    const activeSession = result.sessions.find((s) => s.totalTokens === 1300);
    expect(activeSession).toMatchObject({
      source: "crush",
      messageCount: 2,
      userMessageCount: 1,
      durationSeconds: 50,
    });
    const emptySession = result.sessions.find((s) => s.totalTokens === 0);
    expect(emptySession).toMatchObject({
      source: "crush",
      messageCount: 1,
      userMessageCount: 0,
    });
  });

  it("falls back to the session's updated_at without a message timeline", async () => {
    const dbPath = join(makeTempDir(), "crush.db");
    writeFileSync(dbPath, "");
    const parser = new CrushParser(
      () => [dbPath],
      async (_db, query) => {
        if (query.includes("FROM sessions")) {
          return [
            {
              id: "ses-1",
              parentSessionId: null,
              promptTokens: 500,
              completionTokens: 200,
              updatedAt: 1768471300,
            },
          ] as TestRow[];
        }
        return [] as TestRow[];
      },
    );

    const result = await parser.parse();
    expect(result.buckets).toHaveLength(1);
    const bucketStartMs = Date.parse(result.buckets[0].bucketStart);
    expect(bucketStartMs).toBeLessThanOrEqual(1768471300 * 1000);
    expect(bucketStartMs).toBeGreaterThan(1768471300 * 1000 - 30 * 60 * 1000);
  });

  it("reports zero entries when the database has no usage", async () => {
    const dbPath = join(makeTempDir(), "crush.db");
    const parser = new CrushParser(
      () => [dbPath],
      async () => [] as TestRow[],
    );
    const result = await parser.parse();

    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
  });

  it("marks the scan incomplete when a database fails to parse", async () => {
    const dbPath = join(makeTempDir(), "crush.db");
    writeFileSync(dbPath, "");
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const parser = new CrushParser(
        () => [dbPath],
        async () => {
          throw new Error("database disk image is malformed");
        },
      );
      const result = await parser.parse();

      expect(result.incomplete).toBe(true);
      expect(result.buckets).toEqual([]);
      expect(
        stderr.mock.calls.some(([line]) => String(line).includes("crush")),
      ).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  });

  it("skips databases that do not exist", async () => {
    const parser = new CrushParser(
      () => [join(makeTempDir(), "missing", "crush.db")],
      async () => {
        throw new Error("must not be queried");
      },
    );

    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.incomplete).toBeUndefined();
  });

  it("is installed when a listed database exists", () => {
    const dataDir = makeTempDir();
    const resolve = () => [join(dataDir, "crush.db")];

    const parser = new CrushParser(resolve);
    expect(parser.isInstalled()).toBe(false);

    writeCrushDb(dataDir);
    expect(parser.isInstalled()).toBe(true);
  });

  it("resolves project names from projects.json path or parent of .crush directory", () => {
    expect(resolveCrushProjectName("/work/my-app/.crush/crush.db")).toBe(
      "my-app",
    );
    expect(
      resolveCrushProjectName(
        "/tmp/custom-data/crush.db",
        "/work/awesome-repo/",
      ),
    ).toBe("awesome-repo");
    expect(resolveCrushProjectName("/tmp/standalone/crush.db")).toBe(
      "standalone",
    );
  });

  it("lists existing databases and projects.json files as cache inputs", () => {
    const present = join(makeTempDir(), "crush.db");
    writeCrushDb(present);
    const absent = join(makeTempDir(), "crush.db");
    const home = makeTempDir();
    writeProjectsFile(home, [{ data_dir: present }]);

    const parser = new CrushParser(
      () => [present, absent],
      undefined,
      undefined,
      () => [home],
    );
    expect(parser.listCacheInputs()).toEqual({
      files: [join(home, "projects.json")],
      sqliteDbs: [present],
    });
  });

  it("drops rows with invalid timestamps or non-integer/boolean/negative token counters", async () => {
    const dbPath = join(makeTempDir(), "crush.db");
    writeFileSync(dbPath, "");

    const parser = new CrushParser(
      () => [dbPath],
      async (_db, query) => {
        if (query.includes("FROM sessions")) {
          return [
            // Invalid timestamps (0, null) must be dropped instead of becoming 1970-01-01
            {
              id: "ses-zero-ts",
              parentSessionId: null,
              promptTokens: 500,
              completionTokens: 100,
              updatedAt: 0,
            },
            {
              id: "ses-null-ts",
              parentSessionId: null,
              promptTokens: 500,
              completionTokens: 100,
              updatedAt: null,
            },
            // Invalid token counts (boolean, blank string, negative, float) must coerce to 0
            {
              id: "ses-bad-tokens",
              parentSessionId: null,
              promptTokens: true,
              completionTokens: -10,
              updatedAt: 1768471300,
            },
            {
              id: "ses-float-tokens",
              parentSessionId: null,
              promptTokens: 12.5,
              completionTokens: "",
              updatedAt: 1768471300,
            },
            // Valid millisecond timestamp should be detected cleanly
            {
              id: "ses-ms-ts",
              parentSessionId: null,
              promptTokens: 400,
              completionTokens: 50,
              updatedAt: 1768471300000,
            },
          ] as TestRow[];
        }
        return [
          {
            sessionId: "ses-zero-ts",
            role: "assistant",
            model: "claude-sonnet-4-5",
            createdAt: null,
          },
        ] as TestRow[];
      },
    );

    const result = await parser.parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 400,
      outputTokens: 50,
      totalTokens: 450,
    });
    expect(result.buckets[0].bucketStart).toMatch(/^2026-/);
  });
});
