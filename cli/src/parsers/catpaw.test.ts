import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { CatPawParser, getCatPawDbPath } from "./catpaw";
import { getParser } from "./registry";

const temp = useTempDirs("tokenarena-catpaw-");
const at = Date.UTC(2026, 10, 18, 11, 6, 40);

function parserFor(
  conversations: Record<string, unknown>[],
  messages: Record<string, unknown>[],
) {
  const dbPath = join(temp(), "globalCache.sqlite");
  writeFileSync(dbPath, "test double");
  const queryRows = vi.fn(
    async (_path: string, query: string): Promise<unknown[]> =>
      query.includes("FROM t_conversations") ? conversations : messages,
  );
  return {
    parser: new CatPawParser({
      dbPath,
      queryRows: async <TRow>(path: string, query: string) =>
        (await queryRows(path, query)) as TRow[],
    }),
    queryRows,
  };
}

function message(
  id: string,
  conversationId: string,
  type: string,
  timestamp: number,
  content: Record<string, unknown> | string,
) {
  return {
    id,
    message_id: id,
    conversation_id: conversationId,
    message_type: type,
    content: typeof content === "string" ? content : JSON.stringify(content),
    create_time: timestamp,
  };
}

function conversation(id: string, parent = "", workspace = "/work/Shop") {
  return {
    conversation_id: id,
    parent_conversation_id: parent,
    workspace_id: workspace,
  };
}

