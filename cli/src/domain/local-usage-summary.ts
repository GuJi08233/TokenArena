import type { SessionMetadata, TokenBucket } from "./types";

export interface LocalUsageToolDefinition {
  id: string;
  name: string;
}

export interface LocalUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  buckets: number;
  sessions: number;
  projects: number;
  models: number;
}

export interface LocalUsageRankItem {
  name: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  sessions: number;
}

export interface LocalUsageSessionItem {
  project: string;
  primaryModel: string;
  lastMessageAt: string;
  totalTokens: number;
  messageCount: number;
  activeSeconds: number;
}

export interface LocalUsageToolSummary {
  source: string;
  name: string;
  totals: LocalUsageTotals;
  topModels: LocalUsageRankItem[];
  topProjects: LocalUsageRankItem[];
  sessions: LocalUsageSessionItem[];
}

export interface LocalUsageDashboardData {
  generatedAt: string;
  totals: LocalUsageTotals;
  tools: LocalUsageToolSummary[];
}

export interface BuildLocalUsageDashboardInput {
  buckets: TokenBucket[];
  sessions: SessionMetadata[];
  tools: LocalUsageToolDefinition[];
}

function createTotals(): LocalUsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    buckets: 0,
    sessions: 0,
    projects: 0,
    models: 0,
  };
}

function addBucketToTotals(
  totals: LocalUsageTotals,
  bucket: TokenBucket,
): void {
  totals.inputTokens += bucket.inputTokens || 0;
  totals.outputTokens += bucket.outputTokens || 0;
  totals.cachedTokens += bucket.cachedTokens || 0;
  totals.cacheCreationTokens += bucket.cacheCreationTokens || 0;
  totals.reasoningTokens += bucket.reasoningTokens || 0;
  totals.totalTokens += bucket.totalTokens || 0;
  totals.buckets += 1;
}

function addBucketToRank(
  map: Map<string, LocalUsageRankItem>,
  key: string,
  bucket: TokenBucket,
): void {
  const name = key || "unknown";
  const current = map.get(name) ?? {
    name,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    sessions: 0,
  };

  current.inputTokens += bucket.inputTokens || 0;
  current.outputTokens += bucket.outputTokens || 0;
  current.cachedTokens += bucket.cachedTokens || 0;
  current.cacheCreationTokens += bucket.cacheCreationTokens || 0;
  current.reasoningTokens += bucket.reasoningTokens || 0;
  current.totalTokens += bucket.totalTokens || 0;
  map.set(name, current);
}

function sortRankItems(
  items: Iterable<LocalUsageRankItem>,
): LocalUsageRankItem[] {
  return Array.from(items).sort((left, right) => {
    if (right.totalTokens !== left.totalTokens) {
      return right.totalTokens - left.totalTokens;
    }
    return left.name.localeCompare(right.name);
  });
}

function buildToolSummary(input: {
  source: string;
  name: string;
  buckets: TokenBucket[];
  sessions: SessionMetadata[];
}): LocalUsageToolSummary {
  const totals = createTotals();
  const modelTotals = new Map<string, LocalUsageRankItem>();
  const projectTotals = new Map<string, LocalUsageRankItem>();
  const projects = new Set<string>();
  const models = new Set<string>();

  for (const bucket of input.buckets) {
    addBucketToTotals(totals, bucket);
    addBucketToRank(modelTotals, bucket.model, bucket);
    addBucketToRank(projectTotals, bucket.project, bucket);
    projects.add(bucket.project || "unknown");
    models.add(bucket.model || "unknown");
  }

  for (const session of input.sessions) {
    const projectName = session.project || "unknown";
    const modelName = session.primaryModel || "unknown";
    projects.add(projectName);
    models.add(modelName);

    const project = projectTotals.get(projectName);
    if (project) {
      project.sessions += 1;
    } else {
      projectTotals.set(projectName, {
        name: projectName,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        sessions: 1,
      });
    }

    const model = modelTotals.get(modelName);
    if (model) {
      model.sessions += 1;
    } else {
      modelTotals.set(modelName, {
        name: modelName,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        sessions: 1,
      });
    }
  }

  totals.sessions = input.sessions.length;
  totals.projects = projects.size;
  totals.models = models.size;

  return {
    source: input.source,
    name: input.name,
    totals,
    topModels: sortRankItems(modelTotals.values()).slice(0, 8),
    topProjects: sortRankItems(projectTotals.values()).slice(0, 8),
    sessions: input.sessions
      .map((session) => ({
        session,
        lastMessageMs: new Date(session.lastMessageAt).getTime(),
      }))
      .sort((left, right) => right.lastMessageMs - left.lastMessageMs)
      .slice(0, 8)
      .map(({ session }) => ({
        project: session.project || "unknown",
        primaryModel: session.primaryModel || "unknown",
        lastMessageAt: session.lastMessageAt,
        totalTokens: session.totalTokens || 0,
        messageCount: session.messageCount || 0,
        activeSeconds: session.activeSeconds || 0,
      })),
  };
}

