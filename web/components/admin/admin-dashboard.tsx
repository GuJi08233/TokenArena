"use client";

import {
  DollarSign,
  KeyRound,
  ShieldAlert,
  ShieldCheck,
  Users,
  UserX,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type {
  AdminSettingValueView,
  SystemSettingKey,
} from "@/lib/system-settings";
import { AdminModerationQueue } from "./admin-moderation-queue";
import { AdminModerationSettingsPanel } from "./admin-moderation-settings-panel";
import { AdminPricingPanel } from "./admin-pricing-panel";
import { AdminSettingsPanel } from "./admin-settings-panel";
import { AdminSuspiciousAccountsPanel } from "./admin-suspicious-accounts-panel";
import { AdminUsersPanel } from "./admin-users-panel";

type AdminTab =
  | "auth"
  | "pricing"
  | "moderationSettings"
  | "moderationQueue"
  | "suspiciousAccounts"
  | "users";

export type AdminSettingsMap = Record<SystemSettingKey, AdminSettingValueView>;

type AdminDashboardProps = {
  initialSettings: AdminSettingsMap;
  callbackBaseUrl: string;
  currentUserId: string;
  initialTab?: AdminTab;
};

export function AdminDashboard({
  initialSettings,
  callbackBaseUrl,
  currentUserId,
  initialTab = "auth",
}: AdminDashboardProps) {
  const t = useTranslations("admin");
  const [activeTab, setActiveTab] = useState<AdminTab>(initialTab);
  const [queueInitialQuery, setQueueInitialQuery] = useState("");
  const [settings, setSettings] = useState<AdminSettingsMap>(initialSettings);
  const [resolvedCallbackBase, setResolvedCallbackBase] =
    useState(callbackBaseUrl);

  const tabs: Array<{
    id: AdminTab;
    label: string;
    icon: typeof KeyRound;
  }> = [
    { id: "auth", label: t("tabs.auth"), icon: KeyRound },
    { id: "pricing", label: t("tabs.pricing"), icon: DollarSign },
    {
      id: "moderationSettings",
      label: t("tabs.moderationSettings"),
      icon: ShieldCheck,
    },
    {
      id: "moderationQueue",
      label: t("tabs.moderationQueue"),
      icon: ShieldAlert,
    },
    {
      id: "suspiciousAccounts",
      label: t("tabs.suspiciousAccounts"),
      icon: UserX,
    },
    { id: "users", label: t("tabs.users"), icon: Users },
  ];

  function handleInspectUserReviews(username: string) {
    setQueueInitialQuery(username);
    setActiveTab("moderationQueue");
  }

  function handleSettingsUpdated(
    nextSettings: AdminSettingsMap,
    nextCallbackBaseUrl?: string,
  ) {
    setSettings(nextSettings);
    if (nextCallbackBaseUrl) {
      setResolvedCallbackBase(nextCallbackBaseUrl);
    }
  }

  return (
    <div className="min-w-0 space-y-6">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          {t("page.title")}
        </h1>
        <p className="text-sm text-muted-foreground">{t("page.description")}</p>
      </div>

      <div
        role="tablist"
        aria-label={t("page.title")}
        className="flex flex-wrap gap-2 border-b border-border/60 pb-3"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <Button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              variant={isActive ? "default" : "outline"}
              size="sm"
              onClick={() => setActiveTab(tab.id)}
              className="gap-2"
            >
              <Icon className="size-4" />
              {tab.label}
            </Button>
          );
        })}
      </div>

      <div className="min-w-0">
        {activeTab === "auth" ? (
          <AdminSettingsPanel
            settings={settings}
            callbackBaseUrl={resolvedCallbackBase}
            onSaved={handleSettingsUpdated}
          />
        ) : null}

        {activeTab === "pricing" ? (
          <AdminPricingPanel
            settings={settings}
            onSaved={handleSettingsUpdated}
          />
        ) : null}

        {activeTab === "moderationSettings" ? (
          <AdminModerationSettingsPanel
            settings={settings}
            onSaved={handleSettingsUpdated}
          />
        ) : null}

        {activeTab === "moderationQueue" ? (
          <AdminModerationQueue initialQuery={queueInitialQuery} />
        ) : null}

        {activeTab === "suspiciousAccounts" ? (
          <AdminSuspiciousAccountsPanel
            onInspectUserReviews={handleInspectUserReviews}
          />
        ) : null}

        {activeTab === "users" ? (
          <AdminUsersPanel currentUserId={currentUserId} />
        ) : null}
      </div>
    </div>
  );
}
