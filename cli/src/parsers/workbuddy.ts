import { homedir } from "node:os";
import { join } from "node:path";
import { registerParser } from "./registry";
import {
  BuddySessionParser,
  resolveBuddyProjectsDir,
} from "./shared/buddy-session";

const DEFAULT_CONFIG_DIR = join(homedir(), ".workbuddy");

export function getWorkBuddyProjectsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveBuddyProjectsDir(env.WORKBUDDY_CONFIG_DIR, DEFAULT_CONFIG_DIR);
}

export class WorkBuddyParser extends BuddySessionParser {
  constructor(projectsDir = getWorkBuddyProjectsDir()) {
    super({
      id: "workbuddy",
      name: "WorkBuddy",
      projectsDir,
      mode: "workbuddy",
    });
  }
}

registerParser(new WorkBuddyParser());
