import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { registerParser } from "./registry";
import {
  findDirectJsonlFiles,
  PiSessionParser,
  type PiSessionSource,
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

export function getRaftSessionDirs(slockHome = getRaftSlockHome()): string[] {
  const agentsDir = join(slockHome, "agents");
  if (!existsSync(agentsDir)) return [];

  try {
    return readdirSync(agentsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .sort((left, right) => left.name.localeCompare(right.name))
      .flatMap((entry) =>
        SESSION_DIR_NAMES.map((name) => join(agentsDir, entry.name, name)),
      );
  } catch {
    return [];
  }
}

function getSources(slockHome: string): PiSessionSource[] {
  return getRaftSessionDirs(slockHome).map((directory) => ({
    directory,
    findFiles: findDirectJsonlFiles,
  }));
}

export class RaftParser extends PiSessionParser {
  constructor(slockHome = getRaftSlockHome()) {
    super({ id: TOOL_ID, name: TOOL_NAME, dataDir: slockHome }, () =>
      getSources(slockHome),
    );
  }
}

registerParser(new RaftParser());
