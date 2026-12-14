import "./install-stdout-guard";

import type { ApiSettings } from "../domain/types";
import { ApiClient } from "../infrastructure/api/client";
import { getInsecureApiUrlReason } from "../infrastructure/api/url-policy";
import {
  getDefaultApiUrl,
  loadConfig,
  validateApiKey,
} from "../infrastructure/config/manager";
import { isMainModule } from "../infrastructure/runtime/main-module";
import { loadSyncState } from "../infrastructure/runtime/state";
import { detectInstalledTools, getAllTools } from "../parsers/registry";
import {
  type AllParsersResult,
  runAllParsers,
} from "../services/parser-service";
import { ensureParsersRegistered } from "../services/register-parsers";
import {
  runSync,
  type SyncProgressEvent,
  type SyncResult,
} from "../services/sync-service";
import {
  type DesktopAnalyticsWriteSummary,
  writeDesktopAnalyticsDb,
} from "./analytics-db";
import { flushWorkerStdout, writeNdjsonLine } from "./stdout-guard";

export type WorkerResponse =
  | { type: "event"; event: SyncProgressEvent }
  | { type: "result"; ok: true; data: unknown }
  | { type: "result"; ok: false; error: string; code?: string };

export interface WorkerVerifyInput {
  apiKey: string;
  apiUrl?: string;
}

function readStdinUtf8(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    process.stdin.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf-8"));
    });
    process.stdin.on("error", (err) => reject(err));
  });
}

function classifyErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const causeMessage =
    error instanceof Error && error.cause instanceof Error
      ? error.cause.message
      : "";
  if (
    message === "UNAUTHORIZED" ||
    causeMessage === "UNAUTHORIZED" ||
    message.includes("Invalid API key")
  ) {
    return "auth_error";
  }
  if (message.includes("Not configured")) {
    return "not_configured";
  }
  return "error";
}