export function buildLocalUsageDashboardData(
  input: BuildLocalUsageDashboardInput,
): LocalUsageDashboardData {
  const toolNames = new Map<string, string>();
  const toolOrder = new Map<string, number>();
  for (const [index, tool] of input.tools.entries()) {
    toolNames.set(tool.id, tool.name);
    if (!toolOrder.has(tool.id)) {
      toolOrder.set(tool.id, index);
    }
  }

  const bucketsBySource = new Map<string, TokenBucket[]>();
  const sessionsBySource = new Map<string, SessionMetadata[]>();
  const parsedSources = new Set<string>();

  for (const bucket of input.buckets) {
    parsedSources.add(bucket.source);
    let list = bucketsBySource.get(bucket.source);
    if (!list) {
      list = [];
      bucketsBySource.set(bucket.source, list);
    }
    list.push(bucket);
  }
  for (const session of input.sessions) {
    parsedSources.add(session.source);
    let list = sessionsBySource.get(session.source);
    if (!list) {
      list = [];
      sessionsBySource.set(session.source, list);
    }
    list.push(session);
  }

  const sources = Array.from(parsedSources);

  const tools = sources
    .sort((left, right) => {
      const leftToolIndex = toolOrder.get(left) ?? -1;
      const rightToolIndex = toolOrder.get(right) ?? -1;
      if (leftToolIndex !== -1 || rightToolIndex !== -1) {
        if (leftToolIndex === -1) return 1;
        if (rightToolIndex === -1) return -1;
        return leftToolIndex - rightToolIndex;
      }
      return left.localeCompare(right);
    })
    .map((source) =>
      buildToolSummary({
        source,
        name: toolNames.get(source) ?? source,
        buckets: bucketsBySource.get(source) ?? [],
        sessions: sessionsBySource.get(source) ?? [],
      }),
    );

  const totals = createTotals();
  const projects = new Set<string>();
  const models = new Set<string>();

  for (const bucket of input.buckets) {
    addBucketToTotals(totals, bucket);
    projects.add(bucket.project || "unknown");
    models.add(bucket.model || "unknown");
  }
  for (const session of input.sessions) {
    projects.add(session.project || "unknown");
    models.add(session.primaryModel || "unknown");
  }

  totals.sessions = input.sessions.length;
  totals.projects = projects.size;
  totals.models = models.size;

  return {
    generatedAt: new Date().toISOString(),
    totals,
    tools,
  };
}

export type DesktopUsageRange = "today" | "7d" | "30d" | "all";

