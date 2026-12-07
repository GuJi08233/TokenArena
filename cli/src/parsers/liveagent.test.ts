import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { LiveAgentParser, resolveLiveAgentDir } from "./liveagent";

const makeTempDir = useTempDirs("liveagent-test-");

function metaLine(meta: Record<string, unknown>): string {
  return JSON.stringify({ type: "session_meta", payload: meta });
}

function messageLine(seq: number, message: Record<string, unknown>): string {
  return JSON.stringify({ type: "message", payload: { seq, message } });
}

function writeSession(
  dataDir: string,
  relativePath: string,
  lines: string[],
): string {
  const filePath = join(dataDir, "sessions", relativePath, "session.jsonl");
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, lines.join("\n"));
  return filePath;
}

function usage({
  prompt = 0,
  completion = 0,
  cached = 0,
  cacheWrite = 0,
}: {
  prompt?: number;
  completion?: number;
  cached?: number;
  cacheWrite?: number;
} = {}): Record<string, unknown> {
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    prompt_tokens_details: { cached_tokens: cached },
    prompt_cache_write_tokens: cacheWrite,
  };
}

function baseMeta(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "session-1",
    model: "glm-5.1",
    provider: "magpie",
    cwd: "/work/parser",
    created_at: "2026-11-01T09:00:00Z",
    updated_at: "2026-11-01T09:00:10Z",
    forked_from: "",
    fork_seq: 0,
    ...overrides,
  };
}

