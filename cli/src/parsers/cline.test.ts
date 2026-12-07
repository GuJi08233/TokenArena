import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Mock `node:fs` so we can control statSync / readFileSync without touching
// the real filesystem. The parser uses these for platform-specific discovery.
// ---------------------------------------------------------------------------

const EXTENSION_ID = "saoudrizwan.claude-dev";
const darwinRoot = join(homedir(), "Library", "Application Support", "Code");
const extDir = join(darwinRoot, "User", "globalStorage", EXTENSION_ID);

// A map from absolute path -> file content the mocked readFileSync returns.
const fileContents = new Map<string, string>();
// A set of paths that statSync reports as existing directories.
const directoryPaths = new Set<string>();

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    statSync(path: string) {
      if (directoryPaths.has(path)) {
        return {
          isDirectory: () => true,
        } as ReturnType<typeof actual.statSync>;
      }
      throw new Error(`ENOENT: no such file or directory, statSync '${path}'`);
    },
    readFileSync(path: string, _encoding: string) {
      if (fileContents.has(path)) return fileContents.get(path);
      throw new Error(
        `ENOENT: no such file or directory, readFileSync '${path}'`,
      );
    },
  };
});

// Force darwin platform for every test.
vi.stubGlobal("process", { ...process, platform: "darwin" });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setupExtDir() {
  directoryPaths.add(extDir);
}

function addFile(path: string, content: string) {
  fileContents.set(path, content);
}

