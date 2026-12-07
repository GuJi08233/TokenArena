"use client";

import { Check, Copy, Save, Trash2, Undo2 } from "lucide-react";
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
import type {
  AdminSettingValueView,
  SystemSettingKey,
} from "@/lib/system-settings";
import type { AdminSettingsMap } from "./admin-dashboard";

type OAuthProviderCardSpec = {
  id: string;
  label: string;
  clientIdKey: SystemSettingKey;
  clientSecretKey: SystemSettingKey;
  baseUrlKey?: SystemSettingKey;
  callbackPath: string;
};

const OAUTH_PROVIDERS: OAuthProviderCardSpec[] = [
  {
    id: "github",
    label: "GitHub",
    clientIdKey: "oauth.github.clientId",
    clientSecretKey: "oauth.github.clientSecret",
    callbackPath: "/api/auth/callback/github",
  },
  {
    id: "google",
    label: "Google",
    clientIdKey: "oauth.google.clientId",
    clientSecretKey: "oauth.google.clientSecret",
    callbackPath: "/api/auth/callback/google",
  },
  {
    id: "discord",
    label: "Discord",
    clientIdKey: "oauth.discord.clientId",
    clientSecretKey: "oauth.discord.clientSecret",
    callbackPath: "/api/auth/callback/discord",
  },
  {
    id: "gitlab",
    label: "GitLab",
    clientIdKey: "oauth.gitlab.clientId",
    clientSecretKey: "oauth.gitlab.clientSecret",
    baseUrlKey: "oauth.gitlab.baseUrl",
    callbackPath: "/api/auth/oauth2/callback/gitlab",
  },
  {
    id: "linuxdo",
    label: "Linux.do",
    clientIdKey: "oauth.linuxdo.clientId",
    clientSecretKey: "oauth.linuxdo.clientSecret",
    callbackPath: "/api/auth/oauth2/callback/linuxdo",
  },
  {
    id: "watcha",
    label: "Watcha",
    clientIdKey: "oauth.watcha.clientId",
    clientSecretKey: "oauth.watcha.clientSecret",
    callbackPath: "/api/auth/oauth2/callback/watcha",
  },
];

const PLAIN_KEYS: SystemSettingKey[] = [
  "auth.mode",
  "oauth.github.clientId",
  "oauth.google.clientId",
  "oauth.discord.clientId",
  "oauth.gitlab.baseUrl",
  "oauth.gitlab.clientId",
  "oauth.linuxdo.clientId",
  "oauth.watcha.clientId",
  "integrations.gaSecret",
  "integrations.clarityId",
  "integrations.wechatOpenAppId",
];

const SECRET_KEYS: SystemSettingKey[] = [
  "oauth.github.clientSecret",
  "oauth.google.clientSecret",
  "oauth.discord.clientSecret",
  "oauth.gitlab.clientSecret",
  "oauth.linuxdo.clientSecret",
  "oauth.watcha.clientSecret",
  "integrations.wechatOpenAppSecret",
];

function getPlainValue(
  settings: AdminSettingsMap,
  key: SystemSettingKey,
): string {
  const entry = settings[key];
  return entry && !entry.isSecret ? entry.value : "";
}

function getProviderSourceBadge(
  clientIdView: AdminSettingValueView,
  secretView: AdminSettingValueView,
): "db" | "env" | "none" {
  const hasId = !clientIdView.isSecret && clientIdView.value.length > 0;
  const hasSecret = secretView.isSecret && secretView.configured;
  if (!hasId && !hasSecret) {
    return "none";
  }
  if (clientIdView.source === "db" || secretView.source === "db") {
    return "db";
  }
  if (clientIdView.source === "env" || secretView.source === "env") {
    return "env";
  }
  return "none";
}

type AdminSettingsPanelProps = {
  settings: AdminSettingsMap;
  callbackBaseUrl: string;
  onSaved: (settings: AdminSettingsMap, callbackBaseUrl?: string) => void;
};

