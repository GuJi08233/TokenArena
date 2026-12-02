import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { registerParser } from "./registry";
import { ClaudeSessionParser, getClaudeRoots } from "./shared/claude-session";
import type { IParser, ToolDefinition } from "./types";

const TOOL: ToolDefinition = {
  id: "claude-code",
  name: "Claude Code",
  dataDir: join(homedir(), ".claude", "projects"),
};

export class ClaudeCodeParser extends ClaudeSessionParser implements IParser {
  private readonly roots: () => string[];

  constructor(roots: () => string[] = getClaudeRoots) {
    super(TOOL, {
      roots,
      entrypointMode: "exclude-desktop",
    });
    this.roots = roots;
  }

  isInstalled(): boolean {
    return this.roots().some(
      (root) =>
        existsSync(join(root, "projects")) ||
        existsSync(join(root, "transcripts")) ||
        existsSync(join(root, "sessions")),
    );
  }
}

registerParser(new ClaudeCodeParser());
