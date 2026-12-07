import { type Config, loadConfig } from "../infrastructure/config/manager";
import { formatBullet, formatHeader } from "../infrastructure/ui/format";
import {
  isInteractiveTerminal,
  promptConfirm,
} from "../infrastructure/ui/prompts";
import { runSync } from "../services/sync-service";
import { isValidLogLevel, logger } from "../utils/logger";
import { runInit } from "./init";

function applyConfiguredLogLevel(level: unknown): void {
  logger.setLevel(isValidLogLevel(level) ? level : "info");
}

export const MIN_SYNC_INTERVAL_MS = 60_000;
export const MAX_SYNC_INTERVAL_MS = 2_147_483_647;
export const DEFAULT_SYNC_INTERVAL_MS = 30 * 60_000; // 30 minutes

export function normalizeSyncInterval(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SYNC_INTERVAL_MS;
  }
  return Math.min(
    MAX_SYNC_INTERVAL_MS,
    Math.max(MIN_SYNC_INTERVAL_MS, Math.trunc(value)),
  );
}

function isAuthError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const typed = err as Error & { kind?: string };
  if (typed.kind === "auth_error" || typed.message === "UNAUTHORIZED") {
    return true;
  }
  return typed.cause instanceof Error && typed.cause.message === "UNAUTHORIZED";
}

function log(msg: string): void {
  const ts = new Date().toLocaleTimeString("en-US", { hour12: false });
  process.stdout.write(`[${ts}] ${msg}\n`);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface DaemonOptions {
  interval?: number;
  service?: boolean;
}

export function getDaemonExitCode(opts: DaemonOptions = {}): number {
  return opts.service ? 0 : 1;
}

export async function runDaemon(opts: DaemonOptions = {}): Promise<void> {
  const initialConfig = loadConfig();
  if (!initialConfig?.apiKey) {
    if (isInteractiveTerminal()) {
      logger.info(
        formatHeader(
          "尚未完成初始化",
          "启动 daemon 前需要先配置有效的 API Key。",
        ),
      );
      const shouldInit = await promptConfirm({
        message: "是否先进入初始化流程？",
        defaultValue: true,
      });
      if (shouldInit) {
        await runInit();
        return;
      }
      logger.info(formatBullet("已取消启动 daemon。", "warning"));
      return;
    }

    const message = opts.service
      ? "Not configured. Exiting service mode."
      : "Not configured. Run `tokenarena init` first.";
    logger.error(message);
    process.exit(getDaemonExitCode(opts));
  }

  applyConfiguredLogLevel(initialConfig.logLevel);

  const resolveInterval = (cfg: Config) =>
    normalizeSyncInterval(
      opts.interval ?? cfg.syncInterval ?? DEFAULT_SYNC_INTERVAL_MS,
    );

  const initialInterval = resolveInterval(initialConfig);
  const intervalMin = Math.round(initialInterval / 60000);
  const stopHint = opts.service ? "service mode" : "Ctrl+C to stop";

  log(`Daemon started (sync every ${intervalMin}m, ${stopHint})`);

  let stopping = false;
  let sleepAbortController: AbortController | null = null;

  const onSignal = (signal: NodeJS.Signals) => {
    if (stopping) {
      return;
    }
    stopping = true;
    log(`Received ${signal}. Stopping daemon...`);
    sleepAbortController?.abort();
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    while (!stopping) {
      const fresh = loadConfig();
      if (!fresh?.apiKey) {
        const message = opts.service
          ? "Configuration removed or incomplete. Exiting service mode."
          : "Configuration removed or incomplete. Exiting.";
        log(message);
        process.exit(getDaemonExitCode(opts));
      }

      applyConfiguredLogLevel(fresh.logLevel);

      try {
        await runSync(fresh, {
          quiet: true,
          source: "daemon",
          throws: true,
        });
      } catch (err) {
        if (isAuthError(err)) {
          const message = opts.service
            ? "API key invalid. Exiting service mode."
            : "API key invalid. Exiting.";
          log(message);
          process.exit(getDaemonExitCode(opts));
        }
        log(`Sync error: ${(err as Error).message}`);
      }

      if (stopping) {
        break;
      }

      const latest = loadConfig();
      if (!latest?.apiKey) {
        const message = opts.service
          ? "Configuration removed or incomplete. Exiting service mode."
          : "Configuration removed or incomplete. Exiting.";
        log(message);
        process.exit(getDaemonExitCode(opts));
      }

      const nextInterval = resolveInterval(latest);
      sleepAbortController = new AbortController();
      await sleepAbortable(nextInterval, sleepAbortController.signal);
      sleepAbortController = null;
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
