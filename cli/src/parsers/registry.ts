import { existsSync } from "node:fs";
import type { IParser, ToolDefinition } from "./types";

export const TOOLS: ToolDefinition[] = [];

const parsers = new Map<string, IParser>();

export function registerParser(parser: IParser): void {
  parsers.set(parser.tool.id, parser);
  const existingIndex = TOOLS.findIndex((tool) => tool.id === parser.tool.id);
  if (existingIndex >= 0) {
    TOOLS[existingIndex] = parser.tool;
  } else {
    TOOLS.push(parser.tool);
  }
}

export function getParser(toolId: string): IParser | undefined {
  return parsers.get(toolId);
}

export function getAllParsers(): IParser[] {
  return Array.from(parsers.values());
}

export function isToolInstalled(toolId: string): boolean {
  const parser = parsers.get(toolId);
  if (parser?.isInstalled) {
    try {
      return parser.isInstalled();
    } catch {
      return false;
    }
  }

  const tool = TOOLS.find((candidate) => candidate.id === toolId);
  if (!tool) return false;
  try {
    return existsSync(tool.dataDir);
  } catch {
    return false;
  }
}

export function detectInstalledTools(): ToolDefinition[] {
  return TOOLS.filter((tool) => {
    try {
      return isToolInstalled(tool.id);
    } catch {
      return false;
    }
  });
}

export function getAllTools(): ToolDefinition[] {
  return TOOLS;
}
