import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readSqliteRows,
  readSqliteRowsReadonly,
  resetSqliteReadonlyCacheForTests,
} from "./sqlite";

const { DatabaseSync, closeProbe, close, prepare, all } = vi.hoisted(() => ({
  DatabaseSync: vi.fn(),
  closeProbe: vi.fn(),
  close: vi.fn(),
  prepare: vi.fn(),
  all: vi.fn(),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
}));
vi.mock("../utils/command", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/command")>()),
  resolveCommandPath: vi.fn((command: string) => command),
}));
const importFailure = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock("node:sqlite", () => ({
  DatabaseSync,
  // A cached module's then export rejects dynamic import without Vitest wrapping
  // a factory exception. Keep the original error code at the production boundary.
  // biome-ignore lint/suspicious/noThenProperty: Intentional thenable to reject dynamic import in the coverage worker.
  get then() {
    const error = importFailure.error;
    return error
      ? (_resolve: unknown, reject: (reason: Error) => void) => reject(error)
      : undefined;
  },
}));

const originalEmitWarning = process.emitWarning;

beforeEach(() => {
  resetSqliteReadonlyCacheForTests();
  vi.stubEnv("TOKEN_ARENA_SQLITE3", "");
  DatabaseSync.mockImplementation(function MockDatabase(
    this: unknown,
    path: string,
    options: { readOnly: boolean },
  ) {
    void this; // Keep a constructable function: production invokes it with new.
    const readOnly = options.readOnly;
    if (path === ":memory:") return { close: closeProbe };
    expect(closeProbe).toHaveBeenCalledTimes(1);
    expect(readOnly).toBe(true);
    return { close, prepare };
  });
  prepare.mockReturnValue({ all });
  all.mockReturnValue([{ value: 42 }]);
});

