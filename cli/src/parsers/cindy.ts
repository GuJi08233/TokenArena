import { homedir } from "node:os";
import { join } from "node:path";
import { registerParser } from "./registry";
import {
  findDirectJsonlFiles,
  PiSessionParser,
  type PiSessionSource,
} from "./shared/pi-session";

const TOOL_ID = "cindy";
const TOOL_NAME = "Cindy";
const CINDY_DIR_NAMES = ["Cindy", "CindyGlobal"];

export function getCindyConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin") {
    return join(homedir(), "Library", "Application Support");
  }
  if (platform === "win32") {
    return env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
  }

  return env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
}

export function getCindySessionDirs(configDir = getCindyConfigDir()): string[] {
  return CINDY_DIR_NAMES.map((name) =>
    join(configDir, name, "pi-agent-home", "sessions"),
  );
}

function getSources(configDir: string): PiSessionSource[] {
  return getCindySessionDirs(configDir).map((directory) => ({
    directory,
    findFiles: findDirectJsonlFiles,
  }));
}

export class CindyParser extends PiSessionParser {
  constructor(configDir = getCindyConfigDir()) {
    super(
      { id: TOOL_ID, name: TOOL_NAME, dataDir: configDir },
      getSources(configDir),
    );
  }
}

registerParser(new CindyParser());
