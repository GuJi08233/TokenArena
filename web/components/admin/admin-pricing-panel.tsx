"use client";

import {
  Activity,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Undo2,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { SystemSettingKey } from "@/lib/system-settings";
import type { AdminSettingsMap } from "./admin-dashboard";

type PricingCacheEntry = {
  rawModel: string;
  status: "matched" | "unmatched";
  source: "catalog" | "jev" | "manual";
  providerId: string | null;
  providerName: string | null;
  matchedModelId: string | null;
  matchedModelName: string | null;
  cost: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache_read?: number;
    cache_write?: number;
  } | null;
  confidence: number | null;
  resolvedAt: string;
  expiresAt: string | null;
};

type PricingSummary = {
  total: number;
  matched: number;
  unmatched: number;
  manual: number;
  jev: number;
  catalog: number;
};

type SyncSummary = {
  scanned: number;
  matchedByCatalog: number;
  matchedByJev: number;
  unmatched: number;
  skippedCached: number;
  skippedAiDisabled: number;
  errors: number;
};

type ConnectionTestResult = {
  model: string;
  ok: boolean;
  status: number | null;
  latencyMs: number;
  error?: string;
};

type AdminPricingPanelProps = {
  settings: AdminSettingsMap;
  onSaved: (settings: AdminSettingsMap, callbackBaseUrl?: string) => void;
};

function readPlain(settings: AdminSettingsMap, key: SystemSettingKey): string {
  const entry = settings[key];
  return entry && !entry.isSecret ? entry.value : "";
}

