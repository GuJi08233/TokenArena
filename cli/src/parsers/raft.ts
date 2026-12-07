import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ParseResult } from "../domain/types";
import { registerParser } from "./registry";
import {
  findDirectJsonlFiles,
  PiSessionParser,
  type PiSessionSource,
  parsePiSessions,
} from "./shared/pi-session";

const TOOL_ID = "raft";
const TOOL_NAME = "Raft";
const SESSION_DIR_NAMES = [".pi-sessions", ".builtin-sessions"];

export function getRaftSlockHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SLOCK_HOME?.trim();
  if (configured) {
    if (configured === "~") return homedir();
    if (configured.startsWith("~/") || configured.startsWith("~\\")) {
      return join(homedir(), configured.slice(2));
    }
    return configured;
  }

  return join(homedir(), ".slock");
}

function scanRaftSessionDirs(slockHome: string): {
  dirs: string[];
  partial: boolean;
} {
  const agentsDir = join(slockHome, "agents");
  if (!existsSync(agentsDir)) return { dirs: [], partial: false };

  try {
    const dirs = readdirSync(agentsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .sort((left, right) => left.name.localeCompare(right.name))
      .flatMap((entry) =>
        SESSION_DIR_NAMES.map((name) => join(agentsDir, entry.name, name)),
      );
    return { dirs, partial: false };
  } catch {
    return { dirs: [], partial: true };
  }
}

export function getRaftSessionDirs(slockHome = getRaftSlockHome()): string[] {
  return scanRaftSessionDirs(slockHome).dirs;
}

function getSources(slockHome: string): PiSessionSource[] {
  return getRaftSessionDirs(slockHome).map((directory) => ({
    directory,
    findFiles: findDirectJsonlFiles,
  }));
}

export class RaftParser extends PiSessionParser {
  private readonly slockHome: string;

  constructor(slockHome = getRaftSlockHome()) {
    super({ id: TOOL_ID, name: TOOL_NAME, dataDir: slockHome }, () =>
      getSources(slockHome),
    );
    this.slockHome = slockHome;
  }

  override async parse(): Promise<ParseResult> {
    const { dirs, partial: agentsScanPartial } = scanRaftSessionDirs(
      this.slockHome,
    );
    let sessionDirPartial = false;
    const sources: PiSessionSource[] = dirs.map((directory) => ({
      directory,
      findFiles: (dir) => {
        if (!existsSync(dir)) return [];
        try {
          return readdirSync(dir, { withFileTypes: true })
            .filter((entry) => {
              if (!entry.name.endsWith(".jsonl")) return false;
              if (entry.isFile()) return true;
              if (entry.isSymbolicLink()) {
                try {
                  return statSync(join(dir, entry.name)).isFile();
                } catch {
                  return false;
                }
              }
              return false;
            })
            .map((entry) => join(dir, entry.name))
            .sort();
        } catch {
          sessionDirPartial = true;
          return [];
        }
      },
    }));

    const result = parsePiSessions(TOOL_ID, sources);
    if (agentsScanPartial || sessionDirPartial) {
      return { ...result, partial: true };
    }
    return result;
  }
}

registerParser(new RaftParser());