async function getParser() {
  await import("./cline");
  const { getParser: lookup } = await import("./registry");
  const parser = lookup("cline");
  if (!parser) throw new Error("cline parser not found");
  return parser;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ClineParser", () => {
  beforeEach(() => {
    fileContents.clear();
    directoryPaths.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 1. Returns empty when no extension dirs found
  it("returns empty when no extension dirs exist", async () => {
    // Don't set up extDir, so findClineExtensionDirs() returns []
    const parser = await getParser();
    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
  });

  // 2. Parses task history with token usage
  it("parses task history with token usage", async () => {
    setupExtDir();

    const taskId = "abc-123";
    const ts = new Date("2025-05-10T12:00:00.000Z").getTime();

    addFile(
      join(extDir, "state", "taskHistory.json"),
      JSON.stringify([
        {
          id: taskId,
          cwdOnTaskInitialization: "/home/user/my-project",
          modelId: "claude-sonnet-4-20250514",
        },
      ]),
    );

    addFile(
      join(extDir, "tasks", taskId, "ui_messages.json"),
      JSON.stringify([
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: JSON.stringify({
            tokensIn: 100,
            tokensOut: 50,
            cacheWrites: 10,
            cacheReads: 5,
            model: "claude-3",
          }),
        },
      ]),
    );

    const parser = await getParser();
    const result = await parser.parse();

    // Expect at least one bucket with the aggregated token data
    expect(result.buckets.length).toBeGreaterThanOrEqual(1);

    const bucket = result.buckets[0];
    expect(bucket.source).toBe("cline");
    expect(bucket.model).toBe("claude-3");
    expect(bucket.inputTokens).toBe(100);
    expect(bucket.cacheCreationTokens).toBe(10);
    expect(bucket.outputTokens).toBe(50);
    expect(bucket.cachedTokens).toBe(5);
    expect(bucket.totalTokens).toBe(100 + 50 + 10 + 5);

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "cline",
      project: "my-project",
      primaryModel: "claude-3",
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 5,
      cacheCreationTokens: 10,
      totalTokens: 165,
    });
  });

  // 3. Handles malformed message text
  it("handles malformed message text gracefully", async () => {
    setupExtDir();

    const taskId = "bad-text-task";
    const ts = new Date("2025-05-10T12:00:00.000Z").getTime();

    addFile(
      join(extDir, "state", "taskHistory.json"),
      JSON.stringify([
        {
          id: taskId,
          cwdOnTaskInitialization: "/home/user/broken",
          modelId: "model-x",
        },
      ]),
    );

    addFile(
      join(extDir, "tasks", taskId, "ui_messages.json"),
      JSON.stringify([
        // Malformed JSON in text — should be skipped
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: "this is not valid JSON{{{",
        },
        // Valid entry should still be parsed after the malformed one
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: JSON.stringify({
            tokensIn: 200,
            tokensOut: 80,
            cacheWrites: 0,
            cacheReads: 0,
            model: "good-model",
          }),
        },
      ]),
    );

    const parser = await getParser();
    const result = await parser.parse();

    // Only the valid message should produce a bucket
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].model).toBe("good-model");
    expect(result.buckets[0].inputTokens).toBe(200);
    expect(result.buckets[0].outputTokens).toBe(80);
  });

  // 4. Extracts project from cwdOnTaskInitialization
  it("extracts project name from cwdOnTaskInitialization", async () => {
    setupExtDir();

    const taskId = "proj-task";
    const ts = new Date("2025-05-10T14:00:00.000Z").getTime();

    addFile(
      join(extDir, "state", "taskHistory.json"),
      JSON.stringify([
        {
          id: taskId,
          cwdOnTaskInitialization: "/Users/dev/some/deep/path/tokens-burned",
          modelId: "test-model",
        },
      ]),
    );

    addFile(
      join(extDir, "tasks", taskId, "ui_messages.json"),
      JSON.stringify([
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: JSON.stringify({
            tokensIn: 500,
            tokensOut: 250,
            cacheWrites: 20,
            cacheReads: 10,
          }),
        },
      ]),
    );

    const parser = await getParser();
    const result = await parser.parse();

    expect(result.buckets.length).toBeGreaterThanOrEqual(1);
    expect(result.buckets[0].project).toBe("tokens-burned");
  });

  it("skips messages with zero total tokens", async () => {
    setupExtDir();

    const taskId = "zero-task";
    const ts = new Date("2025-05-10T12:00:00.000Z").getTime();

    addFile(
      join(extDir, "state", "taskHistory.json"),
      JSON.stringify([{ id: taskId, modelId: "model-z" }]),
    );

    addFile(
      join(extDir, "tasks", taskId, "ui_messages.json"),
      JSON.stringify([
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: JSON.stringify({
            tokensIn: 0,
            tokensOut: 0,
            cacheWrites: 0,
            cacheReads: 0,
          }),
        },
      ]),
    );

    const parser = await getParser();
    const result = await parser.parse();

    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
  });

  it("extracts sessions with user and assistant events", async () => {
    setupExtDir();

    const taskId = "sess-1";
    const ts = new Date("2025-05-10T10:00:00.000Z").getTime();

    addFile(
      join(extDir, "state", "taskHistory.json"),
      JSON.stringify([
        {
          id: taskId,
          cwdOnTaskInitialization: "/workspace/app",
          modelId: "claude-3",
        },
      ]),
    );

    addFile(
      join(extDir, "tasks", taskId, "ui_messages.json"),
      JSON.stringify([
        { type: "ask", ts: ts - 1000, text: "hello" },
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: JSON.stringify({
            tokensIn: 50,
            tokensOut: 30,
            cacheWrites: 0,
            cacheReads: 0,
            model: "claude-3",
          }),
        },
        {
          type: "say",
          say: "user_feedback",
          ts: ts + 5000,
          text: "thanks",
        },
      ]),
    );

    const parser = await getParser();
    const result = await parser.parse();

    // Should have sessions extracted from user/assistant events
    expect(result.sessions.length).toBeGreaterThanOrEqual(1);
    expect(result.sessions[0].source).toBe("cline");
    expect(result.sessions[0].project).toBe("app");
    expect(result.sessions[0].messageCount).toBeGreaterThanOrEqual(2);
    expect(result.sessions[0].userMessageCount).toBeGreaterThanOrEqual(2);
    expect(result.sessions[0]).toMatchObject({
      primaryModel: "claude-3",
      inputTokens: 50,
      outputTokens: 30,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 80,
    });
  });

  it("falls back to modelId when text has no model field", async () => {
    setupExtDir();

    const taskId = "fallback-model";
    const ts = new Date("2025-05-10T12:00:00.000Z").getTime();

    addFile(
      join(extDir, "state", "taskHistory.json"),
      JSON.stringify([
        {
          id: taskId,
          cwdOnTaskInitialization: "/home/user/project",
          modelId: "fallback-model-id",
        },
      ]),
    );

    addFile(
      join(extDir, "tasks", taskId, "ui_messages.json"),
      JSON.stringify([
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: JSON.stringify({
            tokensIn: 100,
            tokensOut: 50,
            cacheWrites: 0,
            cacheReads: 0,
            // no "model" key — should fall back to modelId
          }),
        },
      ]),
    );

    const parser = await getParser();
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].model).toBe("fallback-model-id");
  });

  it("uses unknown project when cwdOnTaskInitialization is missing", async () => {
    setupExtDir();

    const taskId = "no-cwd";
    const ts = new Date("2025-05-10T12:00:00.000Z").getTime();

    addFile(
      join(extDir, "state", "taskHistory.json"),
      JSON.stringify([{ id: taskId, modelId: "m1" }]),
    );

    addFile(
      join(extDir, "tasks", taskId, "ui_messages.json"),
      JSON.stringify([
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: JSON.stringify({
            tokensIn: 10,
            tokensOut: 5,
            cacheWrites: 0,
            cacheReads: 0,
            model: "m1",
          }),
        },
      ]),
    );

    const parser = await getParser();
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].project).toBe("unknown");
  });

  it("subtracts cacheReads from OpenAI-style tokensIn while preserving Anthropic disjoint inputs", async () => {
    setupExtDir();

    const taskId = "cache-semantics";
    const ts = new Date("2025-05-10T12:00:00.000Z").getTime();

    addFile(
      join(extDir, "state", "taskHistory.json"),
      JSON.stringify([
        {
          id: taskId,
          cwdOnTaskInitialization: "/workspace/demo",
          modelId: "gpt-4o",
        },
      ]),
    );

    addFile(
      join(extDir, "tasks", taskId, "ui_messages.json"),
      JSON.stringify([
        // OpenAI-style: prompt_tokens (30,000) includes cacheReads (20,000)
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: JSON.stringify({
            tokensIn: 30_000,
            tokensOut: 500,
            cacheWrites: 0,
            cacheReads: 20_000,
            model: "gpt-4o",
          }),
        },
        // Anthropic cache hit without writes where uncached input < cacheReads
        {
          type: "say",
          say: "api_req_started",
          ts: ts + 1000,
          text: JSON.stringify({
            tokensIn: 40,
            tokensOut: 200,
            cacheWrites: 0,
            cacheReads: 15_000,
            model: "claude-sonnet-4",
          }),
        },
        // Explicit Anthropic protocol with larger uncached input and zero cacheWrites
        {
          type: "say",
          say: "api_req_started",
          ts: ts + 2000,
          text: JSON.stringify({
            apiProtocol: "anthropic",
            tokensIn: 1_200,
            tokensOut: 100,
            cacheWrites: 0,
            cacheReads: 400,
            model: "claude-sonnet-4",
          }),
        },
      ]),
    );

    const parser = await getParser();
    const result = await parser.parse();

    const openaiBucket = result.buckets.find((b) => b.model === "gpt-4o");
    expect(openaiBucket).toMatchObject({
      inputTokens: 10_000,
      outputTokens: 500,
      cachedTokens: 20_000,
      cacheCreationTokens: 0,
      totalTokens: 30_500,
    });

    const claudeBucket = result.buckets.find(
      (b) => b.model === "claude-sonnet-4",
    );
    expect(claudeBucket).toMatchObject({
      inputTokens: 1_240,
      outputTokens: 300,
      cachedTokens: 15_400,
      cacheCreationTokens: 0,
      totalTokens: 16_940,
    });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      primaryModel: "gpt-4o",
      inputTokens: 11_240,
      outputTokens: 800,
      cachedTokens: 35_400,
      cacheCreationTokens: 0,
      totalTokens: 47_440,
    });
  });
});