afterEach(() => {
  resetSqliteReadonlyCacheForTests();
  importFailure.error = null;
  expect(process.emitWarning).toBe(originalEmitWarning);
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("legacy SQLite CLI compatibility", () => {
  it("keeps the existing CLI arguments with busy timeout for callers of readSqliteRows", async () => {
    await import("node:sqlite");
    importFailure.error = Object.assign(new Error("node:sqlite unavailable"), {
      code: "ERR_UNKNOWN_BUILTIN_MODULE",
    });
    vi.mocked(execFileSync).mockReturnValue('[{"value":42}]');

    expect(await readSqliteRows("usage.db", "SELECT 42")).toEqual([
      { value: 42 },
    ]);
    expect(execFileSync).toHaveBeenCalledExactlyOnceWith(
      "sqlite3",
      ["-cmd", ".timeout 3000", "-json", "usage.db", "SELECT 42"],
      expect.any(Object),
    );
    expect(DatabaseSync).not.toHaveBeenCalled();
  });
});

describe("readSqliteRowsReadonly in-process import rejection", () => {
  it.each([
    "ERR_UNKNOWN_BUILTIN_MODULE",
    "ERR_ACCESS_DENIED",
    undefined,
  ])("handles import error code %s without opening a database", async (code) => {
    // Resolve the factory while then is undefined; subsequent imports exercise
    // Promise assimilation of the cached namespace in the coverage worker.
    await import("node:sqlite");
    const error = Object.assign(new Error("node:sqlite unavailable"), {
      code,
    });
    importFailure.error = error;
    vi.mocked(execFileSync).mockReturnValue('[{"value":42}]');

    if (code === "ERR_UNKNOWN_BUILTIN_MODULE") {
      expect(await readSqliteRowsReadonly("usage.db", "SELECT 42")).toEqual([
        { value: 42 },
      ]);
      expect(execFileSync).toHaveBeenCalledExactlyOnceWith(
        "sqlite3",
        [
          "-readonly",
          "-cmd",
          ".timeout 3000",
          "-json",
          "usage.db",
          "SELECT 42",
        ],
        expect.any(Object),
      );
    } else {
      await expect(
        readSqliteRowsReadonly("usage.db", "SELECT 42"),
      ).rejects.toBe(error);
      expect(execFileSync).not.toHaveBeenCalled();
    }
    expect(DatabaseSync).not.toHaveBeenCalled();
    expect(closeProbe).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe("readSqliteRowsReadonly capability checks", () => {
  it("memoizes the readOnly probe once per process across repeated calls", async () => {
    expect(await readSqliteRowsReadonly("usage.db", "SELECT 42")).toEqual([
      { value: 42 },
    ]);
    expect(await readSqliteRowsReadonly("other.db", "SELECT 42")).toEqual([
      { value: 42 },
    ]);
    // Probe ran only once (`:memory:`), followed by the two actual database opens.
    expect(closeProbe).toHaveBeenCalledTimes(1);
    expect(DatabaseSync).toHaveBeenCalledTimes(3);
    expect(DatabaseSync).toHaveBeenNthCalledWith(
      1,
      ":memory:",
      expect.any(Object),
    );
    expect(DatabaseSync).toHaveBeenNthCalledWith(2, "usage.db", {
      readOnly: true,
    });
    expect(DatabaseSync).toHaveBeenNthCalledWith(3, "other.db", {
      readOnly: true,
    });
  });

  it.each([
    "22.5.0",
    "22.11.0",
    "23.0.0",
    "23.1.0",
  ])("never opens the file when Node %s ignores readOnly", async (version) => {
    vi.stubGlobal("process", {
      ...process,
      versions: { ...process.versions, node: version },
    });
    DatabaseSync.mockImplementation(function OldDatabase(this: unknown) {
      void this;
      return { close: closeProbe };
    });
    vi.mocked(execFileSync).mockReturnValue('[{"value":42}]');
    expect(await readSqliteRowsReadonly("usage.db", "SELECT 42")).toEqual([
      { value: 42 },
    ]);
    expect(DatabaseSync).toHaveBeenCalledTimes(1);
    expect(DatabaseSync).toHaveBeenCalledWith(":memory:", expect.any(Object));
    expect(closeProbe).toHaveBeenCalledTimes(1);
    expect(prepare).not.toHaveBeenCalled();
    expect(execFileSync).toHaveBeenCalledExactlyOnceWith(
      "sqlite3",
      ["-readonly", "-cmd", ".timeout 3000", "-json", "usage.db", "SELECT 42"],
      expect.any(Object),
    );
  });

  it.each([
    "22.12.0",
    "23.2.0",
    "24.0.0",
  ])("uses the recognized readOnly option on Node %s", async (version) => {
    vi.stubGlobal("process", {
      ...process,
      versions: { ...process.versions, node: version },
    });
    expect(await readSqliteRowsReadonly("usage.db", "SELECT 42")).toEqual([
      { value: 42 },
    ]);
    expect(DatabaseSync).toHaveBeenCalledTimes(2);
    expect(DatabaseSync).toHaveBeenNthCalledWith(
      1,
      ":memory:",
      expect.any(Object),
    );
    expect(DatabaseSync).toHaveBeenNthCalledWith(2, "usage.db", {
      readOnly: true,
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it.each([
    "open",
    "prepare",
    "all",
  ])("propagates %s errors without CLI, writable or immutable retries", async (stage) => {
    const error = Object.assign(
      new Error("node:sqlite: unable to open database file"),
      { code: "ERR_SQLITE_ERROR" },
    );
    function fail() {
      throw error;
    }
    if (stage === "open") {
      DatabaseSync.mockImplementationOnce(function Probe(
        this: unknown,
        _path: string,
        options: { readOnly: boolean },
      ) {
        void this;
        expect(options.readOnly).toBe(false);
        return { close: closeProbe };
      }).mockImplementationOnce(fail);
    } else if (stage === "prepare") {
      prepare.mockImplementation(fail);
    } else {
      all.mockImplementation(fail);
    }
    await expect(readSqliteRowsReadonly("usage.db", "SELECT 1")).rejects.toBe(
      error,
    );
    expect(DatabaseSync).toHaveBeenCalledTimes(2);
    expect(DatabaseSync).toHaveBeenLastCalledWith("usage.db", {
      readOnly: true,
    });
    expect(closeProbe).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(stage === "open" ? 0 : 1);
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it.each([
    "open",
    "close",
  ])("fails closed if the memory probe cannot %s", async (stage) => {
    const error = new Error("probe failed");
    function fail() {
      throw error;
    }
    if (stage === "open") DatabaseSync.mockImplementation(fail);
    else closeProbe.mockImplementation(fail);
    await expect(readSqliteRowsReadonly("usage.db", "SELECT 1")).rejects.toBe(
      error,
    );
    expect(DatabaseSync).toHaveBeenCalledTimes(1);
    expect(DatabaseSync).toHaveBeenCalledWith(":memory:", expect.any(Object));
    expect(execFileSync).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });
});

// The in-process cases above prove the error code is classified correctly, but
// Vitest wraps anything a mock factory throws, so they cannot prove that a real
// loader rejection reaches production with its original `code` intact. Only a
// subprocess can exercise the genuine `import("node:sqlite")` boundary.
//
// It cannot be done with a custom `--import` loader: Node resolves built-in
// modules before consulting user hooks, so neither `resolve` nor `load` is ever
// called for `node:sqlite` (or any other builtin) and the interception silently
// never happens. The runtime flag below instead disables the built-in itself, so
// the default loader rejects the import for real — which is also the exact
// condition a Node build without `node:sqlite` produces in production.
//
// Two environment traps this case has to sidestep, both of which turned it red
// on CI before:
//
// 1. `--no-experimental-sqlite` does not exist before Node 22, and an unknown
//    flag makes Node 20 exit with "bad option" instead of running the script.
//    That is harmless here: `node:sqlite` is itself absent before Node 22, so
//    the import already rejects with ERR_UNKNOWN_BUILTIN_MODULE and the flag has
//    nothing left to disable. Pass it only where the runtime knows it.
// 2. GitHub's runners ship a working `sqlite3` CLI, so the fallback it reaches
//    runs a real query and fails on the missing database file rather than
//    reporting a missing CLI. Emptying PATH in the child makes "no sqlite3 on
//    this machine" true everywhere. The child imports its only module by
//    absolute path, so it needs no PATH of its own.
describe("readSqliteRowsReadonly import errors", () => {
  it("falls back to the CLI when the real loader rejects node:sqlite", () => {
    const script = `
        const { readSqliteRowsReadonly } = await import(${JSON.stringify(
          new URL("./sqlite.ts", import.meta.url).href,
        )});
        let result;
        try {
          result = { rows: await readSqliteRowsReadonly('usage.db', 'SELECT 42') };
        } catch (error) {
          result = { code: error.code ?? null, message: error.message };
        }
        console.log(JSON.stringify(result));
      `;
    const child = spawnSync(
      process.execPath,
      [
        ...(process.allowedNodeEnvironmentFlags.has("--no-experimental-sqlite")
          ? ["--no-experimental-sqlite"]
          : []),
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        script,
      ],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env: { ...process.env, TOKEN_ARENA_SQLITE3: "", PATH: "" },
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true,
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout);

    // Reaching the CLI reader at all proves the original code was preserved
    // through the real loader: any other code is rethrown instead (covered by
    // the in-process cases above), and the CLI itself is absent by design.
    expect(result.code).toBeNull();
    expect(result.message).toMatch(/^sqlite3 CLI not found\./);
  });
});
