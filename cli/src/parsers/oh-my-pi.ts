import { homedir } from "node:os";
import { join } from "node:path";
import { trimTrailingSeparators } from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import { extractProjectLeaf } from "./shared/parsing-utils";
import {
  extractPiProjectFromCwd,
  PiSessionParser,
  type PiSessionSource,
} from "./shared/pi-session";

const TOOL_ID = "oh-my-pi";
const TOOL_NAME = "omp";
const DEFAULT_SESSIONS_DIR = join(homedir(), ".omp", "agent", "sessions");

function normalizeForPrefix(value: string): string {
  return trimTrailingSeparators(value.replace(/\\/g, "/"));
}

function hasWindowsDrivePrefix(value: string): boolean {
  return /^[A-Za-z]:(?:\/|$)/.test(value);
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

  const matchesPrefix =
    hasWindowsDrivePrefix(normalizedFilePath) &&
    hasWindowsDrivePrefix(normalizedSessionsDir)
      ? normalizedFilePath.slice(0, prefix.length).toLowerCase() ===
        prefix.toLowerCase()
      : normalizedFilePath.startsWith(prefix);
  if (!matchesPrefix) {
    return "unknown";
  }

  const segments = normalizedFilePath
    .slice(prefix.length)
    .split("/")
    .filter(Boolean);
  if (segments.length <= 1) {
    return "unknown";
  }

  const firstSegment = segments[0];

  try {
    const decoded = decodeURIComponent(firstSegment);
    if (decoded.includes("/") || decoded.includes("\\")) {
      return extractProjectLeaf(decoded);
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
