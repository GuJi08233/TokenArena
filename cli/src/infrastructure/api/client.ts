import type { IncomingMessage } from "node:http";
import { URL } from "node:url";
import type {
  ApiSettings,
  DeviceMetadata,
  IngestResponse,
  UploadSessionMetadata,
  UploadTokenBucket,
} from "../../domain/types";
import { logger } from "../../utils/logger";
import { trimTrailingSeparators } from "../fs/utils";
import { getInsecureApiUrlReason } from "./url-policy";

type HttpTransport = typeof import("node:http") | typeof import("node:https");

let httpTransportPromise: Promise<typeof import("node:http")> | null = null;
let httpsTransportPromise: Promise<typeof import("node:https")> | null = null;

/**
 * Load `node:http` / `node:https` on demand so offline commands (`--version`,
 * `--help`, `status`, `config`) do not pay the ~30 ms HTTP/TLS startup cost.
 */
function loadTransport(protocol: string): Promise<HttpTransport> {
  if (protocol === "https:") {
    if (!httpsTransportPromise) {
      httpsTransportPromise = import("node:https").then((mod) => mod.default);
    }
    return httpsTransportPromise;
  }
  if (!httpTransportPromise) {
    httpTransportPromise = import("node:http").then((mod) => mod.default);
  }
  return httpTransportPromise;
}

const MAX_RETRIES = 3;
const FETCH_SETTINGS_MAX_ATTEMPTS = 2;
const INITIAL_DELAY = 1000;
const MAX_RETRY_AFTER_MS = 65_000;
const TIMEOUT_MS = 60_000;
/** A real response is a few hundred bytes; stop reading anything far beyond. */
const MAX_RESPONSE_BYTES = 1024 * 1024;
/** How much of an error response is kept for messages and `status.json`. */
const MAX_ERROR_TEXT_LENGTH = 500;

/** OSC strings, CSI sequences and two-byte escapes, parameters included. */
const ESCAPE_SEQUENCE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
  /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/g;

/**
 * Make server-provided text safe to print and store.
 *
 * Error responses were echoed into messages verbatim, so a hostile or
 * compromised server could send terminal escape sequences (retitle the
 * window, write the clipboard, clear the screen) that the CLI printed, saved
 * in `status.json`, and printed again with `status`.
 */
export function sanitizeServerText(
  text: string,
  maxLength = MAX_ERROR_TEXT_LENGTH,
): string {
  // Whole sequences first, so their parameters do not survive as text.
  const printable = text
    .replace(ESCAPE_SEQUENCE, "")
    .replace(CONTROL_CHARACTERS, " ")
    .trim();

  return printable.length > maxLength
    ? `${printable.slice(0, maxLength)}…`
    : printable;
}

/**
 * Collect a response body, failing once it passes `MAX_RESPONSE_BYTES`
 * instead of buffering whatever the server sends, and failing promptly on
 * stream errors or truncated closes so callers never hang.
 */
function collectBody(
  res: IncomingMessage,
  onDone: (data: string) => void,
  onTooLarge: () => void,
  onError: (err: Error) => void,
) {
  const chunks: Buffer[] = [];
  let size = 0;
  let ended = false;
  let settled = false;

  const settle = (fn: () => void) => {
    if (settled) return;
    settled = true;
    fn();
  };

  res.on("data", (chunk: Buffer) => {
    if (settled) return;
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) {
      settle(() => {
        res.destroy();
        onTooLarge();
      });
      return;
    }
    chunks.push(chunk);
  });
  res.on("end", () => {
    ended = true;
    if (size <= MAX_RESPONSE_BYTES) {
      settle(() => onDone(Buffer.concat(chunks).toString("utf-8")));
    }
  });
  res.on("error", (err) => {
    settle(() => onError(err));
  });
  res.on("close", () => {
    if (!ended && !res.complete) {
      settle(() => onError(new Error("Response stream closed prematurely")));
    }
  });
}

/** A request refused before anything was sent; retrying cannot help. */
class InsecureApiUrlError extends Error {}

