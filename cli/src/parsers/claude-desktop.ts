import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { registerParser } from "./registry";
import {
  ClaudeSessionParser,
  type ClaudeSessionRoot,
  getClaudeRoots,
} from "./shared/claude-session";
import type { IParser } from "./types";

const TOOL_ID = "claude-desktop";
const TOOL_NAME = "Claude Desktop";
const DESKTOP_APP_DIRS = ["Claude", "Claude-3p"] as const;
const MSIX_PACKAGE_PREFIX = /^(?:AnthropicPBC\.)?Claude_/i;

export interface ClaudeDesktopParserOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Explicit Desktop data roots, primarily for tests and embedded installs. */
  desktopRoots?: string[];
  /** Explicit standard Claude Code roots for Code-tab transcripts. */
  claudeRoots?: string[];
}

function uniqueRoots(roots: string[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const root of roots) {
    let key = root;
    if (existsSync(root)) {
      try {
        key = realpathSync(root);
      } catch {
        // Missing candidates still need to be represented for isInstalled().
      }
    }
    if (platform === "win32") key = key.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(root);
  }
  return result;
}

function childDirectories(directory: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(directory, entry.name));
  } catch {
    return [];
  }
}

function getClassicDesktopRoots(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
): string[] {
  const roots: string[] = [];
  if (platform === "darwin") {
    const appSupport = join(home, "Library", "Application Support");
    for (const appDir of DESKTOP_APP_DIRS) {
      roots.push(join(appSupport, appDir));
    }
  } else if (platform === "linux") {
    const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
    for (const appDir of DESKTOP_APP_DIRS) {
      roots.push(join(configHome, appDir));
    }
  } else if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    const localAppData =
      env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
    for (const appDir of DESKTOP_APP_DIRS) {
      roots.push(join(appData, appDir));
    }
    for (const appDir of DESKTOP_APP_DIRS) {
      roots.push(join(localAppData, appDir));
    }
    roots.push(join(localAppData, "Claude-Data"));
  }
  return roots;
}

function getMsixDesktopRoots(env: NodeJS.ProcessEnv, home: string): string[] {
  const roots: string[] = [];
  const localAppData =
    env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
  const packagesDir = join(localAppData, "Packages");
  for (const packageDir of childDirectories(packagesDir)) {
    const packageName = packageDir.split(/[\\/]/).pop() ?? "";
    if (!MSIX_PACKAGE_PREFIX.test(packageName)) continue;

    for (const cacheDir of ["Roaming", "Local"]) {
      for (const appDir of DESKTOP_APP_DIRS) {
        roots.push(join(packageDir, "LocalCache", cacheDir, appDir));
      }
    }
    // Newer MSIX builds can move userData out of the package cache.
    roots.push(join(localAppData, "Claude-Data", packageName.toLowerCase()));
  }
  return roots;
}

/** Desktop userData roots for classic and MSIX installs on all platforms. */
export function getDesktopRoots(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const roots = getClassicDesktopRoots(env, home, platform);
  if (platform === "win32") {
    roots.push(...getMsixDesktopRoots(env, home));
  }
  return uniqueRoots(roots, platform);
}

/** Find Cowork's nested local session Claude stores below Desktop roots. */
export function getCoworkClaudeRoots(
  desktopRoots: string[],
): ClaudeSessionRoot[] {
  const roots: ClaudeSessionRoot[] = [];

  for (const desktopRoot of desktopRoots) {
    const sessionsDir = join(desktopRoot, "local-agent-mode-sessions");
    for (const accountDir of childDirectories(sessionsDir)) {
      for (const orgDir of childDirectories(accountDir)) {
        for (const localDir of childDirectories(orgDir)) {
          const localName = localDir.split(/[\\/]/).pop() ?? "";
          if (!localName.startsWith("local_")) continue;
          const claudeRoot = join(localDir, ".claude");
          if (!existsSync(claudeRoot)) continue;
          roots.push({
            directory: claudeRoot,
            entrypointMode: "all",
            foldSubagents: true,
            identityPrefix: relative(sessionsDir, claudeRoot),
          });
        }
      }
    }
  }

  return roots;
}

function getDefaultDesktopDataDir(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
): string {
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", DESKTOP_APP_DIRS[0]);
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, DESKTOP_APP_DIRS[0]);
  }
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(configHome, DESKTOP_APP_DIRS[0]);
}

export class ClaudeDesktopParser
  extends ClaudeSessionParser
  implements IParser
{
  private readonly checkInstalled: () => boolean;

  constructor(options: ClaudeDesktopParserOptions = {}) {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const resolveHome = () => options.homeDir ?? homedir();
    const resolveDesktopRoots = () =>
      options.desktopRoots ?? getDesktopRoots(env, resolveHome(), platform);

    super(
      {
        id: TOOL_ID,
        name: TOOL_NAME,
        dataDir:
          options.desktopRoots?.[0] ??
          getDefaultDesktopDataDir(env, resolveHome(), platform),
      },
      {
        entrypointMode: "desktop-only",
        projectSessionPolicy: "matching-record",
        roots: () => [
          ...getCoworkClaudeRoots(resolveDesktopRoots()),
          ...(options.claudeRoots ?? getClaudeRoots(env, resolveHome())).map(
            (directory) => ({
              directory,
              entrypointMode: "desktop-only" as const,
            }),
          ),
        ],
      },
    );
    this.checkInstalled = () => {
      if (options.desktopRoots) {
        return options.desktopRoots.some((root) => existsSync(root));
      }
      const home = resolveHome();
      if (
        getClassicDesktopRoots(env, home, platform).some((root) =>
          existsSync(root),
        )
      ) {
        return true;
      }
      if (platform === "win32") {
        return getMsixDesktopRoots(env, home).some((root) => existsSync(root));
      }
      return false;
    };
  }

  isInstalled(): boolean {
    return this.checkInstalled();
  }
}

registerParser(new ClaudeDesktopParser());
