import {
  existsSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  deleteConfig,
  getConfigDir,
  getConfigPath,
  loadConfig,
} from "../infrastructure/config/manager";
import {
  getRuntimeDirPath,
  getStateDir,
} from "../infrastructure/runtime/paths";
import { getServiceBackend } from "../infrastructure/service";
import {
  formatBullet,
  formatHeader,
  formatKeyValue,
  formatSection,
  maskSecret,
} from "../infrastructure/ui/format";
import { promptConfirm } from "../infrastructure/ui/prompts";
import { logger } from "../utils/logger";
import {
  type ResolveShellAliasSetupOptions,
  resolveShellAliasSetup,
} from "./init";

const ALIAS_NAME = "ta";

export function stripShellAlias(content: string): string {
  const aliasPatterns = [
    // zsh / bash block: "# TokenArena alias" comment line + alias line
    new RegExp(
      `(?:^[ \\t]*\\r?\\n)?^#\\s*TokenArena alias[ \\t]*\\r?\\n[ \\t]*alias\\s+${ALIAS_NAME}\\s*=\\s*"tokenarena"[ \\t]*(?:\\r?\\n|$)`,
      "gm",
    ),
    // fish block: "# TokenArena alias" comment line + alias line
    new RegExp(
      `(?:^[ \\t]*\\r?\\n)?^#\\s*TokenArena alias[ \\t]*\\r?\\n[ \\t]*alias\\s+${ALIAS_NAME}\\s+"tokenarena"[ \\t]*(?:\\r?\\n|$)`,
      "gm",
    ),
    // PowerShell block: "# TokenArena alias" comment line + Set-Alias line
    new RegExp(
      `(?:^[ \\t]*\\r?\\n)?^#\\s*TokenArena alias[ \\t]*\\r?\\n[ \\t]*Set-Alias\\s+-Name\\s+${ALIAS_NAME}\\s+-Value\\s+"?tokenarena"?[ \\t]*(?:\\r?\\n|$)`,
      "gim",
    ),
    // Loose single-line matches
    new RegExp(
      `^[ \\t]*alias\\s+${ALIAS_NAME}\\s*=\\s*"tokenarena"[ \\t]*(?:\\r?\\n|$)`,
      "gm",
    ),
    new RegExp(
      `^[ \\t]*alias\\s+${ALIAS_NAME}\\s+"tokenarena"[ \\t]*(?:\\r?\\n|$)`,
      "gm",
    ),
    new RegExp(
      `^[ \\t]*Set-Alias\\s+-Name\\s+${ALIAS_NAME}\\s+-Value\\s+"?tokenarena"?[ \\t]*(?:\\r?\\n|$)`,
      "gim",
    ),
  ];

  let next = content;
  for (const pattern of aliasPatterns) {
    next = next.replace(pattern, "");
  }
  return next;
}

export function removeShellAlias(
  options?: ResolveShellAliasSetupOptions,
): boolean {
  const setup = resolveShellAliasSetup(options);
  if (!setup) return false;

  const { configFile } = setup;
  const pathExists = options?.exists ?? existsSync;
  if (!pathExists(configFile)) return false;

  try {
    const original = readFileSync(configFile, "utf-8");
    if (typeof original !== "string") return false;

    const updated = stripShellAlias(original);
    if (updated === original) {
      return false;
    }

    writeFileSync(configFile, updated, "utf-8");
    logger.info(`Removed shell alias from ${configFile}`);
    return true;
  } catch (err) {
    logger.warn(
      `Could not update ${configFile}: ${(err as Error).message}. Please remove the alias manually.`,
    );
    return false;
  }
}

export async function runUninstall(): Promise<void> {
  const configPath = getConfigPath();
  const configDir = getConfigDir();
  const stateDir = getStateDir();
  const runtimeDir = getRuntimeDirPath();
  const serviceBackend = getServiceBackend();
  const hasInstalledService = serviceBackend?.isInstalled() ?? false;
  const hasLocalArtifacts =
    existsSync(configPath) ||
    existsSync(configDir) ||
    existsSync(stateDir) ||
    existsSync(runtimeDir) ||
    hasInstalledService;

  if (!hasLocalArtifacts) {
    logger.info(formatHeader("卸载 TokenArena"));
    logger.info(formatBullet("未发现本地配置，无需卸载。"));
    return;
  }

  const config = loadConfig();
  logger.info(
    formatHeader(
      "卸载 TokenArena",
      "该操作会删除本地配置、同步状态与运行时文件。",
    ),
  );
  if (config?.apiKey) {
    logger.info(formatKeyValue("API Key", maskSecret(config.apiKey)));
  }
  logger.info(formatKeyValue("配置目录", configDir));
  logger.info(formatKeyValue("状态目录", stateDir));
  logger.info(formatKeyValue("运行目录", runtimeDir));
  if (hasInstalledService && serviceBackend) {
    logger.info(formatKeyValue("后台服务", serviceBackend.getDefinitionPath()));
  }

  const shouldUninstall = await promptConfirm({
    message: "确认继续卸载本地 TokenArena 数据？",
    defaultValue: false,
  });
  if (!shouldUninstall) {
    logger.info(formatBullet("已取消卸载。", "warning"));
    return;
  }

  if (hasInstalledService && serviceBackend) {
    const shouldRemoveService = await promptConfirm({
      message: `检测到已安装 ${serviceBackend.displayName}，是否一并卸载？`,
      defaultValue: true,
    });

    if (shouldRemoveService) {
      try {
        await serviceBackend.uninstall(true);
      } catch (err) {
        logger.warn(`后台服务卸载失败: ${(err as Error).message}`);
      }
    }
  }

  // 1. Delete config file
  logger.info(formatSection("执行结果"));
  if (existsSync(configPath)) {
    deleteConfig();
    logger.info(formatBullet("已删除配置文件。", "success"));
  }

  // 2. Remove config directory if empty
  if (existsSync(configDir)) {
    try {
      rmdirSync(configDir);
      logger.info(formatBullet("已删除配置目录。", "success"));
    } catch {
      // Directory not empty (other files), skip silently
    }
  }

  // 3. Delete state directory (status.json, etc.)
  if (existsSync(stateDir)) {
    rmSync(stateDir, { recursive: true, force: true });
    logger.info(formatBullet("已删除状态数据。", "success"));
  }

  // 4. Delete runtime directory (sync.lock, etc.)
  if (existsSync(runtimeDir)) {
    rmSync(runtimeDir, { recursive: true, force: true });
    logger.info(formatBullet("已删除运行时数据。", "success"));
  }

  // 5. Clean up shell alias
  removeShellAlias();

  logger.info(formatSection("完成"));
  logger.info(formatBullet("TokenArena 已从本地卸载完成。", "success"));
}
