import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { AlmaParser, getAlmaDbPath } from "./alma";
import { getParser } from "./registry";

const temp = useTempDirs("tokenarena-alma-");
const at = Date.UTC(2026, 9, 1, 10, 0, 0);

function parserFor(options: {
  threads?: Record<string, unknown>[];
  messages?: Record<string, unknown>[];
  usage?: Record<string, unknown>[];
  aux?: Record<string, unknown>[];
  workspaces?: Record<string, unknown>[];
  missingAux?: boolean;
}) {
  const dbPath = join(temp(), "chat_threads.db");
  writeFileSync(dbPath, "test double");
  const queryRows = vi.fn(
    async (_path: string, query: string): Promise<unknown[]> => {
      if (query.includes("FROM chat_threads")) {
        return options.threads ?? [];
      }
      if (query.includes("FROM chat_messages")) {
        return options.messages ?? [];
      }
      if (query.includes("FROM usage_records")) {
        return options.usage ?? [];
      }
      if (query.includes("FROM aux_usage_records")) {
        if (options.missingAux) {
          throw new Error("no such table: aux_usage_records");
        }
        return options.aux ?? [];
      }
      if (query.includes("FROM workspaces")) {
        if (!options.workspaces) throw new Error("no such table: workspaces");
        return options.workspaces;
      }
      throw new Error(`unexpected query: ${query}`);
    },
  );
  return {
    parser: new AlmaParser({
      dbPath,
      queryRows: async <TRow>(path: string, query: string) =>
        (await queryRows(path, query)) as TRow[],
    }),
    queryRows,
  };
}

function message(
  id: string,
  role: string,
  timestamp: number,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    thread_id: "s1",
    message: JSON.stringify({ id, role, parts: [] }),
    timestamp: new Date(timestamp).toISOString(),
    metadata: "{}",
    ...extra,
  };
}