function parseOptionalRate(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function AdminPricingPanel({
  settings,
  onSaved,
}: AdminPricingPanelProps) {
  const t = useTranslations("admin");
  const [enabled, setEnabled] = useState(
    () => readPlain(settings, "pricing.ai.enabled") === "true",
  );
  const [apiBaseUrl, setApiBaseUrl] = useState(() =>
    readPlain(settings, "pricing.ai.apiBaseUrl"),
  );
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [modelsCsv, setModelsCsv] = useState(
    () =>
      readPlain(settings, "pricing.ai.models") ||
      "drex-max-v1.2,subq-snap-1.3,jev-1.14.0",
  );
  const [minConfidence, setMinConfidence] = useState(
    () => readPlain(settings, "pricing.ai.minConfidence") || "0.8",
  );
  const [minVotes, setMinVotes] = useState(
    () => readPlain(settings, "pricing.ai.minVotes") || "2",
  );

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResults, setTestResults] = useState<ConnectionTestResult[] | null>(
    null,
  );
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const [statusFilter, setStatusFilter] = useState<
    "all" | "matched" | "unmatched"
  >("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [loadingTable, setLoadingTable] = useState(false);
  const [entries, setEntries] = useState<PricingCacheEntry[]>([]);
  const [summary, setSummary] = useState<PricingSummary>({
    total: 0,
    matched: 0,
    unmatched: 0,
    manual: 0,
    jev: 0,
    catalog: 0,
  });

  const [syncing, setSyncing] = useState(false);
  const [syncSummary, setSyncSummary] = useState<SyncSummary | null>(null);

  const [manualRawModel, setManualRawModel] = useState("");
  const [manualProviderId, setManualProviderId] = useState("");
  const [manualMatchedModelId, setManualMatchedModelId] = useState("");
  const [manualInputCost, setManualInputCost] = useState("");
  const [manualOutputCost, setManualOutputCost] = useState("");
  const [manualCacheReadCost, setManualCacheReadCost] = useState("");
  const [savingManual, setSavingManual] = useState(false);

  const apiKeyEntry = settings["pricing.ai.apiKey"];
  const isApiKeyConfigured = Boolean(
    apiKeyEntry?.isSecret && apiKeyEntry.configured,
  );
  const isApiKeyInDb = Boolean(
    apiKeyEntry?.isSecret && apiKeyEntry.source === "db",
  );

  const loadPriceTable = useCallback(async () => {
    setLoadingTable(true);
    try {
      const params = new URLSearchParams();
      if (statusFilter !== "all") params.set("status", statusFilter);
      if (searchQuery.trim()) params.set("q", searchQuery.trim());
      const response = await fetch(`/api/admin/pricing?${params.toString()}`, {
        cache: "no-store",
      });
      if (!response.ok) return;
      const body = (await response.json()) as {
        entries?: PricingCacheEntry[];
        summary?: PricingSummary;
      };
      if (body.entries) setEntries(body.entries);
      if (body.summary) setSummary(body.summary);
    } finally {
      setLoadingTable(false);
    }
  }, [searchQuery, statusFilter]);

  useEffect(() => {
    void loadPriceTable();
  }, [loadPriceTable]);

  async function handleSaveSettings() {
    setSaving(true);
    setFeedback(null);

    const updates: Partial<Record<SystemSettingKey, string | null>> = {
      "pricing.ai.enabled": enabled ? "true" : "false",
      "pricing.ai.apiBaseUrl": apiBaseUrl.trim() || null,
      "pricing.ai.models": modelsCsv.trim() || null,
      "pricing.ai.minConfidence": minConfidence.trim() || null,
      "pricing.ai.minVotes": minVotes.trim() || null,
    };

    if (clearApiKey) {
      updates["pricing.ai.apiKey"] = null;
    } else if (apiKeyDraft.trim().length > 0) {
      updates["pricing.ai.apiKey"] = apiKeyDraft.trim();
    }

    try {
      const response = await fetch("/api/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: updates }),
      });
      const body = (await response.json()) as {
        settings?: AdminSettingsMap;
        callbackBaseUrl?: string;
        message?: string;
        error?: string;
      };
      if (!response.ok || !body.settings) {
        setFeedback({
          type: "error",
          message: body.message || body.error || t("common.saveFailed"),
        });
        return;
      }
      onSaved(body.settings, body.callbackBaseUrl);
      setApiKeyDraft("");
      setClearApiKey(false);
      setFeedback({ type: "success", message: t("common.saved") });
    } catch {
      setFeedback({ type: "error", message: t("common.saveFailed") });
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection() {
    setTesting(true);
    setFeedback(null);
    setTestResults(null);
    try {
      const response = await fetch("/api/admin/pricing/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiBaseUrl: apiBaseUrl.trim() || undefined,
          apiKey: apiKeyDraft.trim() || undefined,
          models: modelsCsv.trim() || undefined,
        }),
      });
      const body = (await response.json()) as {
        results?: ConnectionTestResult[];
        message?: string;
        error?: string;
      };
      if (!response.ok || !body.results) {
        setFeedback({
          type: "error",
          message: body.message || body.error || t("pricing.testError"),
        });
        return;
      }
      setTestResults(body.results);
    } catch {
      setFeedback({ type: "error", message: t("pricing.testError") });
    } finally {
      setTesting(false);
    }
  }

  async function handleSync(forceUnmatched: boolean) {
    setSyncing(true);
    setFeedback(null);
    setSyncSummary(null);
    try {
      const response = await fetch("/api/admin/pricing/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ forceUnmatched }),
      });
      const body = (await response.json()) as {
        summary?: SyncSummary;
        error?: string;
      };
      if (!response.ok || !body.summary) {
        setFeedback({
          type: "error",
          message: body.error || t("pricing.syncFailed"),
        });
        return;
      }
      setSyncSummary(body.summary);
      await loadPriceTable();
    } catch {
      setFeedback({ type: "error", message: t("pricing.syncFailed") });
    } finally {
      setSyncing(false);
    }
  }

  async function handleSaveManualOverride() {
    if (!manualRawModel.trim()) return;
    setSavingManual(true);
    setFeedback(null);
    try {
      const response = await fetch("/api/admin/pricing", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rawModel: manualRawModel.trim(),
          status: "matched",
          providerId: manualProviderId.trim() || null,
          matchedModelId: manualMatchedModelId.trim() || null,
          inputCost: parseOptionalRate(manualInputCost),
          outputCost: parseOptionalRate(manualOutputCost),
          cacheReadCost: parseOptionalRate(manualCacheReadCost),
        }),
      });
      const body = (await response.json()) as {
        message?: string;
        error?: string;
      };
      if (!response.ok) {
        setFeedback({
          type: "error",
          message: body.message || body.error || t("common.saveFailed"),
        });
        return;
      }
      setManualRawModel("");
      setManualProviderId("");
      setManualMatchedModelId("");
      setManualInputCost("");
      setManualOutputCost("");
      setManualCacheReadCost("");
      setFeedback({ type: "success", message: t("common.saved") });
      await loadPriceTable();
    } catch {
      setFeedback({ type: "error", message: t("common.saveFailed") });
    } finally {
      setSavingManual(false);
    }
  }

  async function handleDeleteEntry(rawModel: string) {
    const response = await fetch(
      `/api/admin/pricing?rawModel=${encodeURIComponent(rawModel)}`,
      { method: "DELETE" },
    );
    if (response.ok) {
      await loadPriceTable();
    }
  }

  return (
    <div className="space-y-6">
      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "default"}>
          <AlertDescription>{feedback.message}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="size-4" />
            {t("pricing.aiTitle")}
          </CardTitle>
          <CardDescription>{t("pricing.aiDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between gap-4 rounded-lg border border-border/60 p-3">
            <div className="space-y-0.5">
              <Label htmlFor="pricing-ai-enabled">{t("pricing.enabled")}</Label>
              <p className="text-xs text-muted-foreground">
                {t("pricing.enabledDesc")}
              </p>
            </div>
            <Switch
              id="pricing-ai-enabled"
              checked={enabled}
              onCheckedChange={setEnabled}
            />
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="pricing-ai-url">{t("pricing.apiBaseUrl")}</Label>
              <Input
                id="pricing-ai-url"
                value={apiBaseUrl}
                onChange={(e) => setApiBaseUrl(e.target.value)}
                placeholder={t("pricing.apiBaseUrlPlaceholder")}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pricing-ai-key">{t("pricing.apiKey")}</Label>
              <div className="flex gap-2">
                <Input
                  id="pricing-ai-key"
                  type="password"
                  value={apiKeyDraft}
                  onChange={(e) => {
                    setApiKeyDraft(e.target.value);
                    if (clearApiKey) setClearApiKey(false);
                  }}
                  placeholder={
                    isApiKeyConfigured
                      ? t("common.leaveBlankToKeep")
                      : t("pricing.apiKeyPlaceholder")
                  }
                  disabled={clearApiKey}
                />
                {isApiKeyInDb ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={() => setClearApiKey((prev) => !prev)}
                    title={
                      clearApiKey ? t("common.undoClear") : t("common.clear")
                    }
                  >
                    {clearApiKey ? (
                      <Undo2 className="size-4" />
                    ) : (
                      <Trash2 className="size-4" />
                    )}
                  </Button>
                ) : null}
              </div>
            </div>

            <div className="space-y-1.5 md:col-span-2">
              <Label htmlFor="pricing-ai-models">{t("pricing.models")}</Label>
              <Input
                id="pricing-ai-models"
                value={modelsCsv}
                onChange={(e) => setModelsCsv(e.target.value)}
                placeholder="drex-max-v1.2,subq-snap-1.3,jev-1.14.0"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pricing-ai-confidence">
                {t("pricing.minConfidence")}
              </Label>
              <Input
                id="pricing-ai-confidence"
                value={minConfidence}
                onChange={(e) => setMinConfidence(e.target.value)}
                placeholder="0.8"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pricing-ai-min-votes">
                {t("pricing.minVotes")}
              </Label>
              <Input
                id="pricing-ai-min-votes"
                value={minVotes}
                onChange={(e) => setMinVotes(e.target.value)}
                placeholder="2"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              onClick={handleSaveSettings}
              disabled={saving}
              className="gap-2"
            >
              <Save className="size-4" />
              {saving ? t("common.saving") : t("common.save")}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={handleTestConnection}
              disabled={testing}
              className="gap-2"
            >
              <Activity className="size-4" />
              {testing
                ? t("moderationSettings.testingConnection")
                : t("moderationSettings.testConnection")}
            </Button>
            {testResults
              ? testResults.map((item) => (
                  <Badge
                    key={item.model}
                    variant={item.ok ? "default" : "destructive"}
                  >
                    {item.model}:{" "}
                    {item.ok
                      ? `${t("moderationSettings.testSuccess")} (${item.latencyMs}ms)`
                      : item.error || t("moderationSettings.testFailed")}
                  </Badge>
                ))
              : null}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1">
              <CardTitle>{t("pricing.tableTitle")}</CardTitle>
              <CardDescription>{t("pricing.tableDescription")}</CardDescription>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                onClick={() => handleSync(false)}
                disabled={syncing}
                className="gap-2"
              >
                <RefreshCw
                  className={`size-4 ${syncing ? "animate-spin" : ""}`}
                />
                {syncing ? t("pricing.syncing") : t("pricing.syncAction")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => handleSync(true)}
                disabled={syncing}
              >
                {t("pricing.retryUnmatchedAction")}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge variant="secondary">
              {t("pricing.statsTotal", { count: summary.total })}
            </Badge>
            <Badge variant="default">
              {t("pricing.statsMatched", { count: summary.matched })}
            </Badge>
            <Badge variant="outline">
              {t("pricing.statsUnmatched", { count: summary.unmatched })}
            </Badge>
            <Badge variant="outline">
              JEV: {summary.jev} · Manual: {summary.manual} · Catalog:{" "}
              {summary.catalog}
            </Badge>
          </div>

          {syncSummary ? (
            <Alert>
              <AlertDescription>
                {t("pricing.syncSummary", syncSummary)}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="grid gap-3 rounded-lg border border-border/60 p-3 md:grid-cols-6">
            <Input
              placeholder={t("pricing.manualRawModel")}
              value={manualRawModel}
              onChange={(e) => setManualRawModel(e.target.value)}
            />
            <Input
              placeholder={t("pricing.manualProvider")}
              value={manualProviderId}
              onChange={(e) => setManualProviderId(e.target.value)}
            />
            <Input
              placeholder={t("pricing.manualTargetModel")}
              value={manualMatchedModelId}
              onChange={(e) => setManualMatchedModelId(e.target.value)}
            />
            <Input
              placeholder={t("pricing.manualInputCost")}
              value={manualInputCost}
              onChange={(e) => setManualInputCost(e.target.value)}
            />
            <Input
              placeholder={t("pricing.manualOutputCost")}
              value={manualOutputCost}
              onChange={(e) => setManualOutputCost(e.target.value)}
            />
            <div className="flex gap-2">
              <Input
                placeholder={t("pricing.manualCacheCost")}
                value={manualCacheReadCost}
                onChange={(e) => setManualCacheReadCost(e.target.value)}
              />
              <Button
                type="button"
                size="icon"
                onClick={handleSaveManualOverride}
                disabled={savingManual || !manualRawModel.trim()}
                title={t("pricing.addManualOverride")}
              >
                <Plus className="size-4" />
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(["all", "matched", "unmatched"] as const).map((status) => (
              <Button
                key={status}
                type="button"
                size="sm"
                variant={statusFilter === status ? "default" : "outline"}
                onClick={() => setStatusFilter(status)}
              >
                {t(`pricing.filters.${status}`)}
              </Button>
            ))}
            <Input
              className="max-w-xs"
              placeholder={t("pricing.searchPlaceholder")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          {loadingTable ? (
            <p className="text-sm text-muted-foreground">
              {t("common.loading")}
            </p>
          ) : entries.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("pricing.empty")}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-md border border-border/60">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border/60 bg-muted/40 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2">{t("pricing.colRawModel")}</th>
                    <th className="px-3 py-2">{t("pricing.colStatus")}</th>
                    <th className="px-3 py-2">{t("pricing.colTarget")}</th>
                    <th className="px-3 py-2">{t("pricing.colRates")}</th>
                    <th className="px-3 py-2">{t("pricing.colConfidence")}</th>
                    <th className="px-3 py-2 text-right">
                      {t("pricing.colActions")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {entries.map((entry) => (
                    <tr key={entry.rawModel}>
                      <td className="px-3 py-2 font-mono">{entry.rawModel}</td>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1.5">
                          <Badge
                            variant={
                              entry.status === "matched"
                                ? "default"
                                : "secondary"
                            }
                          >
                            {entry.status}
                          </Badge>
                          <Badge variant="outline">{entry.source}</Badge>
                        </div>
                      </td>
                      <td className="px-3 py-2 font-mono text-muted-foreground">
                        {entry.matchedModelId
                          ? `${entry.providerId ?? ""}/${entry.matchedModelId}`
                          : "—"}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {entry.cost
                          ? `$${entry.cost.input ?? 0} / $${entry.cost.output ?? 0}${
                              entry.cost.cache_read !== undefined
                                ? ` (cache $${entry.cost.cache_read})`
                                : ""
                            }`
                          : "—"}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {entry.confidence !== null
                          ? entry.confidence.toFixed(2)
                          : "—"}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={() => handleDeleteEntry(entry.rawModel)}
                          title={t("common.clear")}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
