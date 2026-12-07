import { join } from "node:path";
import { ensurePrivateDir } from "../fs/private-files";
import { getRuntimeDir, getStateHome } from "../xdg";

const APP_NAME = "tokenarena";
const DEV_APP_NAME = "tokenarena-dev";

function getAppDirName(): string {
  return process.env.TOKEN_ARENA_DEV === "1" ? DEV_APP_NAME : APP_NAME;
}

export function getConfigDir(): string {
  // Re-exported from manager for backward compat — callers should import from manager directly
  throw new Error("Use getConfigDir() from config/manager instead");
}

export function getRuntimeDirPath(): string {
  return join(getRuntimeDir(), getAppDirName());
}

export function getStateDir(): string {
  return join(getStateHome(), getAppDirName());
}

export function getSyncLockPath(): string {
  return join(getRuntimeDirPath(), "sync.lock");
}

export function getSyncStatePath(): string {
  return join(getStateDir(), "status.json");
}

export function getUploadManifestPath(): string {
  return join(getStateDir(), "upload-manifest.json");
}

export function ensureAppDirs(): void {
  ensurePrivateDir(getRuntimeDirPath());
  ensurePrivateDir(getStateDir());
}