/** An unrecoverable protocol/payload error that should not be retried. */
class NonRetryableApiError extends Error {}

interface HttpStatusError extends Error {
  statusCode?: number;
  retryAfterMs?: number;
}

export function parseRetryAfterMs(
  header: string | string[] | undefined,
  now = Date.now(),
): number | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000));
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsedDate - now));
  }

  return undefined;
}

function httpError(
  statusCode: number | undefined,
  data: string,
  retryAfterHeader?: string | string[],
): HttpStatusError {
  const err = new Error(
    `HTTP ${statusCode}: ${sanitizeServerText(data)}`,
  ) as HttpStatusError;
  err.statusCode = statusCode;
  if (statusCode === 429 || statusCode === 503) {
    err.retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  }
  return err;
}

function isRetryableApiError(err: unknown): boolean {
  if (
    err instanceof InsecureApiUrlError ||
    err instanceof NonRetryableApiError
  ) {
    return false;
  }

  const httpErr = err as HttpStatusError;
  if (httpErr.message === "UNAUTHORIZED") {
    return false;
  }

  if (typeof httpErr.statusCode === "number") {
    return (
      httpErr.statusCode === 429 ||
      httpErr.statusCode === 408 ||
      httpErr.statusCode >= 500
    );
  }

  return true;
}

