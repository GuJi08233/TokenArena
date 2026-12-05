import { installWorkerStdoutGuard, writeNdjsonLine } from "./stdout-guard";

// Install stdout isolation before evaluating any parser/logger modules when
// running as the standalone worker process.
if (!process.env.VITEST) {
  installWorkerStdoutGuard();
}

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
import { runAllParsers } from "../services/parser-service";
import { ensureParsersRegistered } from "../services/register-parsers";
import { runSync, type SyncProgressEvent } from "../services/sync-service";
import { writeDesktopAnalyticsDb } from "./analytics-db";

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
  if (message === "UNAUTHORIZED" || message.includes("Invalid API key")) {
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

        const result = await runSync(config, {
          quiet: true,
          source: "desktop",
          throws: true,
          rebuild,
          onEvent: (event) => emit({ type: "event", event }),
        });

        emit({
          type: "result",
          ok: true,
          data: {
            result,
            syncState: loadSyncState(),
          },
        });
        return 0;
      }

      case "verify": {
        const raw = (await readStdin()).trim();
        let parsedInput: Partial<WorkerVerifyInput>;
        try {
          parsedInput = JSON.parse(raw) as Partial<WorkerVerifyInput>;
        } catch {
          emit({
            type: "result",
            ok: false,
            error: "Invalid verify input JSON.",
            code: "invalid_input",
          });
          return 1;
        }

        const apiKey = parsedInput.apiKey?.trim() ?? "";
        const apiUrl = parsedInput.apiUrl?.trim() || getDefaultApiUrl();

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
        const settings: ApiSettings | null = await client.fetchSettings();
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
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      writeNdjsonLine({
        type: "result",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: "fatal",
      });
      process.exit(1);
    });
}
