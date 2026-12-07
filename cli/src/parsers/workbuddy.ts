import { homedir } from "node:os";
import { join } from "node:path";
import { registerParser } from "./registry";
import {
  BuddySessionParser,
  resolveBuddyProjectsDir,
} from "./shared/buddy-session";

export function getWorkBuddyProjectsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveBuddyProjectsDir(
    env.WORKBUDDY_CONFIG_DIR,
    join(homedir(), ".workbuddy"),
  );
}

export class WorkBuddyParser extends BuddySessionParser {
  constructor(projectsDir?: string) {
    super({
      id: "workbuddy",
      name: "WorkBuddy",
      projectsDir:
        projectsDir !== undefined
          ? projectsDir
          : () => getWorkBuddyProjectsDir(),
      mode: "workbuddy",
    });
  }
}

registerParser(new WorkBuddyParser());