export function AdminSettingsPanel({
  settings,
  callbackBaseUrl,
  onSaved,
}: AdminSettingsPanelProps) {
  const t = useTranslations("admin");
  const [plainDraft, setPlainDraft] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const key of PLAIN_KEYS) {
      initial[key] = getPlainValue(settings, key);
    }
    return initial;
  });
  const [secretDraft, setSecretDraft] = useState<Record<string, string>>({});
  const [clearedSecrets, setClearedSecrets] = useState<Record<string, boolean>>(
    {},
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const effectiveBase =
    callbackBaseUrl ||
    (typeof window !== "undefined" ? window.location.origin : "");

  async function handleCopyCallback(id: string, url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current));
      }, 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  function updatePlain(key: SystemSettingKey, value: string) {
    setPlainDraft((prev) => ({ ...prev, [key]: value }));
  }

  function updateSecret(key: SystemSettingKey, value: string) {
    setSecretDraft((prev) => ({ ...prev, [key]: value }));
    if (value.length > 0 && clearedSecrets[key]) {
      setClearedSecrets((prev) => ({ ...prev, [key]: false }));
    }
  }

  function toggleClearSecret(key: SystemSettingKey) {
    setClearedSecrets((prev) => {
      const next = !prev[key];
      if (next) {
        setSecretDraft((draft) => ({ ...draft, [key]: "" }));
      }
      return { ...prev, [key]: next };
    });
  }

  async function handleSave() {
    setSaving(true);
    setFeedback(null);

    const updates: Partial<Record<SystemSettingKey, string | null>> = {};
    for (const key of PLAIN_KEYS) {
      const nextValue = (plainDraft[key] ?? "").trim();
      const currentValue = getPlainValue(settings, key);
      if (nextValue !== currentValue) {
        updates[key] = nextValue === "" ? null : nextValue;
      }
    }

    for (const key of SECRET_KEYS) {
      if (clearedSecrets[key]) {
        updates[key] = null;
      } else {
        const nextSecret = (secretDraft[key] ?? "").trim();
        if (nextSecret.length > 0) {
          updates[key] = nextSecret;
        }
      }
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
      const refreshedPlain: Record<string, string> = {};
      for (const key of PLAIN_KEYS) {
        refreshedPlain[key] = getPlainValue(body.settings, key);
      }
      setPlainDraft(refreshedPlain);
      setSecretDraft({});
      setClearedSecrets({});
      setFeedback({ type: "success", message: t("common.saved") });
    } catch {
      setFeedback({ type: "error", message: t("common.saveFailed") });
    } finally {
      setSaving(false);
    }
  }

  const authMode = plainDraft["auth.mode"] || "self-hosted";
  const authModeSource = settings["auth.mode"]?.source ?? "default";

  return (
    <div className="space-y-6">
      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "default"}>
          <AlertDescription>{feedback.message}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle>{t("auth.modeTitle")}</CardTitle>
              <CardDescription>{t("auth.modeDescription")}</CardDescription>
            </div>
            <Badge variant={authModeSource === "db" ? "default" : "secondary"}>
              {t(`sources.${authModeSource}`)}
            </Badge>
          </div>
        </CardHeader>
        <CardContent>
          <div className="grid gap-3 sm:grid-cols-2">
            {(["self-hosted", "production"] as const).map((mode) => {
              const selected = authMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  onClick={() => updatePlain("auth.mode", mode)}
                  className={`flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors ${
                    selected
                      ? "border-primary bg-primary/5"
                      : "border-border hover:bg-muted/50"
                  }`}
                >
                  <span className="text-sm font-medium text-foreground">
                    {mode === "self-hosted"
                      ? t("auth.modeSelfHosted")
                      : t("auth.modeProduction")}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {mode === "self-hosted"
                      ? t("auth.modeSelfHostedDesc")
                      : t("auth.modeProductionDesc")}
                  </span>
                </button>
              );
            })}
          </div>
        </CardContent>
      </Card>

      <div className="space-y-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">
            {t("auth.oauthTitle")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t("auth.oauthDescription")}
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          {OAUTH_PROVIDERS.map((provider) => {
            const idView = settings[provider.clientIdKey];
            const secretView = settings[provider.clientSecretKey];
            const badgeSource = getProviderSourceBadge(idView, secretView);
            const callbackUrl = `${effectiveBase}${provider.callbackPath}`;
            const isSecretConfigured =
              secretView?.isSecret && secretView.configured;
            const isSecretInDb =
              secretView?.isSecret && secretView.source === "db";
            const isMarkedClear = Boolean(
              clearedSecrets[provider.clientSecretKey],
            );

            return (
              <Card key={provider.id}>
                <CardHeader>
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle>{provider.label}</CardTitle>
                    <Badge
                      variant={
                        badgeSource === "db"
                          ? "default"
                          : badgeSource === "env"
                            ? "secondary"
                            : "outline"
                      }
                    >
                      {t(`sources.${badgeSource}`)}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  {provider.baseUrlKey ? (
                    <div className="space-y-1.5">
                      <Label htmlFor={`setting-${provider.baseUrlKey}`}>
                        {t("auth.baseUrl")}
                      </Label>
                      <Input
                        id={`setting-${provider.baseUrlKey}`}
                        value={plainDraft[provider.baseUrlKey] ?? ""}
                        onChange={(event) =>
                          updatePlain(
                            provider.baseUrlKey as SystemSettingKey,
                            event.target.value,
                          )
                        }
                        placeholder={t("auth.baseUrlPlaceholder")}
                      />
                    </div>
                  ) : null}

                  <div className="space-y-1.5">
                    <Label htmlFor={`setting-${provider.clientIdKey}`}>
                      {t("auth.clientId")}
                    </Label>
                    <Input
                      id={`setting-${provider.clientIdKey}`}
                      value={plainDraft[provider.clientIdKey] ?? ""}
                      onChange={(event) =>
                        updatePlain(provider.clientIdKey, event.target.value)
                      }
                      autoComplete="off"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor={`setting-${provider.clientSecretKey}`}>
                        {t("auth.clientSecret")}
                      </Label>
                      {isSecretInDb ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            toggleClearSecret(provider.clientSecretKey)
                          }
                          className="gap-1 text-xs"
                        >
                          {isMarkedClear ? (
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
                      id={`setting-${provider.clientSecretKey}`}
                      type="password"
                      value={secretDraft[provider.clientSecretKey] ?? ""}
                      disabled={isMarkedClear}
                      onChange={(event) =>
                        updateSecret(
                          provider.clientSecretKey,
                          event.target.value,
                        )
                      }
                      placeholder={
                        isMarkedClear
                          ? t("common.clearPending")
                          : isSecretConfigured
                            ? t("common.leaveBlankToKeep")
                            : t("common.enterSecret")
                      }
                      autoComplete="new-password"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label>{t("auth.callbackUrl")}</Label>
                    <div className="flex items-center gap-2">
                      <Input
                        readOnly
                        value={callbackUrl}
                        className="font-mono text-xs text-muted-foreground"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          handleCopyCallback(provider.id, callbackUrl)
                        }
                        className="shrink-0 gap-1.5"
                      >
                        {copiedId === provider.id ? (
                          <>
                            <Check className="size-3.5" />
                            {t("common.copied")}
                          </>
                        ) : (
                          <>
                            <Copy className="size-3.5" />
                            {t("common.copy")}
                          </>
                        )}
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t("auth.integrationsTitle")}</CardTitle>
          <CardDescription>{t("auth.integrationsDescription")}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="setting-integrations.gaSecret">
              {t("auth.gaSecret")}
            </Label>
            <Input
              id="setting-integrations.gaSecret"
              value={plainDraft["integrations.gaSecret"] ?? ""}
              onChange={(event) =>
                updatePlain("integrations.gaSecret", event.target.value)
              }
              autoComplete="off"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="setting-integrations.clarityId">
              {t("auth.clarityId")}
            </Label>
            <Input
              id="setting-integrations.clarityId"
              value={plainDraft["integrations.clarityId"] ?? ""}
              onChange={(event) =>
                updatePlain("integrations.clarityId", event.target.value)
              }
              autoComplete="off"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="setting-integrations.wechatOpenAppId">
              {t("auth.wechatOpenAppId")}
            </Label>
            <Input
              id="setting-integrations.wechatOpenAppId"
              value={plainDraft["integrations.wechatOpenAppId"] ?? ""}
              onChange={(event) =>
                updatePlain("integrations.wechatOpenAppId", event.target.value)
              }
              autoComplete="off"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="setting-integrations.wechatOpenAppSecret">
                {t("auth.wechatOpenAppSecret")}
              </Label>
              {settings["integrations.wechatOpenAppSecret"]?.isSecret &&
              settings["integrations.wechatOpenAppSecret"].source === "db" ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    toggleClearSecret("integrations.wechatOpenAppSecret")
                  }
                  className="gap-1 text-xs"
                >
                  {clearedSecrets["integrations.wechatOpenAppSecret"] ? (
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
              id="setting-integrations.wechatOpenAppSecret"
              type="password"
              disabled={Boolean(
                clearedSecrets["integrations.wechatOpenAppSecret"],
              )}
              value={secretDraft["integrations.wechatOpenAppSecret"] ?? ""}
              onChange={(event) =>
                updateSecret(
                  "integrations.wechatOpenAppSecret",
                  event.target.value,
                )
              }
              placeholder={
                clearedSecrets["integrations.wechatOpenAppSecret"]
                  ? t("common.clearPending")
                  : settings["integrations.wechatOpenAppSecret"]?.isSecret &&
                      settings["integrations.wechatOpenAppSecret"].configured
                    ? t("common.leaveBlankToKeep")
                    : t("common.enterSecret")
              }
              autoComplete="new-password"
            />
          </div>
        </CardContent>
      </Card>

      <div className="flex justify-end">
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
    </div>
  );
}
