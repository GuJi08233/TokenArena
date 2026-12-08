"use client";

import { Activity, Save, Trash2, Undo2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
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

type ModelTestResult = {
  model: string;
  ok: boolean;
  status: number | null;
  latencyMs: number;
  error?: string;
};

type AdminModerationSettingsPanelProps = {
  settings: AdminSettingsMap;
  onSaved: (settings: AdminSettingsMap, callbackBaseUrl?: string) => void;
};

function readPlain(settings: AdminSettingsMap, key: SystemSettingKey): string {
  const entry = settings[key];
  return entry && !entry.isSecret ? entry.value : "";
}

export function AdminModerationSettingsPanel({
  settings,
  onSaved,
}: AdminModerationSettingsPanelProps) {
  const t = useTranslations("admin");
  const [enabled, setEnabled] = useState(
    () => readPlain(settings, "moderation.enabled") === "true",
  );
  const [mode, setMode] = useState<"shadow" | "enforce">(() =>
    readPlain(settings, "moderation.mode") === "enforce" ? "enforce" : "shadow",
  );
  const [apiBaseUrl, setApiBaseUrl] = useState(() =>
    readPlain(settings, "moderation.apiBaseUrl"),
  );
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [modelsCsv, setModelsCsv] = useState(
    () =>
      readPlain(settings, "moderation.models") ||
      "drex-max-v1.2,subq-snap-1.3,jev-1.14.0",
  );
  const [threshold, setThreshold] = useState(
    () => readPlain(settings, "moderation.quarantineThreshold") || "0.8",
  );
  const [minVotes, setMinVotes] = useState(
    () => readPlain(settings, "moderation.minVotes") || "2",
  );
  const [autoArchiveDays, setAutoArchiveDays] = useState(
    () => readPlain(settings, "moderation.autoArchiveDays") || "7",
  );

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResults, setTestResults] = useState<ModelTestResult[] | null>(
    null,
  );
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const apiKeyEntry = settings["moderation.apiKey"];
  const isApiKeyConfigured = Boolean(
    apiKeyEntry?.isSecret && apiKeyEntry.configured,
  );
  const isApiKeyInDb = Boolean(
    apiKeyEntry?.isSecret && apiKeyEntry.source === "db",
  );

  async function handleSave() {
    setSaving(true);
    setFeedback(null);

    const updates: Partial<Record<SystemSettingKey, string | null>> = {
      "moderation.enabled": enabled ? "true" : "false",
      "moderation.mode": mode,
      "moderation.apiBaseUrl": apiBaseUrl.trim() || null,
      "moderation.models": modelsCsv.trim() || null,
      "moderation.quarantineThreshold": threshold.trim() || null,
      "moderation.minVotes": minVotes.trim() || null,
      "moderation.autoArchiveDays": autoArchiveDays.trim() || null,
    };

    if (clearApiKey) {
      updates["moderation.apiKey"] = null;
    } else if (apiKeyDraft.trim().length > 0) {
      updates["moderation.apiKey"] = apiKeyDraft.trim();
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
      const response = await fetch("/api/admin/moderation/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiBaseUrl: apiBaseUrl.trim() || undefined,
          apiKey: apiKeyDraft.trim() || undefined,
          models: modelsCsv.trim() || undefined,
        }),
      });

      const body = (await response.json()) as {
        results?: ModelTestResult[];
        message?: string;
        error?: string;
      };

      if (!response.ok || !body.results) {
        setFeedback({
          type: "error",
          message:
            body.message || body.error || t("moderationSettings.testError"),
        });
        return;
      }

      setTestResults(body.results);
    } catch {
      setFeedback({
        type: "error",
        message: t("moderationSettings.testError"),
      });
    } finally {
      setTesting(false);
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
          <CardTitle>{t("moderationSettings.title")}</CardTitle>
          <CardDescription>
            {t("moderationSettings.description")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="flex items-center justify-between gap-4 rounded-lg border border-border p-3">
            <div className="space-y-0.5">
              <Label htmlFor="moderation-enabled">
                {t("moderationSettings.enabled")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("moderationSettings.enabledDesc")}
              </p>
            </div>
            <Switch
              id="moderation-enabled"
              checked={enabled}
              onCheckedChange={setEnabled}
            />
          </div>

          <div className="space-y-2">
            <Label>{t("moderationSettings.mode")}</Label>
            <div className="grid gap-3 sm:grid-cols-2">
              {(["shadow", "enforce"] as const).map((candidate) => {
                const selected = mode === candidate;
                return (
                  <button
                    key={candidate}
                    type="button"
                    onClick={() => setMode(candidate)}
                    className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors ${
                      selected
                        ? "border-primary bg-primary/5"
                        : "border-border hover:bg-muted/50"
                    }`}
                  >
                    <span className="text-sm font-medium text-foreground">
                      {candidate === "shadow"
                        ? t("moderationSettings.modeShadow")
                        : t("moderationSettings.modeEnforce")}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {candidate === "shadow"
                        ? t("moderationSettings.modeShadowDesc")
                        : t("moderationSettings.modeEnforceDesc")}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="moderation-api-base-url">
                {t("moderationSettings.apiBaseUrl")}
              </Label>
              <Input
                id="moderation-api-base-url"
                value={apiBaseUrl}
                onChange={(event) => setApiBaseUrl(event.target.value)}
                placeholder={t("moderationSettings.apiBaseUrlPlaceholder")}
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="moderation-api-key">
                  {t("moderationSettings.apiKey")}
                </Label>
                {isApiKeyInDb ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setClearApiKey((prev) => {
                        if (!prev) {
                          setApiKeyDraft("");
                        }
                        return !prev;
                      });
                    }}
                    className="gap-1 text-xs"
                  >
                    {clearApiKey ? (
                      <>
                        <Undo2 className="size-3" />
                        {t("common.undoClear")}
                      </>
                    ) : (
                      <>
                        <Trash2 className="size-3" />
                        {t("common.clear")}
                      </>
                    )}
                  </Button>
                ) : null}
              </div>
              <Input
                id="moderation-api-key"
                type="password"
                disabled={clearApiKey}
                value={apiKeyDraft}
                onChange={(event) => {
                  setApiKeyDraft(event.target.value);
                  if (event.target.value.length > 0 && clearApiKey) {
                    setClearApiKey(false);
                  }
                }}
                placeholder={
                  clearApiKey
                    ? t("common.clearPending")
                    : isApiKeyConfigured
                      ? t("common.leaveBlankToKeep")
                      : t("common.enterSecret")
                }
                autoComplete="new-password"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="moderation-models">
              {t("moderationSettings.models")}
            </Label>
            <Input
              id="moderation-models"
              value={modelsCsv}
              onChange={(event) => setModelsCsv(event.target.value)}
              placeholder={t("moderationSettings.modelsPlaceholder")}
              className="font-mono text-xs"
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="moderation-threshold">
                {t("moderationSettings.quarantineThreshold")}
              </Label>
              <Input
                id="moderation-threshold"
                type="number"
                step="0.01"
                min="0.5"
                max="0.99"
                value={threshold}
                onChange={(event) => setThreshold(event.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="moderation-min-votes">
                {t("moderationSettings.minVotes")}
              </Label>
              <Input
                id="moderation-min-votes"
                type="number"
                step="1"
                min="1"
                max="5"
                value={minVotes}
                onChange={(event) => setMinVotes(event.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="moderation-auto-archive-days">
                {t("moderationSettings.autoArchiveDays")}
              </Label>
              <Input
                id="moderation-auto-archive-days"
                type="number"
                step="1"
                min="1"
                max="90"
                value={autoArchiveDays}
                onChange={(event) => setAutoArchiveDays(event.target.value)}
              />
            </div>
          </div>

          <p className="text-xs text-muted-foreground">
            {t("moderationSettings.autoArchiveDaysHint")}
          </p>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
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

            <Button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="gap-2"
            >
              <Save className="size-4" />
              {saving ? t("common.saving") : t("common.save")}
            </Button>
          </div>

          {testResults ? (
            <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
              {testResults.map((item) => (
                <div
                  key={item.model}
                  className="flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <span className="font-mono font-medium text-foreground">
                    {item.model}
                  </span>
                  <div className="flex items-center gap-2">
                    <Badge variant={item.ok ? "default" : "destructive"}>
                      {item.ok
                        ? t("moderationSettings.testSuccess")
                        : t("moderationSettings.testFailed")}
                      {item.status ? ` (${item.status})` : ""}
                    </Badge>
                    <span className="text-muted-foreground">
                      {t("moderationSettings.testLatency", {
                        ms: item.latencyMs,
                      })}
                    </span>
                  </div>
                  {item.error ? (
                    <p className="w-full text-xs text-destructive">
                      {item.error}
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
