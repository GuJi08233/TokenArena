import { homedir } from "node:os";
import { join } from "node:path";
import { registerParser } from "./registry";
import {
  BuddySessionParser,
  resolveBuddyProjectsDir,
} from "./shared/buddy-session";

import { getWorkBuddyProjectsDir } from "./workbuddy";

const DEFAULT_CONFIG_DIR = join(homedir(), ".codebuddy");

export function getCodeBuddyProjectsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveBuddyProjectsDir(env.CODEBUDDY_CONFIG_DIR, DEFAULT_CONFIG_DIR);
}

export class CodeBuddyParser extends BuddySessionParser {
  constructor(
    projectsDir = getCodeBuddyProjectsDir(),
    excludedProjectsDirs: () => string[] = () => [getWorkBuddyProjectsDir()],
  ) {
    super({
      id: "codebuddy",
      name: "CodeBuddy",
      projectsDir,
      mode: "codebuddy",
      excludedProjectsDirs,
    });
  }
}

registerParser(new CodeBuddyParser());
