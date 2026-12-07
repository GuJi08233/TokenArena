import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  classifyQoderEntrypoint,
  creditSnapshotsToEntries,
  extractCreditSnapshotsFromLog,
  extractQoderProject,
  QoderCliParser,
  totalCreditsUsed,
} from "./qodercli";

const makeTempDir = useTempDirs();

describe("extractQoderProject", () => {
  it("uses the final encoded path segment as the project name", () => {
    const projectsDir = "/home/user/.qoder/projects";
    expect(
      extractQoderProject(
        `${projectsDir}/-Users-philfan-i-TokenArena/sess.jsonl`,
        projectsDir,
      ),
    ).toBe("TokenArena");
  });

  it("handles Windows-style path separators", () => {
    const projectsDir = "C:\\Users\\user\\.qoder\\projects";
    expect(
      extractQoderProject(
        `${projectsDir}\\-Users-philfan-i-TokenArena\\sess.jsonl`,
        projectsDir,
      ),
    ).toBe("TokenArena");
  });
});

describe("classifyQoderEntrypoint", () => {
  it("detects qodercli vs Qoder IDE (acp)", () => {
    expect(
      classifyQoderEntrypoint(
        JSON.stringify({ type: "user", entrypoint: "cli" }),
      ),
    ).toBe("cli");
    expect(
      classifyQoderEntrypoint(
        JSON.stringify({ type: "user", entrypoint: "acp" }),
      ),
    ).toBe("acp");
    expect(classifyQoderEntrypoint(JSON.stringify({ type: "user" }))).toBe(
      "unknown",
    );
  });
});

describe("credit helpers", () => {
  it("sums personal + org + addon credits (not tokens)", () => {
    expect(
      totalCreditsUsed({
        userQuota: { used: 100 },
        orgResourcePackage: { used: 50 },
        addOnQuota: { used: 25 },
      }),
    ).toBe(175);
  });

  it("extracts credit snapshots from quota log lines", () => {
    const log = [
      `2026-07-24T12:34:04.680+08:00 INFO  [session=sess-1] session.config.loaded model="efficient"`,
      `2026-07-24T12:34:06.951+08:00 INFO  debug.message [qoderApi] GET https://openapi.qoder.sh/api/v2/quota/usage response: ${JSON.stringify(
        {
          usageType: "credits",
          userQuota: { used: 6000, unit: "credits" },
          orgResourcePackage: { used: 100, unit: "credits" },
        },
      )}`,
    ].join("\n");

    const snaps = extractCreditSnapshotsFromLog(log, {
      project: "TokenArena",
      runId: "run-1",
    });

    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({
      totalUsed: 6100,
      project: "TokenArena",
      sessionId: "sess-1",
      model: "efficient",
    });
  });

  it("turns positive credit deltas into usage entries (credits in inputTokens)", () => {
    const entries = creditSnapshotsToEntries([
      {
        timestamp: new Date("2026-07-24T10:00:00.000Z"),
        totalUsed: 1000,
        project: "a",
        sessionId: "s1",
        model: "efficient",
        runId: "r1",
      },
      {
        timestamp: new Date("2026-07-24T11:00:00.000Z"),
        totalUsed: 1250,
        project: "b",
        sessionId: "s2",
        model: "kmodel",
        runId: "r2",
      },
      // quota reset — ignore negative jump
      {
        timestamp: new Date("2026-07-24T12:00:00.000Z"),
        totalUsed: 100,
        project: "c",
        sessionId: "s3",
        model: "kmodel",
        runId: "r3",
      },
      {
        timestamp: new Date("2026-07-24T13:00:00.000Z"),
        totalUsed: 150,
        project: "c",
        sessionId: "s3",
        model: "kmodel",
        runId: "r4",
      },
    ]);

    expect(entries).toHaveLength(2);
    // First positive delta: 250 credits stored in inputTokens (NOT tokens)
    expect(entries[0]).toMatchObject({
      source: "qodercli",
      model: "kmodel",
      project: "b",
      inputTokens: 250,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
    });
    expect(entries[1]).toMatchObject({
      inputTokens: 50,
      project: "c",
    });
  });

  it("carries fractional credit deltas into whole safe integers so aggregation does not drop them", () => {
    const entries = creditSnapshotsToEntries([
      {
        timestamp: new Date("2026-07-24T10:00:00.000Z"),
        totalUsed: 10.6,
        project: "a",
        sessionId: "s1",
        model: "efficient",
        runId: "r1",
      },
      // IEEE-754 drift: 12.6 - 10.6 = 1.9999999999999982 -> whole 2
      {
        timestamp: new Date("2026-07-24T10:05:00.000Z"),
        totalUsed: 12.6,
        project: "a",
        sessionId: "s1",
        model: "efficient",
        runId: "r2",
      },
      // Fractional step: +0.6 (carried)
      {
        timestamp: new Date("2026-07-24T10:10:00.000Z"),
        totalUsed: 13.2,
        project: "a",
        sessionId: "s1",
        model: "efficient",
        runId: "r3",
      },
      // Fractional step: +0.6 -> accumulated 1.2 -> emits 1, carries 0.2
      {
        timestamp: new Date("2026-07-24T10:15:00.000Z"),
        totalUsed: 13.8,
        project: "a",
        sessionId: "s1",
        model: "efficient",
        runId: "r4",
      },
      // Quota reset clears pending carry (0.2)
      {
        timestamp: new Date("2026-07-24T10:20:00.000Z"),
        totalUsed: 1.0,
        project: "a",
        sessionId: "s1",
        model: "efficient",
        runId: "r5",
      },
      // +0.85 after reset should not reach 1 using stale carry
      {
        timestamp: new Date("2026-07-24T10:25:00.000Z"),
        totalUsed: 1.85,
        project: "a",
        sessionId: "s1",
        model: "efficient",
        runId: "r6",
      },
      // +0.15 -> accumulated 1.0 -> emits 1
      {
        timestamp: new Date("2026-07-24T10:30:00.000Z"),
        totalUsed: 2.0,
        project: "a",
        sessionId: "s1",
        model: "efficient",
        runId: "r7",
      },
    ]);

    expect(entries.map((e) => e.inputTokens)).toEqual([2, 1, 1]);
    for (const entry of entries) {
      expect(Number.isSafeInteger(entry.inputTokens)).toBe(true);
    }
  });
});