describe("LiveAgentParser", () => {
  it("returns empty results and no source files for a missing directory", async () => {
    const parser = new LiveAgentParser(join(makeTempDir(), "missing"));

    expect(parser.listSourceFiles()).toEqual([]);
    expect(await parser.parse()).toEqual({ buckets: [], sessions: [] });
  });

  it("splits prompt tokens into fresh input, cache read and cache write", async () => {
    const dataDir = makeTempDir();
    const counters = usage({
      prompt: 1000,
      completion: 100,
      cached: 200,
      cacheWrite: 50,
    });
    writeSession(dataDir, "parser/session-1", [
      metaLine(
        baseMeta({
          usage_in: 1000,
          usage_out: 100,
          usage_cached: 200,
          usage_cache_write: 50,
          model_usage: { "glm-5.1 @ magpie": counters },
        }),
      ),
      messageLine(1, {
        role: "user",
        content: "Fix the parser",
        authored: true,
        sent_at: "2026-11-01T09:00:00Z",
      }),
      messageLine(2, {
        role: "assistant",
        content: "Done",
        model: "glm-5.1 @ magpie",
        usage: counters,
        sent_at: "2026-11-01T09:00:10Z",
      }),
    ]);

    const result = await new LiveAgentParser(dataDir).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 750,
      outputTokens: 100,
      reasoningTokens: 0,
      cachedTokens: 200,
      cacheCreationTokens: 50,
      totalTokens: 1100,
    });
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 1,
      totalTokens: 1100,
    });
  });

  it("imports cache-only usage", async () => {
    const dataDir = makeTempDir();
    const counters = usage({ cached: 12, cacheWrite: 8 });
    writeSession(dataDir, "parser/session-1", [
      metaLine(baseMeta({ model_usage: { "glm-5.1 @ magpie": counters } })),
      messageLine(1, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: counters,
        sent_at: "2026-11-01T09:00:10Z",
      }),
    ]);

    const result = await new LiveAgentParser(dataDir).parse();

    expect(result.buckets[0]).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 12,
      cacheCreationTokens: 8,
      totalTokens: 20,
    });
  });

  it("bills replies on their own day and the cumulative residual on the last message day", async () => {
    const dataDir = makeTempDir();
    const first = usage({ prompt: 1200, completion: 100, cached: 1000 });
    const second = usage({ prompt: 800, completion: 100 });
    writeSession(dataDir, "parser/session-1", [
      metaLine(
        baseMeta({
          updated_at: "2026-11-02T08:00:05Z",
          model_usage: {
            "glm-5.1 @ magpie": usage({
              prompt: 3000,
              completion: 300,
              cached: 1000,
            }),
          },
          sub_usage: {
            "glm-5.1 @ magpie": usage({ prompt: 500, completion: 50 }),
          },
        }),
      ),
      messageLine(1, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: first,
        sent_at: "2026-11-01T09:00:10Z",
      }),
      messageLine(2, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: second,
        sent_at: "2026-11-02T08:00:05Z",
      }),
    ]);

    const result = await new LiveAgentParser(dataDir).parse();
    const firstDay = result.buckets.find((bucket) =>
      bucket.bucketStart.startsWith("2026-11-01"),
    );
    const lastDay = result.buckets.find((bucket) =>
      bucket.bucketStart.startsWith("2026-11-02"),
    );

    expect(firstDay).toMatchObject({
      inputTokens: 200,
      outputTokens: 100,
      cachedTokens: 1000,
      totalTokens: 1300,
    });
    // The day's reply (800/100), remaining own usage (1000/100), and
    // sub_usage (500/50).
    expect(lastDay).toMatchObject({
      inputTokens: 2300,
      outputTokens: 250,
      cachedTokens: 0,
      totalTokens: 2550,
    });
  });

  it("does not bill a fork's copied messages a second time", async () => {
    const dataDir = makeTempDir();
    const copied = usage({ prompt: 1200, completion: 100, cached: 1000 });
    writeSession(dataDir, "parser/source", [
      metaLine(
        baseMeta({
          id: "source",
          model_usage: { "glm-5.1 @ magpie": copied },
        }),
      ),
      messageLine(2, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: copied,
        sent_at: "2026-11-01T09:00:10Z",
      }),
    ]);
    writeSession(dataDir, "parser/fork", [
      metaLine(
        baseMeta({
          id: "fork",
          forked_from: "source",
          fork_seq: 2,
          model_usage: {
            "glm-5.1 @ magpie": usage({
              prompt: 1600,
              completion: 140,
              cached: 1000,
            }),
          },
        }),
      ),
      messageLine(2, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: copied,
        sent_at: "2026-11-01T09:00:10Z",
      }),
      messageLine(4, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: usage({ prompt: 400, completion: 40 }),
        sent_at: "2026-11-03T10:00:05Z",
      }),
    ]);

    const result = await new LiveAgentParser(dataDir).parse();
    const fork = result.sessions.find((session) => session.sessionHash);

    expect(result.buckets).toHaveLength(2);
    expect(
      result.buckets.map((bucket) => bucket.totalTokens).sort((a, b) => a - b),
    ).toEqual([440, 1300]);
    expect(fork).toBeDefined();
    expect(result.sessions).toHaveLength(2);
  });

  it("rolls task activity into the parent and bills its spend only through sub_usage", async () => {
    const dataDir = makeTempDir();
    const parentUsage = usage({ prompt: 500, completion: 50 });
    const taskUsage = usage({ prompt: 300, completion: 30 });
    writeSession(dataDir, "parser/parent", [
      metaLine(
        baseMeta({
          id: "parent",
          model_usage: { "glm-5.1 @ magpie": parentUsage },
          sub_usage: { "glm-5.1 @ magpie": taskUsage },
        }),
      ),
      messageLine(1, {
        role: "user",
        content: "Check the tests",
        authored: true,
        sent_at: "2026-11-01T09:00:00Z",
      }),
      messageLine(2, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: parentUsage,
        sent_at: "2026-11-01T09:00:10Z",
      }),
    ]);
    writeSession(dataDir, "parser/task-parent-t1", [
      metaLine(
        baseMeta({
          id: "task-parent-t1",
          forked_from: "parent",
          task_id: "t1",
          model_usage: { "glm-5.1 @ magpie": taskUsage },
        }),
      ),
      messageLine(1, {
        role: "user",
        content: "Check the tests",
        authored: true,
        sent_at: "2026-11-01T09:05:00Z",
      }),
      messageLine(2, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: taskUsage,
        sent_at: "2026-11-01T09:06:00Z",
      }),
    ]);

    const result = await new LiveAgentParser(dataDir).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 800,
      outputTokens: 80,
      totalTokens: 880,
    });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0].userMessageCount).toBe(1);
    expect(result.sessions[0].messageCount).toBe(3);
  });

  it("deduplicates repeated message rows by sequence", async () => {
    const dataDir = makeTempDir();
    const counters = usage({ prompt: 100, completion: 10 });
    const reply = messageLine(1, {
      role: "assistant",
      model: "glm-5.1 @ magpie",
      usage: counters,
      sent_at: "2026-11-01T09:00:10Z",
    });
    writeSession(dataDir, "parser/session-1", [
      metaLine(baseMeta({ model_usage: { "glm-5.1 @ magpie": counters } })),
      reply,
      reply,
    ]);

    const result = await new LiveAgentParser(dataDir).parse();

    expect(result.buckets[0].totalTokens).toBe(110);
    expect(result.sessions[0].messageCount).toBe(1);
  });

  it("replaces cumulative totals when the whole session file is rewritten", async () => {
    const dataDir = makeTempDir();
    const parser = new LiveAgentParser(dataDir);
    const write = (prompt: number, completion: number) => {
      const counters = usage({ prompt, completion });
      writeSession(dataDir, "parser/session-1", [
        metaLine(baseMeta({ model_usage: { "glm-5.1 @ magpie": counters } })),
        messageLine(1, {
          role: "assistant",
          model: "glm-5.1 @ magpie",
          usage: counters,
          sent_at: "2026-11-01T09:00:10Z",
        }),
      ]);
    };

    write(100, 10);
    expect((await parser.parse()).buckets[0].totalTokens).toBe(110);
    write(250, 25);
    expect((await parser.parse()).buckets[0].totalTokens).toBe(275);
  });

  it("supports legacy aggregate counters and inherits the meta model", async () => {
    const dataDir = makeTempDir();
    writeSession(dataDir, "parser/session-1", [
      metaLine(
        baseMeta({
          usage_in: 100,
          usage_out: 10,
          usage_cached: 20,
          usage_cache_write: 5,
        }),
      ),
    ]);

    const result = await new LiveAgentParser(dataDir).parse();

    expect(result.buckets[0]).toMatchObject({
      model: "glm-5.1",
      inputTokens: 75,
      outputTokens: 10,
      cachedTokens: 20,
      cacheCreationTokens: 5,
      totalTokens: 110,
    });
  });

  it("resolves LIVEAGENT_HOME, K_BRAIN_HOME and data-dir.json in order", () => {
    const home = makeTempDir();
    const live = join(home, "live");
    const kb = join(home, "kb");
    const moved = join(home, "moved");
    mkdirSync(join(home, ".liveagent"), { recursive: true });
    writeFileSync(
      join(home, ".liveagent", "data-dir.json"),
      JSON.stringify({ path: moved }),
    );

    expect(resolveLiveAgentDir({}, home)).toBe(moved);
    expect(resolveLiveAgentDir({ K_BRAIN_HOME: kb }, home)).toBe(kb);
    expect(
      resolveLiveAgentDir({ LIVEAGENT_HOME: live, K_BRAIN_HOME: kb }, home),
    ).toBe(live);
    expect(resolveLiveAgentDir({ LIVEAGENT_HOME: "relative" }, home)).toBe(
      moved,
    );

    vi.stubEnv("LIVEAGENT_HOME", live);
    vi.stubEnv("K_BRAIN_HOME", kb);
    expect(new LiveAgentParser().tool.dataDir).toBe(join(live, "sessions"));
    vi.unstubAllEnvs();
  });

  it("marks malformed JSONL as partial and keeps valid usage", async () => {
    const dataDir = makeTempDir();
    const counters = usage({ prompt: 100, completion: 10 });
    writeSession(dataDir, "parser/session-1", [
      "{broken",
      metaLine(baseMeta({ model_usage: { "glm-5.1 @ magpie": counters } })),
      messageLine(1, {
        role: "assistant",
        usage: counters,
        sent_at: "2026-11-01T09:00:10Z",
      }),
    ]);

    const result = await new LiveAgentParser(dataDir).parse();

    expect(result.partial).toBe(true);
    expect(result.buckets[0].totalTokens).toBe(110);
  });

  it("marks a file without a readable session_meta as partial rather than empty success", async () => {
    const dataDir = makeTempDir();
    writeSession(dataDir, "parser/session-1", ["{broken"]);

    const result = await new LiveAgentParser(dataDir).parse();

    expect(result.partial).toBe(true);
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets).toEqual([]);
  });

  it("lists only real session files and excludes hidden runtime directories", () => {
    const dataDir = makeTempDir();
    const project = writeSession(dataDir, "parser/session-1", [
      metaLine(baseMeta()),
    ]);
    const old = writeSession(dataDir, "old-session", [metaLine(baseMeta())]);
    writeSession(dataDir, ".runs/run-1", [metaLine(baseMeta())]);
    writeSession(dataDir, ".deleted-history/gone", [metaLine(baseMeta())]);
    writeFileSync(join(dataDir, "sessions", "parser", "other.jsonl"), "{}\n");

    expect(new LiveAgentParser(dataDir).listSourceFiles().sort()).toEqual(
      [project, old].sort(),
    );
  });

  it("marks invalid legacy counters partial, keeps seq 0 when fork_seq is absent, and handles Windows paths", async () => {
    const dataDir = makeTempDir();
    writeSession(dataDir, "parser/bad-legacy", [
      metaLine(
        baseMeta({
          id: "bad-legacy",
          cwd: "C:\\work\\WinProject\\",
          usage_in: -10,
          usage_out: 20,
        }),
      ),
    ]);
    writeSession(dataDir, "parser/fork-no-seq", [
      metaLine(
        baseMeta({
          id: "fork-no-seq",
          cwd: "C:\\work\\WinProject\\",
          forked_from: "parent-1",
          fork_seq: undefined,
          model_usage: {
            "glm-5.1 @ magpie": usage({ prompt: 100, completion: 10 }),
          },
        }),
      ),
      messageLine(0, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: usage({ prompt: 100, completion: 10 }),
        sent_at: "2026-11-01T09:00:10Z",
      }),
    ]);

    const result = await new LiveAgentParser(dataDir).parse();

    expect(result.partial).toBe(true);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      project: "WinProject",
      inputTokens: 100,
      outputTokens: 10,
    });
    expect(
      resolveLiveAgentDir({ LIVEAGENT_HOME: "C:\\liveagent" }, "C:\\home"),
    ).toBe("C:\\liveagent");
  });

  it("withholds forked sessions with corrupt fork_seq or corrupt stream so parent tokens are not double-counted", async () => {
    const dataDir = makeTempDir();
    const copied = usage({ prompt: 1000, completion: 100 });

    // Parent session
    writeSession(dataDir, "parser/parent", [
      metaLine(
        baseMeta({
          id: "parent",
          model_usage: { "glm-5.1 @ magpie": copied },
        }),
      ),
      messageLine(2, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: copied,
        sent_at: "2026-11-01T09:00:10Z",
      }),
    ]);

    // Fork 1: corrupt string fork_seq
    writeSession(dataDir, "parser/fork-bad-seq", [
      metaLine(
        baseMeta({
          id: "fork-bad-seq",
          forked_from: "parent",
          fork_seq: "2",
          model_usage: { "glm-5.1 @ magpie": copied },
        }),
      ),
      messageLine(2, {
        role: "assistant",
        model: "glm-5.1 @ magpie",
        usage: copied,
        sent_at: "2026-11-01T09:00:10Z",
      }),
    ]);

    // Fork 2: corrupted JSON line inside stream (could have dropped copied prefix)
    writeSession(dataDir, "parser/fork-corrupt-line", [
      metaLine(
        baseMeta({
          id: "fork-corrupt-line",
          forked_from: "parent",
          fork_seq: 2,
          model_usage: { "glm-5.1 @ magpie": copied },
        }),
      ),
      "{corrupted prefix line",
    ]);

    const result = await new LiveAgentParser(dataDir).parse();
    expect(result.partial).toBe(true);
    // Only the parent's 1100 tokens should be emitted, never the withheld forks!
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.totalTokens).toBe(1100);
    expect(result.sessions).toHaveLength(1);
  });

  it("normalizes meta.model fallback, resolves multi-hop task chains with cycles, and rejects <= 0 timestamps", async () => {
    const dataDir = makeTempDir();
    const counters = usage({ prompt: 500, completion: 50 });

    writeSession(dataDir, "parser/root", [
      metaLine(
        baseMeta({
          id: "root",
          model: "glm-5.1 @ magpie",
          model_usage: { "glm-5.1 @ magpie": counters },
        }),
      ),
      messageLine(1, {
        role: "assistant",
        // omits message.model -> uses normalized fallbackModel ("glm-5.1") matching model_usage!
        usage: counters,
        sent_at: "2026-11-01T09:00:10Z",
      }),
      messageLine(2, {
        role: "assistant",
        usage: usage({ prompt: 999, completion: 1 }),
        sent_at: 0, // rejected by safeTimestamp
      }),
    ]);

    // Nested task chain: grandchild -> child -> root
    writeSession(dataDir, "parser/task-child", [
      metaLine(
        baseMeta({
          id: "task-child",
          forked_from: "root",
          task_id: "t1",
        }),
      ),
      messageLine(1, {
        role: "assistant",
        sent_at: "2026-11-01T09:01:00Z",
      }),
    ]);
    writeSession(dataDir, "parser/task-grandchild", [
      metaLine(
        baseMeta({
          id: "task-grandchild",
          forked_from: "task-child",
          task_id: "t2",
        }),
      ),
      messageLine(1, {
        role: "assistant",
        sent_at: "2026-11-01T09:02:00Z",
      }),
    ]);

    const result = await new LiveAgentParser(dataDir).parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      model: "glm-5.1",
      totalTokens: 550, // no double-counted residual, no 1970 entry
    });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.messageCount).toBe(3);
  });
});
