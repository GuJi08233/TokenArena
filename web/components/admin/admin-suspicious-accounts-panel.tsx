"use client";

import {
  CheckCircle2,
  ExternalLink,
  LayoutDashboard,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldBan,
  X,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { type FormEvent, useCallback, useEffect, useState } from "react";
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
import { buildAdminUserUsageHref } from "@/components/usage/filter-query";
import { Link } from "@/i18n/navigation";
import type {
  SuspiciousAccountCounts,
  SuspiciousAccountFilter,
  SuspiciousAccountItem,
} from "@/lib/moderation/suspicious-accounts";

type AdminSuspiciousAccountsPanelProps = {
  onInspectUserReviews: (username: string) => void;
};

const FILTERS: SuspiciousAccountFilter[] = [
  "pending",
  "recommended",
  "excluded",
  "all",
];

const PAGE_SIZE = 50;

export function AdminSuspiciousAccountsPanel({
  onInspectUserReviews,
}: AdminSuspiciousAccountsPanelProps) {
  const t = useTranslations("admin");
  const [filter, setFilter] = useState<SuspiciousAccountFilter>("pending");
  const [searchInput, setSearchInput] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [accounts, setAccounts] = useState<SuspiciousAccountItem[]>([]);
  const [counts, setCounts] = useState<SuspiciousAccountCounts | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const loadAccounts = useCallback(
    async (
      currentFilter: SuspiciousAccountFilter,
      query: string,
      pageOffset: number,
    ) => {
      setLoading(true);
      setFeedback(null);
      try {
        const params = new URLSearchParams({
          filter: currentFilter,
          limit: String(PAGE_SIZE),
        });
        if (pageOffset > 0) {
          params.set("offset", String(pageOffset));
        }
        if (query.trim()) {
          params.set("q", query.trim());
        }
        const response = await fetch(
          `/api/admin/moderation/suspicious-accounts?${params.toString()}`,
          { cache: "no-store" },
        );
        if (!response.ok) {
          setFeedback({ type: "error", message: t("common.loadFailed") });
          return;
        }
        const body = (await response.json()) as {
          accounts?: SuspiciousAccountItem[];
          counts?: SuspiciousAccountCounts;
          total?: number;
          hasMore?: boolean;
        };
        const loaded = body.accounts ?? [];
        setAccounts(loaded);
        if (body.counts) {
          setCounts(body.counts);
        }
        setTotal(
          typeof body.total === "number"
            ? body.total
            : pageOffset + loaded.length,
        );
        setHasMore(Boolean(body.hasMore));
      } catch {
        setFeedback({ type: "error", message: t("common.loadFailed") });
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    void loadAccounts(filter, activeQuery, offset);
  }, [activeQuery, filter, loadAccounts, offset]);

  function handleSelectFilter(nextFilter: SuspiciousAccountFilter) {
    setFilter(nextFilter);
    setOffset(0);
  }

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setOffset(0);
    setActiveQuery(searchInput.trim());
  }

  function handleClearSearch() {
    setSearchInput("");
    setActiveQuery("");
    setOffset(0);
  }

  async function handleToggleWholeAccountExclusion(
    item: SuspiciousAccountItem,
  ) {
    setBusyUserId(item.user.id);
    setFeedback(null);
    const nextExcluded = !item.isWholeAccountExcluded;
    try {
      const response = await fetch(`/api/admin/users/${item.user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          leaderboardExcluded: nextExcluded,
          exclusionReason: nextExcluded
            ? "Reviewed from suspicious accounts list"
            : undefined,
        }),
      });
      const body = (await response.json()) as {
        user?: unknown;
        error?: string;
      };
      if (!response.ok || !body.user) {
        setFeedback({
          type: "error",
          message: body.error || t("suspiciousAccounts.actionFailed"),
        });
        return;
      }

      await loadAccounts(filter, activeQuery, offset);
      setFeedback({
        type: "success",
        message: nextExcluded
          ? t("suspiciousAccounts.excludedSuccess", {
              username: item.user.username,
            })
          : t("suspiciousAccounts.restoredSuccess", {
              username: item.user.username,
            }),
      });
    } catch {
      setFeedback({
        type: "error",
        message: t("suspiciousAccounts.actionFailed"),
      });
    } finally {
      setBusyUserId(null);
    }
  }

  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">
            {t("suspiciousAccounts.title")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t("suspiciousAccounts.description")}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadAccounts(filter, activeQuery, offset)}
          disabled={loading}
          className="gap-1.5"
        >
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          {t("common.refresh")}
        </Button>
      </div>

      <p className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        {t("suspiciousAccounts.policyHint")}
      </p>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {FILTERS.map((itemFilter) => {
            const count = counts ? counts[itemFilter] : null;
            return (
              <Button
                key={itemFilter}
                type="button"
                size="sm"
                variant={filter === itemFilter ? "default" : "outline"}
                onClick={() => handleSelectFilter(itemFilter)}
                className="gap-1.5"
              >
                <span>{t(`suspiciousAccounts.filters.${itemFilter}`)}</span>
                {count !== null ? (
                  <span className="rounded-full bg-background/20 px-1.5 text-[11px] tabular-nums opacity-80">
                    {count}
                  </span>
                ) : null}
              </Button>
            );
          })}
        </div>

        <form
          onSubmit={handleSearchSubmit}
          className="flex w-full flex-wrap items-center gap-2 sm:w-auto"
        >
          <div className="relative min-w-52 flex-1 sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder={t("suspiciousAccounts.searchPlaceholder")}
              className="h-8 pl-8 text-xs"
            />
          </div>
          <Button type="submit" variant="secondary" size="sm">
            {t("suspiciousAccounts.searchButton")}
          </Button>
          {activeQuery ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleClearSearch}
              className="gap-1"
            >
              <X className="size-3.5" />
              {t("suspiciousAccounts.clearSearch")}
            </Button>
          ) : null}
        </form>
      </div>

      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "default"}>
          <AlertDescription>{feedback.message}</AlertDescription>
        </Alert>
      ) : null}

      {loading ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            {t("common.loading")}
          </CardContent>
        </Card>
      ) : accounts.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            {t("suspiciousAccounts.empty")}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {accounts.map((item) => {
            const isBusy = busyUserId === item.user.id;
            const maxProbPct = Math.round(item.maxQuarantineProb * 100);
            return (
              <Card key={item.user.id}>
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                        <span>@{item.user.username}</span>
                        <span className="text-sm font-normal text-muted-foreground">
                          ({item.user.name})
                        </span>
                      </CardTitle>
                      <CardDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                        <span>{item.user.email}</span>
                        <span>
                          · {t("suspiciousAccounts.registeredAt")}:{" "}
                          {new Date(item.user.createdAt).toLocaleDateString()}
                        </span>
                      </CardDescription>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {item.recommendedWholeExclude ? (
                        <Badge variant="destructive" className="gap-1">
                          <ShieldAlert className="size-3" />
                          {t("suspiciousAccounts.recommendedBadge")}
                        </Badge>
                      ) : null}
                      {item.isWholeAccountExcluded ? (
                        <Badge variant="destructive">
                          {t("suspiciousAccounts.wholeExcludedBadge")}
                        </Badge>
                      ) : null}
                      {item.activeWindowExclusionsCount > 0 ? (
                        <Badge variant="outline">
                          {t("suspiciousAccounts.windowExclusionsBadge", {
                            count: item.activeWindowExclusionsCount,
                          })}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                </CardHeader>

                <CardContent className="space-y-4">
                  <div className="grid gap-2 rounded-lg border border-border/60 bg-muted/20 p-3 text-xs sm:grid-cols-2 lg:grid-cols-5">
                    <div>
                      <p className="text-muted-foreground">
                        {t("suspiciousAccounts.metrics.fraudQuarantined")}
                      </p>
                      <p className="font-medium tabular-nums">
                        {item.fraudQuarantinedCount}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">
                        {t("suspiciousAccounts.metrics.totalQuarantined")}
                      </p>
                      <p className="font-medium tabular-nums">
                        {item.quarantinedCount}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">
                        {t("suspiciousAccounts.metrics.maxProb")}
                      </p>
                      <p className="font-medium tabular-nums">{maxProbPct}%</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">
                        {t("suspiciousAccounts.metrics.pendingReviews")}
                      </p>
                      <p className="font-medium tabular-nums">
                        {item.pendingReviewCount}
                      </p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">
                        {t("suspiciousAccounts.metrics.latestAnomaly")}
                      </p>
                      <p className="font-medium tabular-nums">
                        {item.latestReviewAt
                          ? new Date(item.latestReviewAt).toLocaleString()
                          : "—"}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={
                        item.isWholeAccountExcluded ? "outline" : "destructive"
                      }
                      disabled={isBusy}
                      onClick={() =>
                        void handleToggleWholeAccountExclusion(item)
                      }
                      className="gap-1.5"
                    >
                      {item.isWholeAccountExcluded ? (
                        <>
                          <CheckCircle2 className="size-3.5" />
                          {t("suspiciousAccounts.restoreAccountAction")}
                        </>
                      ) : (
                        <>
                          <ShieldBan className="size-3.5" />
                          {t("suspiciousAccounts.excludeAccountAction")}
                        </>
                      )}
                    </Button>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        asChild
                        size="sm"
                        variant="outline"
                        className="gap-1.5"
                      >
                        <Link href={buildAdminUserUsageHref(item.user.id)}>
                          <LayoutDashboard className="size-3.5" />
                          {t("suspiciousAccounts.viewDashboardAction")}
                        </Link>
                      </Button>

                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => onInspectUserReviews(item.user.username)}
                        className="gap-1.5 text-muted-foreground hover:text-foreground"
                      >
                        <ExternalLink className="size-3.5" />
                        {t("suspiciousAccounts.inspectReviewsAction", {
                          count: item.totalReviewCount,
                        })}
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}

          {total > PAGE_SIZE || offset > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground">
              <span>
                {t("suspiciousAccounts.paginationSummary", {
                  page: currentPage,
                  totalPages,
                  total,
                })}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={loading || offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                >
                  {t("suspiciousAccounts.prevPage")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={loading || !hasMore}
                  onClick={() => setOffset(offset + PAGE_SIZE)}
                >
                  {t("suspiciousAccounts.nextPage")}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
