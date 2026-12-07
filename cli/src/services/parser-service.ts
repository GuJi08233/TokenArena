import { withRawEntriesCollector } from "../domain/aggregator";
import type {
  ParseResult,
  SessionMetadata,
  TokenBucket,
} from "../domain/types";
import { detectInstalledTools, getAllParsers } from "../parsers/registry";
import type { IParser } from "../parsers/types";
import { logger } from "../utils/logger";
import {
  type CachedRequestEntry,
  computeCompositeFingerprint,
  computeScanFingerprint,
  createFileParseCache,
  filterRetainedRawEntries,
  loadCachedParseResult,
  loadCachedRawEntries,
  saveCachedParseResult,
  saveCachedRawEntries,
  toCachedRequestEntry,
} from "./parse-cache";

export interface ParserResult {
  source: string;
  buckets: number;
  sessions: number;
  /** True when the counts were replayed from cache instead of a fresh scan. */
  cached?: boolean;
}

export interface RunAllParsersOptions {
  /** Local desktop analytics only: captures per-request entries alongside buckets. */
  captureEntries?: boolean;
}

export interface AllParsersResult {
  buckets: TokenBucket[];
  sessions: SessionMetadata[];
  parserResults: ParserResult[];
  failedSources?: string[];
  failedSourceReasons?: Record<string, string>;
  entries?: CachedRequestEntry[];
}

/**
 * 同时在跑的解析器上限。
 *
 * 异步解析器可在等待 I/O 时重叠运行。同步读取和计算仍占用同一个事件循环；
 * 限制同时运行的解析器数量，避免各工具的中间状态叠加过多。
 */
const PARSER_CONCURRENCY = 8;

type SettledParse =
  | {
      status: "ok";
      result: ParseResult;
      cached: boolean;
      entries?: CachedRequestEntry[];
    }
  | { status: "failed"; message: string };

/**
 * Parse a tool, reusing the previous result when its files have not changed.
 *
 * Only parsers that declare `listSourceFiles` take part; everything else parses
 * exactly as before. The fingerprint covers the file list with each file's mtime
 * and size, plus the CLI version and hostname, so a logic change or a machine
 * rename invalidates it too.
 */
async function parseWithCache(
  parser: IParser,
  captureEntries = false,
): Promise<SettledParse> {
  try {
    let fingerprint: string | null = null;
    if (parser.listSourceFiles) {
      const files = parser.listSourceFiles();
      fingerprint = computeScanFingerprint(files);
    } else if (parser.listCacheInputs) {
      const inputs = parser.listCacheInputs();
      fingerprint = inputs ? computeCompositeFingerprint(inputs) : null;
    }

    const cached = loadCachedParseResult(parser.tool.id, fingerprint);
    if (cached) {
      if (!captureEntries) {
        return { status: "ok", result: cached, cached: true };
      }
      const cachedEntries = loadCachedRawEntries(parser.tool.id, fingerprint);
      if (cachedEntries) {
        return {
          status: "ok",
          result: cached,
          cached: true,
          entries: cachedEntries,
        };
      }
    }

    const runParser = async (): Promise<ParseResult> => {
      if (parser.parseWithFileCache) {
        const fileCache = createFileParseCache(parser.tool.id);
        const parsed = await parser.parseWithFileCache(fileCache);
        fileCache.flush();
        return parsed;
      }
      return parser.parse();
    };

    let result: ParseResult;
    let capturedEntries: CachedRequestEntry[] | undefined;

    if (captureEntries) {
      const collected = await withRawEntriesCollector(runParser);
      result = collected.result;
      const compactEntries = filterRetainedRawEntries(
        collected.entries
          .map(toCachedRequestEntry)
          .filter((item): item is CachedRequestEntry => item !== null),
      );
      capturedEntries = compactEntries;
      saveCachedRawEntries(
        parser.tool.id,
        fingerprint,
        compactEntries,
        Boolean(result.incomplete || result.partial),
      );
    } else {
      result = await runParser();
    }

    saveCachedParseResult(parser.tool.id, fingerprint, result);

    return {
      status: "ok",
      result,
      cached: false,
      ...(capturedEntries ? { entries: capturedEntries } : {}),
    };
  } catch (err) {
    return {
      status: "failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 限制并发地映射，并保持输入顺序。
 *
 * 顺序要稳定：桶和会话的合并顺序决定上传载荷的排列，跟着完成快慢变会让同样的
 * 本地数据产生不同的载荷。
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await run(items[index]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  );

  return results;
}

/**
 * Run all registered parsers and collect results
 */
export async function runAllParsers(
  options: RunAllParsersOptions = {},
): Promise<AllParsersResult> {
  const captureEntries = Boolean(options.captureEntries);
  const allBuckets: TokenBucket[] = [];
  const allSessions: SessionMetadata[] = [];
  const allEntries: CachedRequestEntry[] = [];
  const parserResults: ParserResult[] = [];
  const failedSources = new Set<string>();
  const failedSourceReasons: Record<string, string> = {};

  const parsers = getAllParsers();
  const settled = await mapWithConcurrency<IParser, SettledParse>(
    parsers,
    PARSER_CONCURRENCY,
    (parser) => parseWithCache(parser, captureEntries),
  );

  // 收集与日志留在注册顺序上，与并发之前的输出逐字节一致。
  for (const [index, parser] of parsers.entries()) {
    const outcome = settled[index];

    if (outcome.status === "failed") {
      failedSources.add(parser.tool.id);
      failedSourceReasons[parser.tool.id] = outcome.message;
      logger.warn(`${parser.tool.id} parser failed: ${outcome.message}`);
      continue;
    }

    const { buckets, sessions, incomplete, partial, failureReason } =
      outcome.result;

    if (incomplete) {
      failedSources.add(parser.tool.id);
      failedSourceReasons[parser.tool.id] = failureReason ?? "incomplete scan";
      logger.warn(
        `${parser.tool.id} parser reported an incomplete scan; preserving its remote history.`,
      );
      // 上传的是桶的完整快照，部分结果会覆盖云端完整计数，因此整工具暂缓。
      continue;
    }

    if (partial) {
      // What was returned is exact and uploads; only a rebuild or snapshot
      // reset, which would drop the withheld part remotely, stays blocked.
      failedSources.add(parser.tool.id);
      failedSourceReasons[parser.tool.id] =
        failureReason ??
        "partial scan (unverified or malformed records withheld)";
      logger.warn(
        `${parser.tool.id} parser withheld usage it could not verify; uploading the rest and preserving its remote history.`,
      );
    }

    for (const bucket of buckets) {
      allBuckets.push(bucket);
    }
    for (const session of sessions) {
      allSessions.push(session);
    }
    if (captureEntries && outcome.entries) {
      for (const entry of outcome.entries) {
        allEntries.push(entry);
      }
    }

    if (buckets.length > 0 || sessions.length > 0) {
      parserResults.push({
        source: parser.tool.id,
        buckets: buckets.length,
        sessions: sessions.length,
        ...(outcome.cached ? { cached: true } : {}),
      });
    }
  }

  return {
    buckets: allBuckets,
    sessions: allSessions,
    parserResults,
    failedSources: Array.from(failedSources),
    ...(Object.keys(failedSourceReasons).length > 0
      ? { failedSourceReasons }
      : {}),
    ...(captureEntries ? { entries: allEntries } : {}),
  };
}

/**
 * Get list of detected tools for status display
 */
export function getDetectedTools() {
  return detectInstalledTools();
}