describe("QoderCliParser", () => {
  it("parses credit deltas from run logs and sessions from cli transcripts", async () => {
    const root = makeTempDir("tokenarena-qoder-");
    const projectsDir = join(root, "projects");
    const logsDir = join(root, "logs");
    const runsDir = join(root, "runs");

    const sessionDir = join(projectsDir, "-Users-philfan-i-TokenArena");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "sess-cli.jsonl"),
      [
        JSON.stringify({
          type: "user",
          uuid: "u1",
          timestamp: "2026-07-24T10:00:00.000Z",
          entrypoint: "cli",
          message: { role: "user", content: "hi" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          timestamp: "2026-07-24T10:00:05.000Z",
          entrypoint: "cli",
          message: { role: "assistant", model: "efficient", content: "ok" },
        }),
      ].join("\n"),
      "utf-8",
    );

    // Two runs with quota snapshots → one credit delta of 100
    for (const [runId, used, ts] of [
      ["run-a", 1000, "2026-07-24T09:00:00.000+08:00"],
      ["run-b", 1100, "2026-07-24T10:00:00.000+08:00"],
    ] as const) {
      const runPath = join(runsDir, runId);
      mkdirSync(runPath, { recursive: true });
      writeFileSync(
        join(runPath, "manifest.json"),
        JSON.stringify({
          run_id: runId,
          cwd: "/Users/philfan/i/TokenArena",
          project_id: "-Users-philfan-i-TokenArena",
        }),
        "utf-8",
      );
      writeFileSync(
        join(runPath, "qodercli.log"),
        [
          `${ts} INFO  [session=sess-cli] session.config.loaded model="efficient"`,
          `${ts} INFO  debug.message [qoderApi] GET https://openapi.qoder.sh/api/v2/quota/usage response: ${JSON.stringify(
            {
              usageType: "credits",
              userQuota: { used, unit: "credits" },
              orgResourcePackage: { used: 0, unit: "credits" },
            },
          )}`,
        ].join("\n"),
        "utf-8",
      );
    }

    const parser = new QoderCliParser(projectsDir, logsDir, runsDir);
    const result = await parser.parse();

    // Credit delta 100 → bucket totalTokens=100 (these are credits, not tokens)
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "qodercli",
      model: "efficient",
      project: "TokenArena",
      inputTokens: 100,
      outputTokens: 0,
      totalTokens: 100,
    });

    expect(result.sessions.length).toBeGreaterThanOrEqual(1);
    const session = result.sessions.find((s) => s.project === "TokenArena");
    expect(session).toMatchObject({
      source: "qodercli",
      project: "TokenArena",
      userMessageCount: 1,
    });
  });

  it("ignores Qoder IDE (acp) sessions", async () => {
    const root = makeTempDir("tokenarena-qoder-ide-");
    const projectsDir = join(root, "projects");
    const sessionDir = join(projectsDir, "-Users-philfan-i-motif");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "ide-sess.jsonl"),
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-07-24T10:00:00.000Z",
          entrypoint: "acp",
          message: { role: "user" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-07-24T10:00:05.000Z",
          entrypoint: "acp",
          message: { role: "assistant" },
        }),
      ].join("\n"),
      "utf-8",
    );

    const parser = new QoderCliParser(
      projectsDir,
      join(root, "logs"),
      join(root, "runs"),
    );
    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
  });

  it("returns empty when no data", async () => {
    const root = makeTempDir("tokenarena-qoder-empty-");
    const parser = new QoderCliParser(
      join(root, "missing-projects"),
      join(root, "missing-logs"),
      join(root, "missing-runs"),
    );
    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
  });

  it("extracts Windows cwd leaf from manifest, flags partial on corrupt transcript/manifest, and distinguishes IDE-only projects in isInstalled()", async () => {
    const root = makeTempDir("tokenarena-qoder-edge-");
    const projectsDir = join(root, "projects");
    const runsDir = join(root, "runs");
    const ideDir = join(projectsDir, "-Users-dev-ideonly");
    mkdirSync(ideDir, { recursive: true });
    writeFileSync(
      join(ideDir, "ide.jsonl"),
      JSON.stringify({
        type: "user",
        timestamp: "2026-07-24T10:00:00.000Z",
        entrypoint: "acp",
      }),
      "utf-8",
    );

    const ideOnlyParser = new QoderCliParser(
      projectsDir,
      join(root, "missing-logs"),
      join(root, "missing-runs"),
    );
    expect(ideOnlyParser.isInstalled()).toBe(false);

    // Add CLI transcript with a corrupt line + two runs with Windows cwd and corrupt manifest
    writeFileSync(
      join(ideDir, "cli.jsonl"),
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-07-24T10:00:00.000Z",
          entrypoint: "cli",
          message: { role: "user", content: "hi" },
        }),
        "{broken",
      ].join("\n"),
      "utf-8",
    );
    expect(ideOnlyParser.isInstalled()).toBe(true);

    for (const [runId, used, ts, manifestText] of [
      [
        "run-1",
        50,
        "2026-07-24T09:00:00.000Z",
        JSON.stringify({ run_id: "run-1", cwd: "C:\\work\\WinQoder\\" }),
      ],
      [
        "run-2",
        80,
        "2026-07-24T09:05:00.000Z",
        JSON.stringify({ run_id: "run-2", cwd: "C:\\work\\WinQoder\\" }),
      ],
    ] as const) {
      const runPath = join(runsDir, runId);
      mkdirSync(runPath, { recursive: true });
      writeFileSync(join(runPath, "manifest.json"), manifestText, "utf-8");
      writeFileSync(
        join(runPath, "qodercli.log"),
        `${ts} INFO quota/usage response: ${JSON.stringify({ userQuota: { used } })}\n`,
        "utf-8",
      );
    }

    const result = await new QoderCliParser(
      projectsDir,
      join(root, "missing-logs"),
      runsDir,
    ).parse();
    expect(result.partial).toBe(true);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      project: "WinQoder",
      inputTokens: 30,
      totalTokens: 30,
    });
  });
});
