export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return Math.round(value).toLocaleString("en-US");
}

export function formatExactTokens(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return Math.round(value).toLocaleString("en-US");
}

export function formatHeroUsd(value?: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value <= 0) return "$0.00";
  if (value < 0.01) return "<$0.01";
  if (value < 1000) return `$${value.toFixed(2)}`;
  if (value < 10_000) {
    return `$${value.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  return `$${(value / 1000).toFixed(1)}k`;
}

export function formatUsd(value?: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value <= 0) return "$0.00";
  if (value < 0.0001) return "<$0.0001";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 1000) return `$${value.toFixed(2)}`;
  if (value < 10_000) {
    return `$${value.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  return `$${(value / 1000).toFixed(1)}k`;
}

export function formatExactUsd(value?: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value <= 0) return "$0.0000";
  if (value < 1) return `$${value.toFixed(6)}`;
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  })}`;
}

export function formatHitRate(rate?: number | null): string {
  if (rate == null || !Number.isFinite(rate)) return "—";
  const pct = Math.max(0, Math.min(100, rate * 100));
  if (pct >= 100) return "100%";
  return `${(Math.floor(pct * 10) / 10).toFixed(1)}%`;
}

export function formatTps(
  tps?: number | null,
  estimated = false,
  withUnit = true,
): string {
  if (tps == null || !Number.isFinite(tps) || tps <= 0) return "—";
  const prefix = estimated ? "≈" : "";
  const formatted = tps >= 100 ? Math.round(tps).toString() : tps.toFixed(1);
  return withUnit ? `${prefix}${formatted} tok/s` : `${prefix}${formatted}`;
}

export function formatLatencyMs(ms?: number | null, estimated = false): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  const prefix = estimated ? "≈" : "";
  const roundedMs = Math.round(ms);
  if (roundedMs < 1000) return `${prefix}${roundedMs}ms`;
  const secs = ms / 1000;
  if (secs < 9.995) return `${prefix}${secs.toFixed(2)}s`;
  if (secs < 59.95) return `${prefix}${secs.toFixed(1)}s`;
  const totalSecs = Math.round(secs);
  const mins = Math.floor(totalSecs / 60);
  const remSecs = totalSecs % 60;
  if (mins < 60) {
    return remSecs > 0 ? `${prefix}${mins}m ${remSecs}s` : `${prefix}${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${prefix}${hrs}h ${remMins}m` : `${prefix}${hrs}h`;
}

export function formatSpeedExcludeReason(reason?: string | null): string {
  switch (reason) {
    case "no_timing":
      return "工具日志未提供该请求的耗时字段";
    case "no_output":
      return "无输出/推理 Token，无法计算生成速率";
    case "too_few_tokens":
      return "输出 Token 数量过少（原生 <100 / 估算 <200），已排除以防速率失真";
    case "held_burst":
      return "疑似突发缓冲吐字（首字等待远长于流式窗口），已排除以防速率虚高";
    case "burst_or_short_window":
      return "流式生成窗口过短或速率超出合理阈值（>10,000 tok/s），已排除";
    default:
      return "当前请求无有效速率样本";
  }
}

export function formatTimeShort(iso?: string | null): string {
  if (!iso) return "尚未";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "未知";
  return date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatDateTime(iso?: string | null): string {
  if (!iso) return "从未";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "未知";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

const pad2 = (n: number) => String(n).padStart(2, "0");

export function formatLogTime(tsMs: number, now = new Date()): string {
  const date = new Date(tsMs);
  if (Number.isNaN(date.getTime())) return "—";
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  }
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatLogFullTime(tsMs: number): string {
  const date = new Date(tsMs);
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "< 1m";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0B";
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
}