function computeRetryDelayMs(
  attempt: number,
  err: unknown,
  baseDelayMs: number,
): number {
  const httpErr = err as HttpStatusError;
  if (
    (httpErr.statusCode === 429 || httpErr.statusCode === 503) &&
    httpErr.retryAfterMs !== undefined
  ) {
    const base = Math.min(MAX_RETRY_AFTER_MS, httpErr.retryAfterMs);
    const jitter =
      base > 0
        ? Math.floor(Math.random() * Math.min(1000, Math.max(50, base * 0.1)))
        : 0;
    return base + jitter;
  }

  const base = Math.min(MAX_RETRY_AFTER_MS, baseDelayMs * 2 ** attempt);
  const jitter =
    base > 0 ? Math.floor(Math.random() * Math.min(500, base * 0.25)) : 0;
  return base + jitter;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  if (ms <= 0) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface IngestOptions {
  /** Defer the full achievement scan for intermediate upload batches. */
  syncAchievements?: boolean;
}

export interface ApiClientOptions {
  retryDelayMs?: number;
}

function buildIngestPayload(
  device: DeviceMetadata,
  buckets: UploadTokenBucket[],
  sessions?: UploadSessionMetadata[],
  options?: IngestOptions,
) {
  return {
    schemaVersion: 2 as const,
    device,
    buckets,
    sessions: sessions ?? [],
    ...(options?.syncAchievements === undefined
      ? {}
      : { syncAchievements: options.syncAchievements }),
  };
}

export function getIngestPayloadSize(
  device: DeviceMetadata,
  buckets: UploadTokenBucket[],
  sessions?: UploadSessionMetadata[],
  options?: IngestOptions,
): number {
  return Buffer.byteLength(
    JSON.stringify(buildIngestPayload(device, buckets, sessions, options)),
  );
}

export class ApiClient {
  private readonly retryDelayMs: number;

  constructor(
    private apiUrl: string,
    private apiKey: string,
    options?: ApiClientOptions,
  ) {
    this.retryDelayMs = options?.retryDelayMs ?? INITIAL_DELAY;
  }

  /** Endpoint URL, refusing one the key must not be sent to and preserving subpaths. */
  private endpoint(path: string): URL {
    const reason = getInsecureApiUrlReason(this.apiUrl);
    if (reason) {
      throw new InsecureApiUrlError(reason);
    }

    const base = new URL(this.apiUrl);
    const basePath = trimTrailingSeparators(base.pathname, "/");
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    base.pathname = `${basePath}${normalizedPath}`;
    return base;
  }

  private async runWithRetry<T>(
    operation: () => Promise<T>,
    maxAttempts = MAX_RETRIES,
  ): Promise<T> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await operation();
      } catch (err) {
        lastError = err as Error;
        if (!isRetryableApiError(err)) {
          throw err;
        }
        if (attempt < maxAttempts - 1) {
          const delay = computeRetryDelayMs(attempt, err, this.retryDelayMs);
          await sleepWithAbort(delay);
        }
      }
    }
    throw lastError;
  }

  /**
   * Ingest buckets and sessions to server
   */
  async ingest(
    device: DeviceMetadata,
    buckets: UploadTokenBucket[],
    sessions?: UploadSessionMetadata[],
    onProgress?: (sent: number, total: number) => void,
    options?: IngestOptions,
  ): Promise<{ ingested?: number; sessions?: number }> {
    return this.runWithRetry(() =>
      this.sendIngest(device, buckets, sessions, onProgress, options),
    );
  }

  private async sendIngest(
    device: DeviceMetadata,
    buckets: UploadTokenBucket[],
    sessions?: UploadSessionMetadata[],
    onProgress?: (sent: number, total: number) => void,
    options?: IngestOptions,
  ): Promise<{ ingested?: number; sessions?: number }> {
    const url = this.endpoint("/api/usage/ingest");
    const mod = await loadTransport(url.protocol);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finishResolve = (value: {
        ingested?: number;
        sessions?: number;
      }) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      const body = Buffer.from(
        JSON.stringify(buildIngestPayload(device, buckets, sessions, options)),
      );
      const totalBytes = body.length;

      const req = mod.request(
        url,
        {
          method: "POST",
          timeout: TIMEOUT_MS,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Length": totalBytes,
          },
        },
        (res) => {
          collectBody(
            res,
            (data) => {
              if (res.statusCode === 401) {
                finishReject(new Error("UNAUTHORIZED"));
                return;
              }
              if (
                !res.statusCode ||
                res.statusCode < 200 ||
                res.statusCode >= 300
              ) {
                finishReject(
                  httpError(res.statusCode, data, res.headers["retry-after"]),
                );
                return;
              }
              try {
                const response = JSON.parse(data) as IngestResponse;
                finishResolve({
                  ingested: response.bucketCount ?? response.ingested,
                  sessions: response.sessionCount ?? response.sessions,
                });
              } catch {
                finishReject(
                  new NonRetryableApiError(
                    `Invalid JSON response: ${sanitizeServerText(data)}`,
                  ),
                );
              }
            },
            () => finishReject(new NonRetryableApiError("Response too large")),
            (err) => finishReject(err),
          );
        },
      );

      req.on("error", (err) => finishReject(err));
      req.on("timeout", () => {
        req.destroy();
        finishReject(new Error("Request timed out (60s)"));
      });

      // Write body in chunks to report upload progress
      const CHUNK = 16 * 1024;
      let sent = 0;

      const writeNext = () => {
        if (req.destroyed || req.writableEnded) {
          return;
        }
        let ok = true;
        while (ok && sent < totalBytes) {
          if (req.destroyed) {
            return;
          }
          const slice = body.subarray(sent, sent + CHUNK);
          sent += slice.length;
          if (onProgress) onProgress(sent, totalBytes);
          ok = req.write(slice);
        }
        if (req.destroyed) {
          return;
        }
        if (sent < totalBytes) {
          req.once("drain", writeNext);
        } else {
          req.end();
        }
      };

      writeNext();
    });
  }

  /**
   * Fetch user settings from server.
   * Returns `null` when aborted by `signal`; propagates HTTP/network/schema errors
   * after retrying transient failures once.
   */
  async fetchSettings(signal?: AbortSignal): Promise<ApiSettings | null> {
    const url = this.endpoint("/api/usage/settings");
    if (signal?.aborted) {
      return null;
    }

    let lastError: Error | undefined;
    for (let attempt = 0; attempt < FETCH_SETTINGS_MAX_ATTEMPTS; attempt++) {
      if (signal?.aborted) {
        return null;
      }
      try {
        return await this.sendFetchSettings(url, signal);
      } catch (err) {
        lastError = err as Error;
        if (signal?.aborted) {
          return null;
        }
        if (!isRetryableApiError(err)) {
          if (lastError.message !== "UNAUTHORIZED") {
            logger.debug(`fetchSettings failed: ${lastError.message}`);
          }
          throw err;
        }
        if (attempt < FETCH_SETTINGS_MAX_ATTEMPTS - 1) {
          const delay = computeRetryDelayMs(attempt, err, this.retryDelayMs);
          const continued = await sleepWithAbort(delay, signal);
          if (!continued) {
            return null;
          }
        }
      }
    }

    if (lastError) {
      logger.debug(`fetchSettings failed after retry: ${lastError.message}`);
      throw lastError;
    }
    return null;
  }

  private async sendFetchSettings(
    url: URL,
    signal?: AbortSignal,
  ): Promise<ApiSettings | null> {
    const mod = await loadTransport(url.protocol);
    if (signal?.aborted) {
      return null;
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let req: ReturnType<typeof mod.request> | null = null;

      const cleanup = () => {
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const finishResolve = (value: ApiSettings | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = () => {
        req?.destroy();
        finishResolve(null);
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      req = mod.request(
        url,
        {
          method: "GET",
          timeout: 10_000,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
          },
        },
        (res) => {
          collectBody(
            res,
            (data) => {
              if (res.statusCode === 401) {
                finishReject(new Error("UNAUTHORIZED"));
                return;
              }
              if (
                !res.statusCode ||
                res.statusCode < 200 ||
                res.statusCode >= 300
              ) {
                finishReject(
                  httpError(res.statusCode, data, res.headers["retry-after"]),
                );
                return;
              }
              try {
                const settings = JSON.parse(data) as ApiSettings;
                if (
                  settings.schemaVersion !== 2 ||
                  !settings.projectMode ||
                  !settings.projectHashSalt ||
                  !settings.timezone
                ) {
                  finishReject(
                    new NonRetryableApiError("Invalid usage settings response"),
                  );
                  return;
                }

                finishResolve(settings);
              } catch {
                finishReject(
                  new NonRetryableApiError(
                    `Invalid JSON response: ${sanitizeServerText(data)}`,
                  ),
                );
              }
            },
            () => finishReject(new NonRetryableApiError("Response too large")),
            (err) => finishReject(err),
          );
        },
      );

      req.on("error", (err) => finishReject(err));
      req.on("timeout", () => {
        req?.destroy();
        finishReject(new Error("Settings request timed out (10s)"));
      });
      req.end();
    });
  }

  async deleteDeviceData(deviceId: string): Promise<{
    deletedBuckets: number;
    deletedSessions: number;
  }> {
    return this.runWithRetry(() => this.sendDeleteDeviceData(deviceId));
  }

  private async sendDeleteDeviceData(deviceId: string): Promise<{
    deletedBuckets: number;
    deletedSessions: number;
  }> {
    const url = this.endpoint("/api/usage/ingest");
    url.searchParams.set("deviceId", deviceId);
    const mod = await loadTransport(url.protocol);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finishResolve = (value: {
        deletedBuckets: number;
        deletedSessions: number;
      }) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      const req = mod.request(
        url,
        {
          method: "DELETE",
          timeout: TIMEOUT_MS,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
          },
        },
        (res) => {
          collectBody(
            res,
            (data) => {
              if (res.statusCode === 401) {
                finishReject(new Error("UNAUTHORIZED"));
                return;
              }
              if (
                !res.statusCode ||
                res.statusCode < 200 ||
                res.statusCode >= 300
              ) {
                finishReject(
                  httpError(res.statusCode, data, res.headers["retry-after"]),
                );
                return;
              }
              try {
                finishResolve(JSON.parse(data));
              } catch {
                finishReject(
                  new NonRetryableApiError(
                    `Invalid JSON response: ${sanitizeServerText(data)}`,
                  ),
                );
              }
            },
            () => finishReject(new NonRetryableApiError("Response too large")),
            (err) => finishReject(err),
          );
        },
      );

      req.on("error", (err) => finishReject(err));
      req.on("timeout", () => {
        req.destroy();
        finishReject(new Error("Request timed out (60s)"));
      });
      req.end();
    });
  }
}
