import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { CursorParser, resolveCursorWebBaseUrl } from "./cursor";

const makeTempDir = useTempDirs();

const SAMPLE_CSV = `Date,Model,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens
2025-04-10,claude-sonnet-4.5,1000,500,200,800
2025-04-10,gpt-4o,3000,0,100,400
2025-04-11,claude-sonnet-4.5,0,0,0,0`;

const CSV_WITH_COMMAS = `Date,Model,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens
2025-04-10,claude-sonnet-4.5,"1,000","2,500","3,200","4,800"`;

const CSV_QUOTED_MODEL = `Date,Model,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens
2025-04-10,"claude-opus-4.0",100,200,50,300`;

const MOCK_TOKEN = "test-access-token";

function makeParser(csv: string, token: string | null = MOCK_TOKEN) {
  const dataDir = makeTempDir("tokenarena-cursor-");
  const dbPath = join(dataDir, "state.vscdb");
  writeFileSync(dbPath, "", "utf-8");

  return new CursorParser({
    dbPath,
    readToken: () => token,
    fetchCsv: async (t) => {
      expect(t).toBe(MOCK_TOKEN);
      return csv;
    },
  });
}

describe("CursorParser", () => {
  it("parses CSV with multiple models and skips zero-token rows", async () => {
    const parser = makeParser(SAMPLE_CSV);

    const result = await parser.parse();

    expect(result.buckets).toHaveLength(2);

    const sonnetBucket = result.buckets.find(
      (b) => b.model === "claude-sonnet-4.5",
    );
    expect(sonnetBucket).toMatchObject({
      source: "cursor",
      model: "claude-sonnet-4.5",
      project: "unknown",
      inputTokens: 500,
      cacheCreationTokens: 1000,
      outputTokens: 800,
      cachedTokens: 200,
      reasoningTokens: 0,
      totalTokens: 2500,
    });

    const gptBucket = result.buckets.find((b) => b.model === "gpt-4o");
    expect(gptBucket).toMatchObject({
      source: "cursor",
      model: "gpt-4o",
      inputTokens: 0,
      cacheCreationTokens: 3000,
      outputTokens: 400,
      cachedTokens: 100,
      totalTokens: 3500,
    });
  });

  it("parses CSV with comma-formatted numbers", async () => {
    const parser = makeParser(CSV_WITH_COMMAS);

    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "cursor",
      inputTokens: 2500,
      cacheCreationTokens: 1000,
      outputTokens: 4800,
      cachedTokens: 3200,
      totalTokens: 11500,
    });
  });

  it("parses CSV with quoted model names", async () => {
    const parser = makeParser(CSV_QUOTED_MODEL);

    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].model).toBe("claude-opus-4.0");
  });

  it("returns empty result when db does not exist", async () => {
    const parser = new CursorParser({
      dbPath: "/nonexistent/state.vscdb",
    });

    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
  });

  it("returns empty result when token is null", async () => {
    const parser = makeParser(SAMPLE_CSV, null);

    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
  });

  it("reports an incomplete scan when the export cannot be fetched", async () => {
    const dataDir = makeTempDir("tokenarena-cursor-");
    const dbPath = join(dataDir, "state.vscdb");
    writeFileSync(dbPath, "", "utf-8");

    const parser = new CursorParser({
      dbPath,
      readToken: () => MOCK_TOKEN,
      fetchCsv: async () => {
        const err = new Error("Cursor usage export skipped (timeout)");
        (err as { skip?: boolean }).skip = true;
        throw err;
      },
    });

    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
    // Not an empty success: that let a rebuild drop Cursor history remotely.
    expect(result.incomplete).toBe(true);
  });

  it("reports an incomplete scan for a response that is not the export", async () => {
    const result = await makeParser(
      "<!doctype html><html><body>Sign in</body></html>",
    ).parse();

    expect(result.buckets).toEqual([]);
    expect(result.incomplete).toBe(true);
  });

  it("bubbles up auth failure errors", async () => {
    const dataDir = makeTempDir("tokenarena-cursor-");
    const dbPath = join(dataDir, "state.vscdb");
    writeFileSync(dbPath, "", "utf-8");

    const parser = new CursorParser({
      dbPath,
      readToken: () => MOCK_TOKEN,
      fetchCsv: async () => {
        throw new Error("Cursor usage export auth failed (401 Unauthorized)");
      },
    });

    await expect(parser.parse()).rejects.toThrow(
      "Cursor usage export auth failed",
    );
  });

  it("skips network requests and returns incomplete with reason when the JWT is already expired", async () => {
    const dataDir = makeTempDir("tokenarena-cursor-expired-");
    const dbPath = join(dataDir, "state.vscdb");
    writeFileSync(dbPath, "", "utf-8");

    const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString(
      "base64url",
    );
    const expiredPayload = Buffer.from(
      JSON.stringify({ sub: "user_1", exp: 1_700_000_000 }),
    ).toString("base64url");
    const expiredToken = `${header}.${expiredPayload}.sig`;

    let fetched = false;
    const parser = new CursorParser({
      dbPath,
      readToken: () => expiredToken,
      fetchCsv: async () => {
        fetched = true;
        return SAMPLE_CSV;
      },
    });

    const result = await parser.parse();
    expect(fetched).toBe(false);
    expect(result).toMatchObject({
      buckets: [],
      sessions: [],
      incomplete: true,
    });
    expect(result.failureReason).toMatch(/login expired/i);
  });

  it("returns empty for CSV with only headers", async () => {
    const parser = makeParser(
      "Date,Model,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens",
    );

    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
    expect(result.incomplete).not.toBe(true);
  });

  it("isInstalled returns true when db exists", () => {
    const dataDir = makeTempDir("tokenarena-cursor-");
    const dbPath = join(dataDir, "state.vscdb");
    writeFileSync(dbPath, "", "utf-8");
    const parser = new CursorParser({ dbPath });

    expect(parser.isInstalled()).toBe(true);
  });

  it("isInstalled returns false when db does not exist", () => {
    const parser = new CursorParser({ dbPath: "/nonexistent/state.vscdb" });
    expect(parser.isInstalled()).toBe(false);
  });

  it("returns incomplete when reading the token DB fails or driver is missing", async () => {
    const dataDir = makeTempDir("tokenarena-cursor-");
    const dbPath = join(dataDir, "state.vscdb");
    writeFileSync(dbPath, "not a sqlite database", "utf-8");

    const fromCorruptDb = await new CursorParser({
      dbPath,
      fetchCsv: async () => SAMPLE_CSV,
    }).parse();
    expect(fromCorruptDb).toMatchObject({
      buckets: [],
      sessions: [],
      incomplete: true,
    });

    const fromMissingDriver = await new CursorParser({
      dbPath,
      readToken: async () => {
        throw new Error("sqlite3 CLI not found");
      },
      fetchCsv: async () => SAMPLE_CSV,
    }).parse();
    expect(fromMissingDriver).toMatchObject({
      buckets: [],
      sessions: [],
      incomplete: true,
    });
  });

  it("reads the access token readonly via node:sqlite from a real state.vscdb", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dataDir = makeTempDir("tokenarena-cursor-");
    const dbPath = join(dataDir, "state.vscdb");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
      db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run(
        "cursorAuth/accessToken",
        "real-db-token",
      );
    } finally {
      db.close();
    }

    let seenToken = "";
    const parser = new CursorParser({
      dbPath,
      fetchCsv: async (t) => {
        seenToken = t;
        return SAMPLE_CSV;
      },
    });

    const result = await parser.parse();
    expect(seenToken).toBe("real-db-token");
    expect(result.buckets).toHaveLength(2);
    expect(result.incomplete).toBeUndefined();
  });

  it("validates CURSOR_WEB_BASE_URL against the URL security policy", () => {
    expect(resolveCursorWebBaseUrl({})).toBe("https://cursor.com");
    expect(
      resolveCursorWebBaseUrl({
        CURSOR_WEB_BASE_URL: "https://proxy.example.com/",
      }),
    ).toBe("https://proxy.example.com");
    expect(
      resolveCursorWebBaseUrl({
        CURSOR_WEB_BASE_URL: "http://127.0.0.1:8787/",
      }),
    ).toBe("http://127.0.0.1:8787");
    expect(() =>
      resolveCursorWebBaseUrl({ CURSOR_WEB_BASE_URL: "http://cursor.com" }),
    ).toThrow(/Invalid CURSOR_WEB_BASE_URL/);
    expect(() =>
      resolveCursorWebBaseUrl({ CURSOR_WEB_BASE_URL: "ftp://cursor.com" }),
    ).toThrow(/Invalid CURSOR_WEB_BASE_URL/);
    expect(() =>
      resolveCursorWebBaseUrl({ CURSOR_WEB_BASE_URL: "not-a-url" }),
    ).toThrow(/Invalid CURSOR_WEB_BASE_URL/);
  });
});