describe("uncachedClineInputTokens", () => {
  it("distinguishes Anthropic raw input from OpenAI prompt_tokens", async () => {
    const { uncachedClineInputTokens } = await import("./cline");

    expect(
      uncachedClineInputTokens({
        tokensIn: 30_000,
        cacheWrites: 0,
        cacheReads: 20_000,
      }),
    ).toBe(10_000);
    expect(
      uncachedClineInputTokens({
        tokensIn: 100,
        cacheWrites: 5_000,
        cacheReads: 20,
      }),
    ).toBe(100);
    expect(
      uncachedClineInputTokens({
        tokensIn: 12,
        cacheWrites: 0,
        cacheReads: 20_000,
      }),
    ).toBe(12);
    expect(
      uncachedClineInputTokens({
        tokensIn: 1_000,
        cacheWrites: 0,
        cacheReads: 400,
        apiProtocol: "anthropic",
      }),
    ).toBe(1_000);
    expect(
      uncachedClineInputTokens({
        tokensIn: 1_000,
        cacheWrites: 0,
        cacheReads: 400,
        model: "claude-sonnet-4-5",
      }),
    ).toBe(1_000);
    expect(
      uncachedClineInputTokens({
        tokensIn: 1_000,
        cacheWrites: 0,
        cacheReads: 400,
        apiProtocol: "openai",
        model: "claude-sonnet-4-5",
      }),
    ).toBe(600);
  });

  it("deduplicates tasks across hosts, filters non-human ask subtypes, ignores invalid timestamps, and marks corrupt JSON partial", async () => {
    const cursorExtDir = join(
      homedir(),
      "Library",
      "Application Support",
      "Cursor",
      "User",
      "globalStorage",
      EXTENSION_ID,
    );
    setupExtDir();
    directoryPaths.add(cursorExtDir);

    const ts = new Date("2025-05-10T12:00:00.000Z").getTime();
    const sharedTask = "shared-task-1";

    addFile(
      join(extDir, "state", "taskHistory.json"),
      JSON.stringify([
        {
          id: sharedTask,
          cwdOnTaskInitialization: "C:\\work\\win-repo\\",
          modelId: "claude-sonnet-4",
        },
        { id: "corrupt-task", modelId: "claude-sonnet-4" },
      ]),
    );
    addFile(
      join(extDir, "tasks", sharedTask, "ui_messages.json"),
      JSON.stringify([
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: JSON.stringify({
            tokensIn: 100,
            tokensOut: 50,
            cacheWrites: 0,
            cacheReads: 0,
          }),
        },
      ]),
    );
    addFile(
      join(extDir, "tasks", "corrupt-task", "ui_messages.json"),
      "{not valid json",
    );

    // Cursor host has a larger/newer copy of the same taskId with non-human ask subtypes & invalid timestamps
    addFile(
      join(cursorExtDir, "state", "taskHistory.json"),
      JSON.stringify([
        {
          id: sharedTask,
          cwdOnTaskInitialization: "C:\\work\\win-repo\\",
          modelId: "claude-sonnet-4",
        },
      ]),
    );
    addFile(
      join(cursorExtDir, "tasks", sharedTask, "ui_messages.json"),
      JSON.stringify([
        { type: "ask", ask: "followup", ts: ts - 2000, text: "real user" },
        { type: "ask", ask: "command", ts: ts - 1500, text: "npm test" },
        { type: "ask", ask: "tool", ts: ts - 1000, text: "read_file" },
        { type: "ask", ask: "api_req_failed", ts: ts - 500, text: "retry" },
        { type: "ask", ask: "use_mcp_server", ts: ts - 200, text: "mcp" },
        // Invalid timestamps must not crash or create 1970-01-01
        {
          type: "say",
          say: "api_req_started",
          ts: 0,
          text: JSON.stringify({ tokensIn: 999, tokensOut: 999 }),
        },
        {
          type: "say",
          say: "api_req_started",
          ts: 1e20,
          text: JSON.stringify({ tokensIn: 999, tokensOut: 999 }),
        },
        {
          type: "say",
          say: "api_req_started",
          ts,
          text: JSON.stringify({
            tokensIn: 100,
            tokensOut: 50,
            cacheWrites: 0,
            cacheReads: 0,
          }),
        },
        {
          type: "say",
          say: "api_req_started",
          ts: ts + 1000,
          text: JSON.stringify({
            tokensIn: 200,
            tokensOut: 100,
            cacheWrites: 0,
            cacheReads: 0,
          }),
        },
      ]),
    );

    const parser = await getParser();
    const result = await parser.parse();

    expect(result.partial).toBe(true);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      project: "win-repo",
      inputTokens: 300,
      outputTokens: 150,
      totalTokens: 450,
    });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 1,
      messageCount: 3,
      totalTokens: 450,
    });
  });
});
