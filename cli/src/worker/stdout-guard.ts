import { format } from "node:util";

type StdoutWrite = typeof process.stdout.write;

let installed = false;
let rawStdoutWrite: StdoutWrite = process.stdout.write.bind(process.stdout);

function writeStderrLine(...args: unknown[]): void {
  process.stderr.write(`${format(...args)}\n`);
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
  rawStdoutWrite(`${JSON.stringify(payload)}\n`, "utf-8");
}
