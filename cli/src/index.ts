import { createCli } from "./cli.js";
import { isMainModule } from "./infrastructure/runtime/main-module.js";
import { logger } from "./utils/logger.js";

/** Exit code conventionally used for "terminated by SIGINT". */
const EXIT_CANCELLED = 130;

export function normalizeArgv(argv: string[]): string[] {
  if (argv[2] === "--") {
    return [...argv.slice(0, 2), ...argv.slice(3)];
  }
  return [...argv];
}

export async function run(argv = process.argv) {
  const program = createCli();
  await program.parseAsync(normalizeArgv(argv));
}

export function reportFatalError(error: unknown): void {
  // @inquirer/prompts rejects with ExitPromptError when the user hits Ctrl+C.
  // That is a cancellation, not a crash, so it must not print a stack trace.
  if (error instanceof Error && error.name === "ExitPromptError") {
    process.exitCode = EXIT_CANCELLED;
    return;
  }

  logger.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
  // Stop Windows from starting a program found in the current directory before
  // PATH. libuv honors this from 1.48; `resolveCommandPath` covers older ones.
  process.env.NoDefaultCurrentDirectoryInExePath ??= "1";
  // Never `void` this: without a catch every rejecting command handler surfaces
  // as an unhandled rejection with a raw stack trace instead of CLI output.
  run().catch(reportFatalError);
}