export interface DesktopSeriesPoint {
  key: string;
  label: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface DesktopToolRankItem {
  source: string;
  name: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  sessions: number;
}

export interface DesktopSessionItem {
  source: string;
  toolName: string;
  project: string;
  primaryModel: string;
  lastMessageAt: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  messageCount: number;
  activeSeconds: number;
}

export interface DesktopUsageRangeSummary {
  totals: LocalUsageTotals;
  series: DesktopSeriesPoint[];
  topTools: DesktopToolRankItem[];
  topModels: LocalUsageRankItem[];
  topProjects: LocalUsageRankItem[];
  recentSessions: DesktopSessionItem[];
}

export interface DesktopToolStatusItem {
  id: string;
  name: string;
  detected: boolean;
  buckets: number;
  sessions: number;
  totalTokens: number;
  cached: boolean;
  failed: boolean;
}

export interface DesktopUsageReport {
  generatedAt: string;
  todayTokens: number;
  totals: LocalUsageTotals;
  ranges: Record<DesktopUsageRange, DesktopUsageRangeSummary>;
  tools: DesktopToolStatusItem[];
  failedSources: string[];
}

export interface BuildDesktopUsageReportInput {
  buckets: TokenBucket[];
  sessions: SessionMetadata[];
  tools: LocalUsageToolDefinition[];
  detectedToolIds?: ReadonlySet<string> | string[];
  parserResults?: Array<{
    source: string;
    buckets: number;
    sessions: number;
    cached?: boolean;
  }>;
  failedSources?: string[];
  now?: Date;
}

function formatLocalDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatLocalShortDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}-${day}`;
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function createSeriesPoint(key: string, label: string): DesktopSeriesPoint {
  return {
    key,
    label,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  };
}

function addBucketToSeriesPoint(
  point: DesktopSeriesPoint,
  bucket: TokenBucket,
): void {
  point.inputTokens += bucket.inputTokens || 0;
  point.outputTokens += bucket.outputTokens || 0;
  point.cachedTokens += bucket.cachedTokens || 0;
  point.cacheCreationTokens += bucket.cacheCreationTokens || 0;
  point.reasoningTokens += bucket.reasoningTokens || 0;
  point.totalTokens += bucket.totalTokens || 0;
}

function buildRangeSeries(
  range: DesktopUsageRange,
  buckets: TokenBucket[],
  todayStart: Date,
): DesktopSeriesPoint[] {
  if (range === "today") {
    const points = Array.from({ length: 24 }, (_, hour) => {
      const label = `${String(hour).padStart(2, "0")}:00`;
      return createSeriesPoint(label, label);
    });
    for (const bucket of buckets) {
      const date = new Date(bucket.bucketStart);
      if (Number.isNaN(date.getTime())) continue;
      const point = points[date.getHours()];
      if (point) {
        addBucketToSeriesPoint(point, bucket);
      }
    }
    return points;
  }

  if (range === "7d" || range === "30d") {
    const days = range === "7d" ? 7 : 30;
    const byDay = new Map<string, DesktopSeriesPoint>();
    const points: DesktopSeriesPoint[] = [];
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      const day = new Date(
        todayStart.getFullYear(),
        todayStart.getMonth(),
        todayStart.getDate() - offset,
      );
      const key = formatLocalDateKey(day);
      const point = createSeriesPoint(key, formatLocalShortDate(day));
      byDay.set(key, point);
      points.push(point);
    }
    for (const bucket of buckets) {
      const date = new Date(bucket.bucketStart);
      if (Number.isNaN(date.getTime())) continue;
      const point = byDay.get(formatLocalDateKey(date));
      if (point) {
        addBucketToSeriesPoint(point, bucket);
      }
    }
    return points;
  }

  const byDay = new Map<string, DesktopSeriesPoint>();
  for (const bucket of buckets) {
    const date = new Date(bucket.bucketStart);
    if (Number.isNaN(date.getTime())) continue;
    const key = formatLocalDateKey(date);
    let point = byDay.get(key);
    if (!point) {
      point = createSeriesPoint(key, key);
      byDay.set(key, point);
    }
    addBucketToSeriesPoint(point, bucket);
  }
  return Array.from(byDay.values()).sort((a, b) => a.key.localeCompare(b.key));
}

function buildRangeSummary(input: {
  range: DesktopUsageRange;
  buckets: TokenBucket[];
  sessions: SessionMetadata[];
  toolNames: Map<string, string>;
  todayStart: Date;
}): DesktopUsageRangeSummary {
  const totals = createTotals();
  const toolTotals = new Map<string, DesktopToolRankItem>();
  const modelTotals = new Map<string, LocalUsageRankItem>();
  const projectTotals = new Map<string, LocalUsageRankItem>();
  const projects = new Set<string>();
  const models = new Set<string>();

  for (const bucket of input.buckets) {
    addBucketToTotals(totals, bucket);
    addBucketToRank(modelTotals, bucket.model, bucket);
    addBucketToRank(projectTotals, bucket.project, bucket);
    projects.add(bucket.project || "unknown");
    models.add(bucket.model || "unknown");

    const source = bucket.source || "unknown";
    const toolItem = toolTotals.get(source) ?? {
      source,
      name: input.toolNames.get(source) ?? source,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      sessions: 0,
    };
    toolItem.inputTokens += bucket.inputTokens || 0;
    toolItem.outputTokens += bucket.outputTokens || 0;
    toolItem.cachedTokens += bucket.cachedTokens || 0;
    toolItem.cacheCreationTokens += bucket.cacheCreationTokens || 0;
    toolItem.reasoningTokens += bucket.reasoningTokens || 0;
    toolItem.totalTokens += bucket.totalTokens || 0;
    toolTotals.set(source, toolItem);
  }

  for (const session of input.sessions) {
    const projectName = session.project || "unknown";
    const modelName = session.primaryModel || "unknown";
    const source = session.source || "unknown";
    projects.add(projectName);
    models.add(modelName);

    const toolItem = toolTotals.get(source) ?? {
      source,
      name: input.toolNames.get(source) ?? source,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      sessions: 0,
    };
    toolItem.sessions += 1;
    toolTotals.set(source, toolItem);

    const project = projectTotals.get(projectName);
    if (project) {
      project.sessions += 1;
    } else {
      projectTotals.set(projectName, {
        name: projectName,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        sessions: 1,
      });
    }

    const model = modelTotals.get(modelName);
    if (model) {
      model.sessions += 1;
    } else {
      modelTotals.set(modelName, {
        name: modelName,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        sessions: 1,
      });
    }
  }

  totals.sessions = input.sessions.length;
  totals.projects = projects.size;
  totals.models = models.size;

  const topTools = Array.from(toolTotals.values()).sort((left, right) => {
    if (right.totalTokens !== left.totalTokens) {
      return right.totalTokens - left.totalTokens;
    }
    return left.name.localeCompare(right.name);
  });

  const recentSessions: DesktopSessionItem[] = input.sessions
    .map((session) => ({
      session,
      lastMessageMs: new Date(session.lastMessageAt).getTime(),
    }))
    .sort((left, right) => right.lastMessageMs - left.lastMessageMs)
    .slice(0, 50)
    .map(({ session }) => ({
      source: session.source,
      toolName: input.toolNames.get(session.source) ?? session.source,
      project: session.project || "unknown",
      primaryModel: session.primaryModel || "unknown",
      lastMessageAt: session.lastMessageAt,
      totalTokens: session.totalTokens || 0,
      inputTokens: session.inputTokens || 0,
      outputTokens: session.outputTokens || 0,
      cachedTokens: session.cachedTokens || 0,
      cacheCreationTokens: session.cacheCreationTokens || 0,
      reasoningTokens: session.reasoningTokens || 0,
      messageCount: session.messageCount || 0,
      activeSeconds: session.activeSeconds || 0,
    }));

  return {
    totals,
    series: buildRangeSeries(input.range, input.buckets, input.todayStart),
    topTools,
    topModels: sortRankItems(modelTotals.values()).slice(0, 12),
    topProjects: sortRankItems(projectTotals.values()).slice(0, 12),
    recentSessions,
  };
}

export function buildDesktopUsageReport(
  input: BuildDesktopUsageReportInput,
): DesktopUsageReport {
  const now = input.now ?? new Date();
  const todayStart = startOfLocalDay(now);
  const todayStartMs = todayStart.getTime();
  const todayEndMs = new Date(
    todayStart.getFullYear(),
    todayStart.getMonth(),
    todayStart.getDate() + 1,
  ).getTime();
  const start7dMs = new Date(
    todayStart.getFullYear(),
    todayStart.getMonth(),
    todayStart.getDate() - 6,
  ).getTime();
  const start30dMs = new Date(
    todayStart.getFullYear(),
    todayStart.getMonth(),
    todayStart.getDate() - 29,
  ).getTime();

  const toolNames = new Map<string, string>();
  for (const tool of input.tools) {
    toolNames.set(tool.id, tool.name);
  }

  const filterBuckets = (minMs: number | null, maxMs: number | null) =>
    input.buckets.filter((bucket) => {
      const ms = new Date(bucket.bucketStart).getTime();
      if (Number.isNaN(ms)) return minMs === null;
      if (minMs !== null && ms < minMs) return false;
      if (maxMs !== null && ms >= maxMs) return false;
      return true;
    });

  const filterSessions = (minMs: number | null, maxMs: number | null) =>
    input.sessions.filter((session) => {
      const ms = new Date(session.lastMessageAt).getTime();
      if (Number.isNaN(ms)) return minMs === null;
      if (minMs !== null && ms < minMs) return false;
      if (maxMs !== null && ms >= maxMs) return false;
      return true;
    });

  const todaySummary = buildRangeSummary({
    range: "today",
    buckets: filterBuckets(todayStartMs, todayEndMs),
    sessions: filterSessions(todayStartMs, todayEndMs),
    toolNames,
    todayStart,
  });
  const summary7d = buildRangeSummary({
    range: "7d",
    buckets: filterBuckets(start7dMs, todayEndMs),
    sessions: filterSessions(start7dMs, todayEndMs),
    toolNames,
    todayStart,
  });
  const summary30d = buildRangeSummary({
    range: "30d",
    buckets: filterBuckets(start30dMs, todayEndMs),
    sessions: filterSessions(start30dMs, todayEndMs),
    toolNames,
    todayStart,
  });
  const summaryAll = buildRangeSummary({
    range: "all",
    buckets: input.buckets,
    sessions: input.sessions,
    toolNames,
    todayStart,
  });

  const detectedSet = new Set(input.detectedToolIds ?? []);
  const failedSources = input.failedSources ?? [];
  const failedSet = new Set(failedSources);
  const parserResultMap = new Map(
    (input.parserResults ?? []).map((item) => [item.source, item]),
  );

  const tokensByTool = new Map<string, number>();
  const bucketsCountByTool = new Map<string, number>();
  const sessionsCountByTool = new Map<string, number>();
  for (const bucket of input.buckets) {
    tokensByTool.set(
      bucket.source,
      (tokensByTool.get(bucket.source) ?? 0) + (bucket.totalTokens || 0),
    );
    bucketsCountByTool.set(
      bucket.source,
      (bucketsCountByTool.get(bucket.source) ?? 0) + 1,
    );
  }
  for (const session of input.sessions) {
    sessionsCountByTool.set(
      session.source,
      (sessionsCountByTool.get(session.source) ?? 0) + 1,
    );
  }

  const tools: DesktopToolStatusItem[] = input.tools.map((tool) => {
    const parsed = parserResultMap.get(tool.id);
    const totalTokens = tokensByTool.get(tool.id) ?? 0;
    const buckets = parsed?.buckets ?? bucketsCountByTool.get(tool.id) ?? 0;
    const sessions = parsed?.sessions ?? sessionsCountByTool.get(tool.id) ?? 0;
    return {
      id: tool.id,
      name: tool.name,
      detected:
        detectedSet.has(tool.id) ||
        buckets > 0 ||
        sessions > 0 ||
        totalTokens > 0,
      buckets,
      sessions,
      totalTokens,
      cached: Boolean(parsed?.cached),
      failed: failedSet.has(tool.id),
    };
  });

  return {
    generatedAt: now.toISOString(),
    todayTokens: todaySummary.totals.totalTokens,
    totals: summaryAll.totals,
    ranges: {
      today: todaySummary,
      "7d": summary7d,
      "30d": summary30d,
      all: summaryAll,
    },
    tools,
    failedSources,
  };
}
