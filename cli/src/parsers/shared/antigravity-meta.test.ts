import { describe, expect, it } from "vitest";
import {
  computeAntigravityStepTiming,
  extractAntigravityGeneratorTiming,
  extractAntigravityStepTimestamps,
  normalizeTiming,
  projectFromWorkspaceUri,
  projectFromWorkspaceUrisJson,
  resolveSummaryProject,
} from "./antigravity-meta";
import { decodeProtobuf } from "./protobuf";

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

function message(...fields: number[][]): Uint8Array {
  return Uint8Array.from(fields.flat());
}

describe("parsers/shared/antigravity-meta", () => {
  it("extracts project names from Windows, POSIX, UNC, and extended-length workspace URIs", () => {
    expect(projectFromWorkspaceUri("file:///e%3A/github/TokenArena")).toBe(
      "TokenArena",
    );
    expect(projectFromWorkspaceUri("file:///Users/alice/dev/my-app/")).toBe(
      "my-app",
    );
    expect(projectFromWorkspaceUri("\\\\?\\E:\\github\\letcode\\")).toBe(
      "letcode",
    );
    expect(projectFromWorkspaceUri("file://server/share/repo")).toBe("repo");
    expect(projectFromWorkspaceUri("file:///C:/")).toBeNull();
    expect(projectFromWorkspaceUri("   ")).toBeNull();
  });

  it("parses workspace_uris JSON arrays and picks the first valid project", () => {
    expect(
      projectFromWorkspaceUrisJson(
        JSON.stringify(["file:///C:/", "file:///e%3A/github/TokenArena"]),
      ),
    ).toBe("TokenArena");
    expect(projectFromWorkspaceUrisJson("not-json")).toBeNull();
    expect(projectFromWorkspaceUrisJson(null)).toBeNull();
  });

  it("walks parent conversation links without infinite loops", () => {
    const summaries = new Map([
      ["root", { project: "TokenArena" }],
      ["child", { parentId: "root" }],
      ["grandchild", { parentId: "child" }],
      ["loop-a", { parentId: "loop-b" }],
      ["loop-b", { parentId: "loop-a" }],
    ]);

    expect(resolveSummaryProject("grandchild", summaries)).toBe("TokenArena");
    expect(resolveSummaryProject("orphan", summaries, "child")).toBe(
      "TokenArena",
    );
    expect(resolveSummaryProject("loop-a", summaries)).toBeNull();
  });

  it("normalizes exact and estimated timings safely", () => {
    expect(normalizeTiming(3200.4, 480.6, false)).toEqual({
      durationMs: 3200,
      ttftMs: 481,
    });
    expect(normalizeTiming(80, 10, true)).toEqual({});
    expect(normalizeTiming(80, 10, false)).toEqual({
      durationMs: 80,
      ttftMs: 10,
    });
    expect(normalizeTiming(1200, 1500, false)).toEqual({
      durationMs: 1200,
    });
    expect(normalizeTiming(2500, 300, true)).toEqual({
      durationMs: 2500,
      ttftMs: 300,
      timingEstimated: true,
    });
  });

  it("decodes CortexStepMetadata timestamps (fields 1/6/7) and computes step timing", () => {
    const began = message(
      varintField(1, 1_765_000_000),
      varintField(2, 100_000_000),
    );
    const first = message(
      varintField(1, 1_765_000_001),
      varintField(2, 500_000_000),
    );
    const ended = message(
      varintField(1, 1_765_000_006),
      varintField(2, 100_000_000),
    );
    const stepMeta = message(
      bytesField(1, began),
      bytesField(6, first),
      bytesField(7, ended),
    );

    const ts = extractAntigravityStepTimestamps(decodeProtobuf(stepMeta));
    expect(ts).toEqual({
      beganMs: 1_765_000_000_100,
      firstMs: 1_765_000_001_500,
      endedMs: 1_765_000_006_100,
    });
    expect(
      computeAntigravityStepTiming(ts.beganMs, ts.firstMs, ts.endedMs),
    ).toEqual({
      durationMs: 6000,
      ttftMs: 1400,
      timingEstimated: true,
    });
  });

  it("decodes gen_metadata first-token and streaming durations (fields 1.11 / 1.12)", () => {
    const firstToken = message(varintField(1, 1), varintField(2, 250_000_000));
    const streaming = message(varintField(1, 4), varintField(2, 750_000_000));
    const response = message(
      bytesField(11, firstToken),
      bytesField(12, streaming),
    );
    const genMeta = message(bytesField(1, response));

    expect(extractAntigravityGeneratorTiming(genMeta)).toEqual({
      durationMs: 6000,
      ttftMs: 1250,
      timingEstimated: true,
    });
  });
});
