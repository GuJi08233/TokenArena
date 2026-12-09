"use client";

import { ArrowLeft, ExternalLink, LayoutDashboard, Shield } from "lucide-react";
import Image from "next/image";
import { useTranslations } from "next-intl";

import { AdminUserSwitcher } from "@/components/admin/admin-user-switcher";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import type { ProjectMode } from "@/lib/usage/types";

export type AdminUserUsageTarget = {
  id: string;
  name: string;
  username: string;
  email: string;
  image: string | null;
  isEffectiveAdmin: boolean;
  publicProfileEnabled: boolean;
  isWholeAccountExcluded: boolean;
  activeExclusionsCount: number;
  timezone: string;
  projectMode: ProjectMode;
};

type AdminUserUsageBannerProps = {
  targetUser: AdminUserUsageTarget;
  isViewingSelf: boolean;
};

function getInitial(value: string) {
  return value.trim().charAt(0).toUpperCase() || "?";
}

export function AdminUserUsageBanner({
  targetUser,
  isViewingSelf,
}: AdminUserUsageBannerProps) {
  const t = useTranslations("admin.userUsage");
  const profileHref = `/u/${encodeURIComponent(targetUser.username)}`;

  return (
    <section
      aria-label={t("bannerAriaLabel")}
      className="flex flex-col gap-3 rounded-xl border border-amber-500/35 bg-amber-500/5 px-4 py-3 shadow-xs dark:bg-amber-500/10 lg:flex-row lg:items-center lg:justify-between"
    >
      <div className="flex min-w-0 items-start gap-3 sm:items-center">
        {targetUser.image ? (
          <Image
            src={targetUser.image}
            alt={targetUser.name}
            width={40}
            height={40}
            className="size-10 shrink-0 rounded-full border border-border/60 object-cover"
            unoptimized
          />
        ) : (
          <div className="inline-flex size-10 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background text-sm font-semibold text-foreground">
            {getInitial(targetUser.name || targetUser.username)}
          </div>
        )}

        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              variant="outline"
              className="gap-1 border-amber-500/50 bg-amber-500/15 text-amber-800 dark:text-amber-300"
            >
              <Shield className="size-3" />
              {t("adminViewBadge")}
            </Badge>
            <h1 className="truncate text-sm font-semibold text-foreground sm:text-base">
              {targetUser.name}
            </h1>
            <span className="truncate text-xs text-muted-foreground sm:text-sm">
              @{targetUser.username}
            </span>
            {isViewingSelf ? (
              <Badge variant="secondary">{t("viewingSelfBadge")}</Badge>
            ) : null}
            {targetUser.isEffectiveAdmin ? (
              <Badge variant="default">{t("roleAdmin")}</Badge>
            ) : null}
            {!targetUser.publicProfileEnabled ? (
              <Badge variant="outline">{t("privateProfileBadge")}</Badge>
            ) : null}
            {targetUser.isWholeAccountExcluded ? (
              <Badge variant="destructive">{t("excludedBadge")}</Badge>
            ) : targetUser.activeExclusionsCount > 0 ? (
              <Badge variant="outline">
                {t("partialExclusionsBadge", {
                  count: targetUser.activeExclusionsCount,
                })}
              </Badge>
            ) : null}
          </div>

          <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span className="truncate">{targetUser.email}</span>
            <span>·</span>
            <span>{t("timezoneLabel", { timezone: targetUser.timezone })}</span>
            <span>·</span>
            <span>
              {t("projectModeLabel", {
                mode: t(`projectModes.${targetUser.projectMode}`),
              })}
            </span>
          </p>
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <AdminUserSwitcher activeUserId={targetUser.id} mode="switch" />
        <Button asChild variant="outline" size="sm" className="h-8 gap-1.5">
          <Link href={profileHref}>
            <ExternalLink className="size-3.5" />
            <span>{t("viewProfileAction")}</span>
          </Link>
        </Button>
        <Button asChild variant="outline" size="sm" className="h-8 gap-1.5">
          <Link href="/usage">
            <LayoutDashboard className="size-3.5" />
            <span>{t("myDashboardAction")}</span>
          </Link>
        </Button>
        <Button asChild variant="ghost" size="sm" className="h-8 gap-1.5">
          <Link href="/admin?tab=users">
            <ArrowLeft className="size-3.5" />
            <span>{t("backToAdminAction")}</span>
          </Link>
        </Button>
      </div>
    </section>
  );
}