export async function runWorkerCommand(
  args: string[],
  options: {
    emit?: (line: WorkerResponse) => void;
    readStdin?: () => Promise<string>;
  } = {},
): Promise<number> {
  const emit = options.emit ?? writeNdjsonLine;
  const readStdin = options.readStdin ?? readStdinUtf8;
  const command = args[0];

  try {
    switch (command) {
      case "tools": {
        ensureParsersRegistered();
        const detected = detectInstalledTools();
        const detectedIds = new Set(detected.map((tool) => tool.id));
        const allTools = getAllTools().map((tool) => ({
          id: tool.id,
          name: tool.name,
          detected: detectedIds.has(tool.id),
        }));
        emit({
          type: "result",
          ok: true,
          data: { tools: allTools },
        });
        return 0;
      }

      case "scan": {
        ensureParsersRegistered();
        const detectedIds = detectInstalledTools().map((tool) => tool.id);
        const parsed = await runAllParsers({ captureEntries: true });
        const summary = await writeDesktopAnalyticsDb({
          buckets: parsed.buckets,
          sessions: parsed.sessions,
          entries: parsed.entries ?? [],
          tools: getAllTools(),
          detectedToolIds: detectedIds,
          parserResults: parsed.parserResults,
          failedSources: parsed.failedSources ?? [],
        });
        emit({ type: "result", ok: true, data: summary });
        return 0;
      }

      case "sync": {
        ensureParsersRegistered();
        const rebuild = args.includes("--rebuild");
        const config = loadConfig();
        if (!config?.apiKey) {
          emit({
            type: "result",
            ok: false,
            error: "Not configured. Save a valid API key before syncing.",
            code: "not_configured",
          });
          return 1;
        }

        let parsedForAnalytics: AllParsersResult | null = null;
        let analytics: DesktopAnalyticsWriteSummary | null = null;

        const persistAnalytics = async () => {
          if (!parsedForAnalytics || analytics) {
            return;
          }
          try {
            const detectedIds = detectInstalledTools().map((tool) => tool.id);
            analytics = await writeDesktopAnalyticsDb({
              buckets: parsedForAnalytics.buckets,
              sessions: parsedForAnalytics.sessions,
              entries: parsedForAnalytics.entries ?? [],
              tools: getAllTools(),
              detectedToolIds: detectedIds,
              parserResults: parsedForAnalytics.parserResults,
              failedSources: parsedForAnalytics.failedSources ?? [],
            });
          } catch {
            // Never let a local analytics DB write error mask sync outcome.
          }
        };

        let result: SyncResult;
        try {
          result = await runSync(config, {
            quiet: true,
            source: "desktop",
            throws: true,
            rebuild,
            captureEntries: true,
            onParsed: (parsed) => {
              parsedForAnalytics = parsed;
            },
            onEvent: (event) => emit({ type: "event", event }),
          });
        } finally {
          await persistAnalytics();
        }

        emit({
          type: "result",
          ok: true,
          data: {
            result,
            syncState: loadSyncState(),
            ...(analytics ? { analytics } : {}),
          },
        });
        return 0;
      }

      case "verify": {
        const raw = (await readStdin()).trim();
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(raw);
        } catch {
          emit({
            type: "result",
            ok: false,
            error: "Invalid verify input JSON.",
            code: "invalid_input",
          });
          return 1;
        }

        if (
          !parsedJson ||
          typeof parsedJson !== "object" ||
          Array.isArray(parsedJson)
        ) {
          emit({
            type: "result",
            ok: false,
            error: "Verify input JSON must be an object.",
            code: "invalid_input",
          });
          return 1;
        }

        const parsedInput = parsedJson as Record<string, unknown>;
        if (
          (parsedInput.apiKey !== undefined &&
            typeof parsedInput.apiKey !== "string") ||
          (parsedInput.apiUrl !== undefined &&
            typeof parsedInput.apiUrl !== "string")
        ) {
          emit({
            type: "result",
            ok: false,
            error: "Verify input fields apiKey and apiUrl must be strings.",
            code: "invalid_input",
          });
          return 1;
        }

        const apiKey =
          typeof parsedInput.apiKey === "string"
            ? parsedInput.apiKey.trim()
            : "";
        const apiUrl =
          typeof parsedInput.apiUrl === "string" && parsedInput.apiUrl.trim()
            ? parsedInput.apiUrl.trim()
            : getDefaultApiUrl();

        if (!validateApiKey(apiKey)) {
          emit({
            type: "result",
            ok: false,
            error: "API key must start with ta_.",
            code: "invalid_key",
          });
          return 1;
        }

        const insecureReason = getInsecureApiUrlReason(apiUrl);
        if (insecureReason) {
          emit({
            type: "result",
            ok: false,
            error: insecureReason,
            code: "insecure_url",
          });
          return 1;
        }

        const client = new ApiClient(apiUrl, apiKey);
        let settings: ApiSettings | null;
        try {
          settings = await client.fetchSettings();
        } catch (err) {
          if (err instanceof Error && err.message === "UNAUTHORIZED") {
            throw err;
          }
          emit({
            type: "result",
            ok: false,
            error:
              err instanceof Error
                ? err.message
                : "Could not reach server or invalid response.",
            code: "unreachable",
          });
          return 1;
        }

        if (!settings) {
          emit({
            type: "result",
            ok: false,
            error: "Could not reach server or invalid response.",
            code: "unreachable",
          });
          return 1;
        }

        emit({
          type: "result",
          ok: true,
          data: { valid: true, settings },
        });
        return 0;
      }

      default: {
        emit({
          type: "result",
          ok: false,
          error: `Unknown worker command: ${command ?? "(none)"}`,
          code: "unknown_command",
        });
        return 1;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emit({
      type: "result",
      ok: false,
      error: message,
      code: classifyErrorCode(error),
    });
    return 1;
  }
}

const isEntrypoint =
  !process.env.VITEST &&
  ((import.meta as { main?: boolean }).main === true ||
    isMainModule(import.meta.url));

if (isEntrypoint) {
  runWorkerCommand(process.argv.slice(2))
    .then(async (code) => {
      process.exitCode = code;
      await flushWorkerStdout();
      process.exit(code);
    })
    .catch(async (err) => {
      writeNdjsonLine({
        type: "result",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: "fatal",
      });
      process.exitCode = 1;
      await flushWorkerStdout();
      process.exit(1);
    });
}