describe("AlmaParser", () => {
  it("registers with the native config-directory default and no active-DB cache list", () => {
    expect(getAlmaDbPath({})).toBe(
      process.platform === "win32"
        ? join(homedir(), "AppData", "Roaming", "alma", "chat_threads.db")
        : process.platform === "darwin"
          ? join(
              homedir(),
              "Library",
              "Application Support",
              "alma",
              "chat_threads.db",
            )
          : join(homedir(), ".config", "alma", "chat_threads.db"),
    );
    expect(getParser("alma")).toBeInstanceOf(AlmaParser);
    expect(
      new AlmaParser({ dbPath: join(temp(), "missing.db") }),
    ).not.toHaveProperty("listSourceFiles");
  });

  it("splits inclusive input, includes auxiliary usage, and counts subagent prompts once", async () => {
    const firstUsage = {
      id: "u1",
      thread_id: "s1",
      model: "plugin:openai-codex-auth:openai-codex:gpt-6-astra",
      provider_id: "plugin",
      input_tokens: 1000,
      output_tokens: 50,
      cached_input_tokens: 600,
      cache_write_input_tokens: 0,
      reasoning_tokens: 10,
      timestamp: new Date(at + 5000).toISOString(),
    };
    const { parser } = parserFor({
      threads: [
        {
          id: "s1",
          workspace_id: "ws1",
          metadata: "{}",
          created_at: new Date(at).toISOString(),
        },
      ],
      workspaces: [{ id: "ws1", path: "/work/AlmaProject" }],
      messages: [
        message("user", "user", at),
        message("assistant", "assistant", at + 5000),
        message("child-user", "user", at + 3000, {
          parent_tool_call_id: "call-1",
        }),
        message("compaction", "assistant", at + 7000, {
          metadata: JSON.stringify({ isCompactionIndicator: true }),
        }),
      ],
      usage: [
        firstUsage,
        firstUsage,
        {
          id: "u2",
          thread_id: "s1",
          model: "claude-subscription:claude-opus-5-5",
          provider_id: "claude-subscription",
          input_tokens: 500,
          output_tokens: 20,
          cached_input_tokens: 100,
          cache_write_input_tokens: 300,
          timestamp: new Date(at + 6000).toISOString(),
        },
      ],
      aux: [
        {
          id: "x1",
          thread_id: "s1",
          model: "gemini:gemini-3.1-flash-lite-preview",
          input_tokens: 30,
          output_tokens: 5,
          timestamp: new Date(at + 8000).toISOString(),
        },
      ],
    });
    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.partial).toBeUndefined();
    expect(result.buckets).toHaveLength(3);
    expect(result.buckets.find((b) => b.model === "gpt-6-astra")).toMatchObject(
      {
        project: "AlmaProject",
        inputTokens: 400,
        outputTokens: 50,
        reasoningTokens: 0,
        cachedTokens: 600,
        cacheCreationTokens: 0,
        totalTokens: 1050,
      },
    );
    expect(
      result.buckets.find((b) => b.model === "claude-opus-5-5"),
    ).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      cachedTokens: 100,
      cacheCreationTokens: 300,
      totalTokens: 520,
    });
    expect(
      result.buckets.find((b) => b.model === "gemini-3.1-flash-lite-preview"),
    ).toMatchObject({ inputTokens: 30, outputTokens: 5, totalTokens: 35 });
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 1,
      inputTokens: 530,
      outputTokens: 75,
      reasoningTokens: 0,
      cachedTokens: 700,
      cacheCreationTokens: 300,
      totalTokens: 1605,
    });
  });

  it("supports old schemas without optional cache, provider, reasoning, or workspace columns", async () => {
    const { parser } = parserFor({
      threads: [{ id: "s1", created_at: new Date(at).toISOString() }],
      messages: [
        {
          thread_id: "s1",
          message: JSON.stringify({ role: "user", parts: [] }),
          created_at: new Date(at).toISOString(),
        },
      ],
      usage: [
        {
          thread_id: "s1",
          model: "gemini:gemini-2.5-pro",
          input_tokens: 70,
          output_tokens: 9,
          date: "2026-10-01",
        },
      ],
      missingAux: true,
    });
    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets[0]).toMatchObject({
      model: "gemini-2.5-pro",
      project: "unknown",
      inputTokens: 70,
      outputTokens: 9,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 79,
    });
  });

  it("keeps cache-only records and excludes private or scheduled threads", async () => {
    const { parser } = parserFor({
      threads: [
        { id: "cache", metadata: "{}" },
        { id: "private", is_incognito: 1 },
        { id: "cron", metadata: JSON.stringify({ isCron: true }) },
      ],
      usage: [
        {
          id: "u1",
          thread_id: "cache",
          model: "m",
          input_tokens: 0,
          output_tokens: 0,
          cached_input_tokens: 40,
          timestamp: new Date(at).toISOString(),
        },
        {
          id: "u2",
          thread_id: "private",
          model: "m",
          input_tokens: 999,
          timestamp: new Date(at).toISOString(),
        },
        {
          id: "u3",
          thread_id: "cron",
          model: "m",
          input_tokens: 999,
          timestamp: new Date(at).toISOString(),
        },
      ],
    });
    const result = await parser.parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 0,
      cachedTokens: 40,
      totalTokens: 40,
    });
  });

  it("returns empty for a missing database without querying", async () => {
    const queryRows = vi.fn();
    const parser = new AlmaParser({
      dbPath: join(temp(), "missing.db"),
      queryRows,
    });
    expect(parser.isInstalled()).toBe(false);
    expect(await parser.parse()).toEqual({ buckets: [], sessions: [] });
    expect(queryRows).not.toHaveBeenCalled();
  });

  it("marks locked and incompatible required schemas incomplete", async () => {
    for (const error of [
      new Error("database is locked"),
      new Error("no such column: thread_id"),
      new Error("no such table: usage_records"),
    ]) {
      const dbPath = join(temp(), "chat_threads.db");
      writeFileSync(dbPath, "test double");
      const result = await new AlmaParser({
        dbPath,
        queryRows: async () => {
          throw error;
        },
      }).parse();
      expect(result).toEqual({ buckets: [], sessions: [], incomplete: true });
    }
  });

  it("keeps valid usage but marks malformed message JSON partial", async () => {
    const { parser } = parserFor({
      threads: [{ id: "s1" }],
      messages: [
        {
          thread_id: "s1",
          message: "{broken",
          timestamp: new Date(at).toISOString(),
        },
      ],
      usage: [
        {
          id: "u1",
          thread_id: "s1",
          model: "m",
          input_tokens: 5,
          output_tokens: 2,
          timestamp: new Date(at).toISOString(),
        },
      ],
    });
    const result = await parser.parse();
    expect(result.partial).toBe(true);
    expect(result.buckets[0].totalTokens).toBe(7);
  });

  it("does not double-count assistant messages from usage rows and supports integer SQLite IDs", async () => {
    const { parser } = parserFor({
      threads: [
        {
          id: 42,
          workspace_id: 7,
          metadata: "{}",
          created_at: new Date(at).toISOString(),
        },
      ],
      workspaces: [{ id: 7, path: "C:\\work\\IntProject\\" }],
      messages: [
        {
          id: 1,
          thread_id: 42,
          message: JSON.stringify({ role: "user", parts: [] }),
          timestamp: new Date(at).toISOString(),
        },
        {
          id: 2,
          thread_id: 42,
          message: JSON.stringify({ role: "assistant", parts: [] }),
          timestamp: new Date(at + 5000).toISOString(),
        },
        {
          id: 3,
          thread_id: 42,
          message: null,
          timestamp: new Date(at + 5000).toISOString(),
        },
      ],
      usage: [
        {
          id: 100,
          thread_id: 42,
          model: "openai:gpt-5",
          input_tokens: 100,
          output_tokens: 20,
          timestamp: new Date(at + 5000).toISOString(),
        },
        {
          id: 100,
          thread_id: 42,
          model: "openai:gpt-5",
          input_tokens: 100,
          output_tokens: 20,
          timestamp: new Date(at + 5000).toISOString(),
        },
      ],
    });

    const result = await parser.parse();
    expect(result.partial).toBeUndefined();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      project: "IntProject",
      inputTokens: 100,
      outputTokens: 20,
    });
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 1,
      messageCount: 2,
      totalTokens: 120,
    });
  });
});
