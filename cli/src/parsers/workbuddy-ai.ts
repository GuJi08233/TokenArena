import { homedir } from "node:os";
import { join } from "node:path";
import { registerParser } from "./registry";
import {
  BuddySessionParser,
  resolveBuddyProjectsDir,
} from "./shared/buddy-session";

import { getWorkBuddyProjectsDir } from "./workbuddy";

const DEFAULT_CONFIG_DIR = join(homedir(), ".workbuddy-ai");

export function getWorkBuddyAIProjectsDir(): string {
  return resolveBuddyProjectsDir(undefined, DEFAULT_CONFIG_DIR);
}

export class WorkBuddyAIParser extends BuddySessionParser {
  constructor(
    projectsDir = getWorkBuddyAIProjectsDir(),
    excludedProjectsDirs: () => string[] = () => [getWorkBuddyProjectsDir()],
  ) {
    super({
      id: "workbuddy-ai",
      name: "WorkBuddy AI",
      projectsDir,
      mode: "workbuddy",
      excludedProjectsDirs,
    });
  }
}

registerParser(new WorkBuddyAIParser());
