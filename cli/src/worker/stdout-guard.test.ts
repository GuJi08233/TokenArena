import { afterEach, describe, expect, it, vi } from "vitest";

describe("worker/stdout-guard", () => {
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const originalConsole = {
    log: console.log,
    info: console.info,
    debug: console.debug,
    warn: console.warn,
    error: console.error,
  };

  afterEach(() => {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    console.log = originalConsole.log;
    console.info = originalConsole.info;
    console.debug = originalConsole.debug;
    console.warn = originalConsole.warn;
    console.error = originalConsole.error;
    vi.resetModules();
  });

  it("redirects stdout and console output to stderr while keeping writeNdjsonLine on raw stdout", async () => {
    const rawStdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    process.stdout.write = ((
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ) => {
      rawStdoutChunks.push(String(chunk));
      const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
      callback?.(null);
      return true;
    }) as typeof process.stdout.write;

    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    const { installWorkerStdoutGuard, writeNdjsonLine, flushWorkerStdout } =
      await import("./stdout-guard");

    installWorkerStdoutGuard();
    // Second call must be a no-op (does not re-capture the redirected write).
    installWorkerStdoutGuard();

    process.stdout.write("incidental stdout\n");
    console.log("incidental log", 42);
    console.warn("incidental warn");
    writeNdjsonLine({ type: "result", ok: true, data: { count: 1 } });
    await flushWorkerStdout();

    expect(rawStdoutChunks).toEqual([
      '{"type":"result","ok":true,"data":{"count":1}}\n',
    ]);
    expect(stderrChunks.join("")).toContain("incidental stdout");
    expect(stderrChunks.join("")).toContain("incidental log 42");
    expect(stderrChunks.join("")).toContain("incidental warn");
  });

  it("waits for pending async stdout write callbacks in flushWorkerStdout", async () => {
    const pendingWrites: Array<() => void> = [];
    process.stdout.write = ((
      _chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ) => {
      const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
      pendingWrites.push(() => callback?.(null));
      return false;
    }) as typeof process.stdout.write;

    const { installWorkerStdoutGuard, writeNdjsonLine, flushWorkerStdout } =
      await import("./stdout-guard");
    installWorkerStdoutGuard();

    writeNdjsonLine({ type: "result", ok: true });
    let flushed = false;
    const flushPromise = flushWorkerStdout().then(() => {
      flushed = true;
    });

    await Promise.resolve();
    expect(flushed).toBe(false);
    expect(pendingWrites).toHaveLength(1);

    pendingWrites[0]?.();
    await flushPromise;
    expect(flushed).toBe(true);
  });
});
