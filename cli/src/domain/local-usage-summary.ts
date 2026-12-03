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
