import { homedir } from "node:os";
import { join } from "node:path";
import { trimTrailingSeparators } from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import {
  extractPiProjectFromCwd,
  PiSessionParser,
  type PiSessionSource,
} from "./shared/pi-session";

const TOOL_ID = "oh-my-pi";
const TOOL_NAME = "omp";
const DEFAULT_SESSIONS_DIR = join(homedir(), ".omp", "agent", "sessions");

function getPathLeaf(value: string): string {
  const normalized = trimTrailingSeparators(value.replace(/\\/g, "/"));
  const leaf = normalized.split("/").filter(Boolean).pop();
  return leaf || "unknown";
}

function normalizeForPrefix(value: string): string {
  return trimTrailingSeparators(value.replace(/\\/g, "/"));
}

export function extractOhMyPiProjectFromCwd(cwd: string): string {
  return extractPiProjectFromCwd(cwd);
}

export function extractOhMyPiProjectFromDir(
  filePath: string,
  sessionsDir = DEFAULT_SESSIONS_DIR,
): string {
  const normalizedFilePath = normalizeForPrefix(filePath);
  const normalizedSessionsDir = normalizeForPrefix(sessionsDir);
  const prefix = `${normalizedSessionsDir}/`;

  if (!normalizedFilePath.startsWith(prefix)) {
    return "unknown";
  }

  const relativePath = normalizedFilePath.slice(prefix.length);
  const firstSegment = relativePath.split("/")[0];
  if (!firstSegment) {
    return "unknown";
  }

  try {
    const decoded = decodeURIComponent(firstSegment);
    if (decoded.includes("/") || decoded.includes("\\")) {
      return getPathLeaf(decoded);
    }
  } catch {
    // Fall back to slug parsing when the segment is not URI-encoded.
  }

  const slugParts = firstSegment.split("-").filter(Boolean);
  return slugParts.length > 0 ? slugParts[slugParts.length - 1] : "unknown";
}

export class OhMyPiParser extends PiSessionParser {
  constructor(sessionsDir = DEFAULT_SESSIONS_DIR) {
    const sources: PiSessionSource[] = [
      {
        directory: sessionsDir,
        projectFromFile: (filePath) =>
          extractOhMyPiProjectFromDir(filePath, sessionsDir),
      },
    ];
    super({ id: TOOL_ID, name: TOOL_NAME, dataDir: sessionsDir }, sources);
  }
}

registerParser(new OhMyPiParser());
