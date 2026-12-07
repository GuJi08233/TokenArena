import { format } from "node:util";

type StdoutWrite = typeof process.stdout.write;

let installed = false;
let rawStdoutWrite: StdoutWrite = process.stdout.write.bind(process.stdout);
let inFlightWrites = 0;
const flushWaiters: Array<() => void> = [];

function writeStderrLine(...args: unknown[]): void {
  process.stderr.write(`${format(...args)}\n`);
}

function resolveFlushWaitersIfIdle(): void {
  if (inFlightWrites > 0) {
    return;
  }
  while (flushWaiters.length > 0) {
    const waiter = flushWaiters.shift();
    waiter?.();
  }
}

/**
 * Redirects `process.stdout.write` and all `console.*` methods to stderr so
 * incidental library/parser output can never corrupt the worker's UTF-8 NDJSON
 * protocol on stdout.
 */
export function installWorkerStdoutGuard(): void {
  if (installed) {
    return;
  }
  installed = true;
  rawStdoutWrite = process.stdout.write.bind(process.stdout);

  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean => {
    if (typeof encodingOrCallback === "function") {
      return process.stderr.write(chunk, encodingOrCallback);
    }
    return process.stderr.write(chunk, encodingOrCallback, callback);
  }) as StdoutWrite;

  console.log = writeStderrLine;
  console.info = writeStderrLine;
  console.debug = writeStderrLine;
  console.warn = writeStderrLine;
  console.error = writeStderrLine;
}

export function writeNdjsonLine(payload: unknown): void {
  inFlightWrites += 1;
  let completed = false;
  const finish = () => {
    if (completed) {
      return;
    }
    completed = true;
    inFlightWrites = Math.max(0, inFlightWrites - 1);
    resolveFlushWaitersIfIdle();
  };

  try {
    rawStdoutWrite(`${JSON.stringify(payload)}\n`, "utf-8", finish);
  } catch (err) {
    finish();
    throw err;
  }
}

/**
 * Waits until all queued `writeNdjsonLine` callbacks have settled on the
 * underlying stdout stream before process termination.
 */
export function flushWorkerStdout(): Promise<void> {
  if (inFlightWrites === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    flushWaiters.push(resolve);
  });
}