describe("CatPawParser", () => {
  it("registers with the native database path and no active-DB cache list", () => {
    expect(getCatPawDbPath()).toBe(
      join(homedir(), ".sankuai", "CatPawAI", "sqliteDB", "globalCache.sqlite"),
    );
    expect(getParser("catpaw")).toBeInstanceOf(CatPawParser);
    expect(
      new CatPawParser({ dbPath: join(temp(), "missing.sqlite") }),
    ).not.toHaveProperty("listSourceFiles");
  });

  it("takes the largest usage per response, splits OpenAI cache reads, and folds subagents into the parent", async () => {
    const { parser } = parserFor(
      [conversation("root"), conversation("child", "root")],
      [
        message("u1", "root", "user_prompt", at + 1000, {
          content: "List the Go files",
          submitEditorState: { selectedModelName: "Chat" },
        }),
        message("t1", "root", "thinking", at + 2000, {
          responseId: "resp-1",
          actualUseModelName: "Chat",
          tokenUsage: {
            prompt_tokens: 1200,
            completion_tokens: 30,
            cache_read_tokens: 800,
          },
        }),
        message("t2", "root", "text", at + 3000, {
          content: "Checking",
          responseId: "resp-1",
          actualUseModelName: "Chat",
          tokenUsage: {
            prompt_tokens: 1200,
            completion_tokens: 60,
            cache_read_tokens: 800,
          },
        }),
        message("tool1", "root", "tool", at + 4000, {
          responseId: "resp-1",
          actualUseModelName: "Chat",
          tokenUsage: {
            prompt_tokens: 1200,
            completion_tokens: 60,
            cache_read_tokens: 800,
          },
        }),
        message("t3", "root", "text", at + 5000, {
          content: "Done",
          responseId: "resp-2",
          actualUseModelName: "Chat",
          tokenUsage: {
            prompt_tokens: 1500,
            completion_tokens: 40,
            prompt_tokens_details: { cached_tokens: 1000 },
          },
        }),
        message("child-user", "child", "user_prompt", at + 6000, {
          content: "Parent's instruction",
        }),
        message("child-tool", "child", "tool", at + 7000, {
          responseId: "resp-c1",
          actualUseModelName: "Thinking",
          tokenUsage: { prompt_tokens: 500, completion_tokens: 10 },
        }),
        message("child-text", "child", "text", at + 8000, {
          content: "Child reply",
          responseId: "resp-c2",
          actualUseModelName: "Thinking",
          tokenUsage: { prompt_tokens: 600, completion_tokens: 15 },
        }),
      ],
    );
    const result = await parser.parse();
    expect(result.partial).toBeUndefined();
    expect(result.buckets).toHaveLength(2);
    expect(result.buckets.find((b) => b.model === "Chat")).toMatchObject({
      project: "Shop",
      inputTokens: 1700,
      outputTokens: 100,
      reasoningTokens: 0,
      cachedTokens: 1800,
      cacheCreationTokens: 0,
      totalTokens: 3600,
    });
    expect(result.buckets.find((b) => b.model === "Thinking")).toMatchObject({
      inputTokens: 1100,
      outputTokens: 25,
      totalTokens: 1125,
    });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 1,
      messageCount: 7,
      totalTokens: 4725,
    });
  });

  it("uses the prompt-selected model when a response omits it and normalizes code-workspace projects", async () => {
    const { parser } = parserFor(
      [conversation("root", "", "C:\\work\\multi\\multi.code-workspace")],
      [
        message("u1", "root", "user_prompt", at, {
          content: "Hello",
          submitEditorState: { selectedModelName: "Selected-Model" },
        }),
        message("t1", "root", "text", at + 1000, {
          content: "Reply",
          responseId: "resp-1",
          tokenUsage: { prompt_tokens: 90, completion_tokens: 5 },
        }),
      ],
    );
    const result = await parser.parse();
    expect(result.buckets[0]).toMatchObject({
      model: "Selected-Model",
      project: "multi",
      totalTokens: 95,
    });
  });

  it("does not merge distinct responses that have no responseId", async () => {
    const { parser } = parserFor(
      [conversation("root")],
      [
        message("t1", "root", "text", at, {
          content: "One",
          tokenUsage: { prompt_tokens: 60, completion_tokens: 20 },
        }),
        message("t2", "root", "text", at + 1000, {
          content: "Two",
          tokenUsage: { prompt_tokens: 60, completion_tokens: 20 },
        }),
      ],
    );
    const result = await parser.parse();
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 120,
      outputTokens: 40,
      totalTokens: 160,
    });
  });

  it("keeps Anthropic-style cache-only usage and cache writes", async () => {
    const { parser } = parserFor(
      [conversation("root")],
      [
        message("t1", "root", "text", at, {
          content: "Cached",
          responseId: "resp-1",
          tokenUsage: {
            prompt_tokens: 0,
            completion_tokens: 0,
            cacheReadTokens: 40,
            cacheWriteTokens: 5,
          },
        }),
      ],
    );
    const result = await parser.parse();
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 40,
      cacheCreationTokens: 5,
      totalTokens: 45,
    });
  });

  it("counts tokenUsage even when a text message has no display content", async () => {
    const { parser } = parserFor(
      [conversation("root")],
      [
        message("empty-text", "root", "text", at, {
          content: "",
          responseId: "resp-empty",
          tokenUsage: { prompt_tokens: 12, completion_tokens: 3 },
        }),
      ],
    );
    const result = await parser.parse();
    expect(result.buckets[0].totalTokens).toBe(15);
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 0,
      messageCount: 1,
      totalTokens: 15,
    });
  });

  it("returns empty for a missing database without querying", async () => {
    const queryRows = vi.fn();
    const parser = new CatPawParser({
      dbPath: join(temp(), "missing.sqlite"),
      queryRows,
    });
    expect(parser.isInstalled()).toBe(false);
    expect(await parser.parse()).toEqual({ buckets: [], sessions: [] });
    expect(queryRows).not.toHaveBeenCalled();
  });

  it("marks locked or incompatible schemas incomplete", async () => {
    for (const error of [
      new Error("database is locked"),
      new Error("no such column: conversation_id"),
      new Error("no such table: t_ui_messages"),
    ]) {
      const dbPath = join(temp(), "globalCache.sqlite");
      writeFileSync(dbPath, "test double");
      const result = await new CatPawParser({
        dbPath,
        queryRows: async () => {
          throw error;
        },
      }).parse();
      expect(result).toEqual({ buckets: [], sessions: [], incomplete: true });
    }
  });

  it("keeps valid usage but marks malformed content JSON partial", async () => {
    const { parser } = parserFor(
      [conversation("root")],
      [
        message("bad", "root", "text", at, "{broken"),
        message("good", "root", "text", at + 1000, {
          content: "Reply",
          responseId: "resp-1",
          tokenUsage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      ],
    );
    const result = await parser.parse();
    expect(result.partial).toBe(true);
    expect(result.buckets[0].totalTokens).toBe(15);
  });

  it("folds multi-level subagents and terminates parent cycles deterministically", async () => {
    const { parser } = parserFor(
      [
        conversation("root"),
        conversation("child", "root"),
        conversation("grandchild", "child"),
        conversation("cycle-a", "cycle-b"),
        conversation("cycle-b", "cycle-a"),
      ],
      [
        message("u1", "root", "user_prompt", at, { content: "Prompt" }),
        message("g1", "grandchild", "text", at + 1000, {
          content: "Nested reply",
          responseId: "resp-g",
          tokenUsage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
        message("c1", "cycle-a", "text", at, {
          content: "Cycle reply",
          responseId: "resp-c",
          tokenUsage: { prompt_tokens: 5, completion_tokens: 1 },
        }),
      ],
    );
    const result = await parser.parse();
    expect(result.sessions).toHaveLength(2);
    expect(
      result.sessions.find((session) => session.totalTokens === 12),
    ).toMatchObject({ userMessageCount: 1 });
    expect(
      result.sessions.find((session) => session.totalTokens === 6),
    ).toBeDefined();
  });

  it("falls through zero cache_read_tokens to prompt_tokens_details and preserves known model on larger snapshots", async () => {
    const { parser } = parserFor(
      [conversation("root")],
      [
        message("m1", "root", "thinking", at, {
          responseId: "resp-1",
          actualUseModelName: "claude-sonnet-4",
          tokenUsage: {
            prompt_tokens: 100,
            completion_tokens: 5,
            cache_read_tokens: 0,
            prompt_tokens_details: { cached_tokens: 60 },
          },
        }),
        message("m2", "root", "text", at + 1000, {
          content: "Final reply",
          responseId: "resp-1",
          tokenUsage: {
            prompt_tokens: 100,
            completion_tokens: 25,
            cache_read_tokens: 0,
            prompt_tokens_details: { cached_tokens: 60 },
          },
        }),
      ],
    );

    const result = await parser.parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      model: "claude-sonnet-4",
      inputTokens: 40,
      outputTokens: 25,
      cachedTokens: 60,
      totalTokens: 125,
    });
  });

  it("queries explicit columns instead of SELECT *, sorts equal-timestamp string IDs deterministically, and rejects invalid timestamps", async () => {
    const { parser, queryRows } = parserFor(
      [conversation("root")],
      [
        // Delivered out of order with identical timestamps and string IDs:
        // "a-user" must sort before "b-reply" so selectedModelName is picked up.
        message("b-reply", "root", "text", at, {
          content: "Reply",
          responseId: "resp-1",
          tokenUsage: { prompt_tokens: 80, completion_tokens: 10 },
        }),
        message("a-user", "root", "user_prompt", at, {
          content: "Prompt",
          submitEditorState: { selectedModelName: "Picked-By-Sort" },
        }),
        message("c-bad-ts", "root", "text", 0, {
          content: "Epoch zero",
          responseId: "resp-bad",
          tokenUsage: { prompt_tokens: 999, completion_tokens: 1 },
        }),
      ],
    );

    const result = await parser.parse();
    for (const call of queryRows.mock.calls) {
      expect(call[1]).not.toMatch(/SELECT\s+\*/i);
    }

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      model: "Picked-By-Sort",
      inputTokens: 80,
      outputTokens: 10,
      totalTokens: 90,
    });
  });

  it("reads real SQLite databases via explicit column introspection without SELECT *", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dbPath = join(temp(), "real-catpaw.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE t_conversations (conversation_id TEXT PRIMARY KEY, workspace_id TEXT, extra_blob TEXT);
        CREATE TABLE t_ui_messages (id TEXT PRIMARY KEY, conversation_id TEXT, message_type TEXT, content TEXT, create_time INTEGER);
        INSERT INTO t_conversations VALUES ('c1', '/work/RealShop', 'ignored');
        INSERT INTO t_ui_messages VALUES (
          'm1',
          'c1',
          'text',
          '{"content":"Hi","responseId":"r1","actualUseModelName":"Chat","tokenUsage":{"prompt_tokens":30,"completion_tokens":7}}',
          ${at}
        );
      `);
    } finally {
      db.close();
    }

    const result = await new CatPawParser({ dbPath }).parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      project: "RealShop",
      model: "Chat",
      inputTokens: 30,
      outputTokens: 7,
      totalTokens: 37,
    });
  });
});
