import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";

/**
 * Tool definition for parser registration
 */
export interface ToolDefinition {
  id: string;
  name: string;
  dataDir: string;
}

/**
 * Inputs fingerprinted by the parse cache for parsers that read SQLite
 * databases (which may have live WAL/journal companion files) alongside plain
 * files.
 */
export interface ParseCacheInputs {
  files?: string[];
  sqliteDbs?: string[];
}

/**
 * Per-file / per-database incremental cache store passed by `parser-service`
 * when a tool-level cache misses (e.g. one active session changed among
 * hundreds of settled historical sessions).
 */
export interface FileParseCache {
  get<T>(key: string, fingerprint: string | null): T | undefined;
  set<T>(key: string, fingerprint: string | null, value: T): void;
  prune(activeKeys: ReadonlySet<string>): void;
  flush(): void;
}

/**
 * Parser interface - all parsers must implement this
 */
export interface IParser {
  readonly tool: ToolDefinition;
  parse(): Promise<ParseResult>;
  /**
   * Optional incremental parse entry point invoked by `runAllParsers()` on a
   * tool-level cache miss so unchanged historical files/databases can reuse
   * previously extracted intermediate records.
   */
  parseWithFileCache?(cache: FileParseCache): Promise<ParseResult>;
  isInstalled?(): boolean;
  /**
   * Every file `parse()` would read, for change detection.
   *
   * Implementing this lets the sync skip re-parsing a tool whose files have not
   * moved since the last run. The list must be exhaustive — a file that
   * `parse()` reads but this omits would let a stale result be replayed, and the
   * upload treats each tool's buckets as a full snapshot. Parsers that cannot
   * cheaply enumerate their inputs simply leave it off and are parsed every
   * time, as before.
   */
  listSourceFiles?(): string[];
  /**
   * Exhaustive WAL-aware cache inputs for SQLite-backed parsers.
   *
   * Each database path is fingerprinted together with its `-wal` and `-journal`
   * companions and SQLite/WAL file headers so uncheckpointed WAL writes
   * invalidate the cache instead of replaying stale results.
   */
  listCacheInputs?(): ParseCacheInputs | null;
}

/**
 * Raw parse result before aggregation (for backward compatibility with ref implementation)
 */
export interface RawParseResult {
  entries: TokenUsageEntry[];
  sessionEvents: SessionEvent[];
}
