"use client";

import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  Info,
  LayoutDashboard,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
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
import type { ModerationVerdict } from "@/lib/moderation/decision-client";
import {
  extractReviewExplanation,
  formatCompactTokenCount,
  type ReviewDiagnosticSignal,
} from "@/lib/moderation/explain-review";

type ReviewStatus = "pending_review" | "shadow" | "quarantined" | "approved";

type ReviewStatusFilter =
  | "active"
  | "pending_review"
  | "shadow"
  | "quarantined"
  | "archived";

type ReviewCounts = {
  active: number;
  pending_review: number;
  shadow: number;
  quarantined: number;
  approved: number;
  archived: number;
};

type ReviewItem = {
  id: string;
  inputHash: string | null;
  userId: string;
  source: string | null;
  windowStart: string | null;
  windowEnd: string | null;
  triggeredReason: string;
  status: ReviewStatus;
  consensusVerdict: string;
  maxQuarantineProb: number;
  votesQuarantine: number;
  modelCount: number;
  featuresJson: unknown;
  providerResultsJson: unknown;
  reviewNote: string | null;
  archivedAt: string | null;
  updatedAt: string;
  user: {
    id: string;
    name: string;
    username: string;
    image: string | null;
  };
};

type ReviewAction = "quarantine" | "approve" | "archive" | "unarchive";

const FILTERS: ReviewStatusFilter[] = [
  "active",
  "pending_review",
  "shadow",
  "quarantined",
  "archived",
];

function getStatusBadgeVariant(
  status: ReviewStatus,
): "default" | "secondary" | "destructive" | "outline" {
  switch (status) {
    case "quarantined":
      return "destructive";
    case "pending_review":
      return "default";
    case "approved":
      return "secondary";
    default:
      return "outline";
  }
}

function getVerdictBadgeStyle(verdict: ModerationVerdict): {
  variant: "default" | "secondary" | "destructive" | "outline";
  className: string;
} {
  switch (verdict) {
    case "suspected_fraud":
      return { variant: "destructive", className: "" };
    case "parser_bug":
      return {
        variant: "outline",
        className:
          "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300",
      };
    case "legitimate":
      return {
        variant: "outline",
        className:
          "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
      };
    default:
      return { variant: "secondary", className: "" };
  }
}

function getVerdictBannerClass(verdict: ModerationVerdict): string {
  switch (verdict) {
    case "suspected_fraud":
      return "border-destructive/30 bg-destructive/5 text-foreground";
    case "parser_bug":
      return "border-amber-500/30 bg-amber-500/5 text-foreground";
    case "legitimate":
      return "border-emerald-500/30 bg-emerald-500/5 text-foreground";
    default:
      return "border-border bg-muted/40 text-foreground";
  }
}

function getSignalDotClass(
  severity: ReviewDiagnosticSignal["severity"],
): string {
  switch (severity) {
    case "risk":
      return "bg-destructive";
    case "warn":
      return "bg-amber-500";
    default:
      return "bg-emerald-500";
  }
}

function formatCompactWindow(
  start: string | null,
  end: string | null,
): string | null {
  if (!start && !end) return null;
  const formatShort = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return `${mm}/${dd} ${hh}:${min}`;
  };
  if (start && end && start !== end) {
    return `${formatShort(start)} – ${formatShort(end)}`;
  }
  return formatShort(start ?? end ?? "");
}

function VerdictIcon({ verdict }: { verdict: ModerationVerdict }) {
  switch (verdict) {
    case "suspected_fraud":
      return (
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
      );
    case "parser_bug":
      return (
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-500" />
      );
    case "legitimate":
      return (
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-500" />
      );
    default:
      return <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" />;
  }
}

type ModerationReviewCardProps = {
  review: ReviewItem;
  isBusy: boolean;
  onAction: (review: ReviewItem, action: ReviewAction) => void;
  onFilterUser: (username: string) => void;
};

function ModerationReviewCard({
  review,
  isBusy,
  onAction,
  onFilterUser,
}: ModerationReviewCardProps) {
  const t = useTranslations("admin");
  const explanation = extractReviewExplanation(review);
  const verdictStyle = getVerdictBadgeStyle(explanation.verdict);
  const windowLabel = formatCompactWindow(
    explanation.metrics.windowStart,
    explanation.metrics.windowEnd,
  );
  const maxProbPct = Math.round(review.maxQuarantineProb * 100);
  const isArchived = Boolean(review.archivedAt);
  const heldFeatures =
    review.status === "quarantined" &&
    review.featuresJson !== null &&
    typeof review.featuresJson === "object"
      ? review.featuresJson
      : null;
  const totalGenTokens =
    (explanation.metrics.batchOutputTokens ?? 0) +
    (explanation.metrics.batchReasoningTokens ?? 0);
  const visibleModels = explanation.metrics.models.slice(0, 3);
  const hiddenModelCount = Math.max(
    0,
    explanation.metrics.models.length - visibleModels.length,
  );

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex flex-wrap items-center gap-2 text-base">
              <button
                type="button"
                onClick={() => onFilterUser(review.user.username)}
                title={t("moderationQueue.filterByUserHint")}
                className="cursor-pointer hover:underline"
              >
                @{review.user.username}
              </button>
              <span className="text-sm font-normal text-muted-foreground">
                ({review.user.name})
              </span>
            </CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span>{new Date(review.updatedAt).toLocaleString()}</span>
              {review.source ? (
                <span>
                  · {t("moderationQueue.source")}: {review.source}
                </span>
              ) : null}
              {explanation.metrics.deviceHostname ? (
                <span>
                  · {t("moderationQueue.device")}:{" "}
                  {explanation.metrics.deviceHostname}
                </span>
              ) : null}
              {windowLabel ? (
                <span>
                  · {t("moderationQueue.window")}: {windowLabel}
                </span>
              ) : null}
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={getStatusBadgeVariant(review.status)}>
              {t(`moderationQueue.filters.${review.status}`)}
            </Badge>
            <Badge
              variant={verdictStyle.variant}
              className={verdictStyle.className}
            >
              {t(`moderationQueue.verdicts.${explanation.verdict}`)}
            </Badge>
            {isArchived ? (
              <Badge variant="outline" className="text-muted-foreground">
                {t("moderationQueue.archivedBadge")}
              </Badge>
            ) : null}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {heldFeatures && "retainedQuarantine" in heldFeatures && (
          <p className="text-sm font-medium">
            {t("moderationQueue.retainedQuarantine")}
          </p>
        )}
        {heldFeatures && "reassessedWindows" in heldFeatures && (
          <p className="text-sm font-medium">
            {t("moderationQueue.reassessedWindows")}
          </p>
        )}
        <div
          className={`flex items-start gap-2.5 rounded-lg border p-3 text-xs leading-relaxed ${getVerdictBannerClass(explanation.verdict)}`}
        >
          <VerdictIcon verdict={explanation.verdict} />
          <div className="min-w-0 space-y-1">
            <p className="font-medium">
              {t(`moderationQueue.verdictSummary.${explanation.verdict}`)}
            </p>
            <p className="text-muted-foreground">
              {t("moderationQueue.votes", {
                votes: review.votesQuarantine,
                total: review.modelCount,
              })}{" "}
              · {t("moderationQueue.maxProb", { prob: maxProbPct })}
            </p>
          </div>
        </div>

        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">
            {t("moderationQueue.reason")}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {explanation.knownTriggerReasons.map((code) => (
              <Badge key={code} variant="secondary" className="font-normal">
                {t(`moderationQueue.triggers.${code}`)}
              </Badge>
            ))}
            {explanation.unknownTriggerReasons.map((raw) => (
              <Badge
                key={raw}
                variant="outline"
                className="font-mono text-[11px]"
              >
                {raw}
              </Badge>
            ))}
          </div>
        </div>

        {explanation.metrics.batchTotalTokens !== null ||
        explanation.metrics.impliedOutputTokensPerSec !== null ||
        explanation.metrics.bucketCount !== null ? (
          <div className="grid gap-2 rounded-lg border border-border/60 bg-muted/20 p-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
            {explanation.metrics.batchTotalTokens !== null ? (
              <div>
                <p className="text-muted-foreground">
                  {t("moderationQueue.metrics.batchTotal")}
                </p>
                <p className="font-medium tabular-nums">
                  {formatCompactTokenCount(
                    explanation.metrics.batchTotalTokens,
                  )}{" "}
                  Token
                </p>
              </div>
            ) : null}

            {explanation.metrics.batchInputTokens !== null ? (
              <div>
                <p className="text-muted-foreground">
                  {t("moderationQueue.metrics.inputOutput")}
                </p>
                <p className="font-medium tabular-nums">
                  {formatCompactTokenCount(
                    explanation.metrics.batchInputTokens,
                  )}{" "}
                  / {formatCompactTokenCount(totalGenTokens)}
                </p>
              </div>
            ) : null}

            {explanation.metrics.impliedOutputTokensPerSec !== null ? (
              <div>
                <p className="text-muted-foreground">
                  {t("moderationQueue.metrics.speed")}
                </p>
                <p className="font-medium tabular-nums">
                  {Math.round(explanation.metrics.impliedOutputTokensPerSec)}{" "}
                  tok/s
                </p>
              </div>
            ) : null}

            {explanation.metrics.bucketCount !== null ? (
              <div>
                <p className="text-muted-foreground">
                  {t("moderationQueue.metrics.buckets")}
                </p>
                <p className="font-medium tabular-nums">
                  {t("moderationQueue.metrics.bucketsValue", {
                    count: Math.round(explanation.metrics.bucketCount),
                  })}
                </p>
              </div>
            ) : null}

            {visibleModels.length > 0 ? (
              <div className="sm:col-span-2 lg:col-span-4">
                <span className="text-muted-foreground">
                  {t("moderationQueue.metrics.models")}:{" "}
                </span>
                <span className="font-mono text-[11px] text-foreground">
                  {visibleModels.join(", ")}
                  {hiddenModelCount > 0
                    ? ` ${t("moderationQueue.metrics.moreModels", { count: hiddenModelCount })}`
                    : ""}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">
            {t("moderationQueue.analysisTitle")}
          </p>
          {explanation.signals.length > 0 ? (
            <ul className="space-y-1.5 text-xs text-foreground">
              {explanation.signals.map((signal) => (
                <li key={signal.code} className="flex items-start gap-2">
                  <span
                    className={`mt-1.5 size-1.5 shrink-0 rounded-full ${getSignalDotClass(signal.severity)}`}
                  />
                  <span>
                    {t(`moderationQueue.signals.${signal.code}`, signal.params)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t("moderationQueue.noSignalsHint")}
            </p>
          )}
        </div>

        {explanation.modelBreakdown.length > 0 ? (
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">
              {t("moderationQueue.modelBreakdown")}
            </p>
            <div className="flex flex-wrap gap-2">
              {explanation.modelBreakdown.map((entry) => {
                const style = entry.ok
                  ? getVerdictBadgeStyle(entry.verdict)
                  : { variant: "outline" as const, className: "opacity-70" };
                const probPct =
                  entry.shouldQuarantineProb !== null
                    ? Math.round(entry.shouldQuarantineProb * 100)
                    : null;
                return (
                  <Badge
                    key={`${review.id}-${entry.model}`}
                    variant={style.variant}
                    className={`max-w-full gap-1.5 whitespace-normal break-words font-normal text-[11px] ${style.className}`}
                  >
                    <span className="font-mono font-medium">{entry.model}</span>
                    {entry.ok ? (
                      <>
                        <span>
                          · {t(`moderationQueue.verdicts.${entry.verdict}`)}
                        </span>
                        {probPct !== null ? (
                          <span>
                            ·{" "}
                            {t("moderationQueue.modelProb", { prob: probPct })}
                          </span>
                        ) : null}
                        {entry.riskSeverity !== null ? (
                          <span>
                            ·{" "}
                            {t("moderationQueue.modelRisk", {
                              score: Number(entry.riskSeverity.toFixed(1)),
                            })}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      <span>
                        · {t("moderationQueue.modelFailed")}
                        {entry.error ? ` (${entry.error})` : ""}
                      </span>
                    )}
                  </Badge>
                );
              })}
            </div>
          </div>
        ) : null}

        <details className="rounded-lg border border-border/60 bg-muted/20 p-2.5 text-xs">
          <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
            {t("moderationQueue.featuresSummary")}
          </summary>
          <pre className="mt-2 max-h-64 overflow-auto font-mono text-[11px] text-muted-foreground">
            {JSON.stringify(review.featuresJson, null, 2)}
          </pre>
        </details>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={isBusy || review.status === "quarantined"}
              onClick={() => onAction(review, "quarantine")}
              className="gap-1.5"
            >
              <ShieldBan className="size-3.5" />
              {t("moderationQueue.quarantineAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy || review.status === "approved"}
              onClick={() => onAction(review, "approve")}
              className="gap-1.5"
            >
              <CheckCircle2 className="size-3.5" />
              {t("moderationQueue.approveAction")}
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button asChild size="sm" variant="outline" className="gap-1.5">
              <Link
                href={buildAdminUserUsageHref(review.userId, {
                  from: explanation.metrics.windowStart,
                  to: explanation.metrics.windowEnd,
                  source: review.source,
                })}
                title={t("moderationQueue.viewDashboardHint")}
              >
                <LayoutDashboard className="size-3.5" />
                {t("moderationQueue.viewDashboardAction")}
              </Link>
            </Button>

            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isBusy}
              onClick={() =>
                onAction(review, isArchived ? "unarchive" : "archive")
              }
              className="gap-1.5 text-muted-foreground hover:text-foreground"
            >
              {isArchived ? (
                <>
                  <ArchiveRestore className="size-3.5" />
                  {t("moderationQueue.unarchiveAction")}
                </>
              ) : (
                <>
                  <Archive className="size-3.5" />
                  {t("moderationQueue.archiveAction")}
                </>
              )}
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

const PAGE_SIZE = 50;

type AdminModerationQueueProps = {
  initialQuery?: string;
};

export function AdminModerationQueue({
  initialQuery = "",
}: AdminModerationQueueProps) {
  const t = useTranslations("admin");
  const [statusFilter, setStatusFilter] =
    useState<ReviewStatusFilter>("active");
  const [searchInput, setSearchInput] = useState(initialQuery);
  const [activeQuery, setActiveQuery] = useState(initialQuery.trim());
  const [offset, setOffset] = useState(0);

  useEffect(() => {
    const trimmed = initialQuery.trim();
    if (trimmed) {
      setSearchInput(trimmed);
      setActiveQuery(trimmed);
      setOffset(0);
    }
  }, [initialQuery]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [reviews, setReviews] = useState<ReviewItem[]>([]);
  const [counts, setCounts] = useState<ReviewCounts | null>(null);
  const [autoArchiveDays, setAutoArchiveDays] = useState<number>(7);
  const [loading, setLoading] = useState(true);
  const [archivingBatch, setArchivingBatch] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const loadReviews = useCallback(
    async (filter: ReviewStatusFilter, query: string, pageOffset: number) => {
      setLoading(true);
      setFeedback(null);
      try {
        const params = new URLSearchParams({
          status: filter,
          limit: String(PAGE_SIZE),
        });
        if (pageOffset > 0) {
          params.set("offset", String(pageOffset));
        }
        if (query.trim()) {
          params.set("q", query.trim());
        }
        const response = await fetch(
          `/api/admin/moderation/reviews?${params.toString()}`,
          { cache: "no-store" },
        );
        if (!response.ok) {
          setFeedback({ type: "error", message: t("common.loadFailed") });
          return;
        }
        const body = (await response.json()) as {
          reviews?: ReviewItem[];
          counts?: ReviewCounts | null;
          total?: number;
          hasMore?: boolean;
          autoArchiveDays?: number;
        };
        const loaded = body.reviews ?? [];
        setReviews(loaded);
        if (body.counts !== undefined) {
          setCounts(body.counts);
        }
        if (typeof body.total === "number") {
          setTotal(body.total);
        } else {
          setTotal(pageOffset + loaded.length);
        }
        setHasMore(Boolean(body.hasMore));
        if (typeof body.autoArchiveDays === "number") {
          setAutoArchiveDays(body.autoArchiveDays);
        }
      } catch {
        setFeedback({ type: "error", message: t("common.loadFailed") });
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    void loadReviews(statusFilter, activeQuery, offset);
  }, [activeQuery, loadReviews, offset, statusFilter]);

  function handleSelectFilter(filter: ReviewStatusFilter) {
    setStatusFilter(filter);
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

  function handleFilterByUser(username: string) {
    setSearchInput(username);
    setActiveQuery(username);
    setOffset(0);
  }

  async function handleAction(
    { id, inputHash, updatedAt }: ReviewItem,
    action: ReviewAction,
  ) {
    setBusyId(id);
    setFeedback(null);
    try {
      const response = await fetch(`/api/admin/moderation/reviews/${id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, inputHash, updatedAt }),
      });

      const body = (await response.json()) as {
        review?: ReviewItem;
        error?: string;
      };

      if (response.status === 409) {
        await loadReviews(statusFilter, activeQuery, offset);
        setFeedback({
          type: "error",
          message: t("moderationQueue.reviewConflict"),
        });
        return;
      }
      if (!response.ok || !body.review) {
        setFeedback({
          type: "error",
          message: body.error || t("moderationQueue.actionFailed"),
        });
        return;
      }

      await loadReviews(statusFilter, activeQuery, offset);
      setFeedback({
        type: "success",
        message: t("moderationQueue.actionSuccess"),
      });
    } catch {
      setFeedback({
        type: "error",
        message: t("moderationQueue.actionFailed"),
      });
    } finally {
      setBusyId(null);
    }
  }

  async function handleArchiveBatch(
    scope: "resolved" | "all",
    userId?: string,
  ) {
    setArchivingBatch(true);
    setFeedback(null);
    try {
      const response = await fetch("/api/admin/moderation/reviews/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(userId ? { scope, userId } : { scope }),
      });
      const body = (await response.json()) as {
        archivedCount?: number;
        error?: string;
      };
      if (!response.ok || typeof body.archivedCount !== "number") {
        setFeedback({
          type: "error",
          message: body.error || t("moderationQueue.archiveBatchFailed"),
        });
        return;
      }

      setOffset(0);
      await loadReviews(statusFilter, activeQuery, 0);
      setFeedback({
        type: "success",
        message:
          body.archivedCount > 0
            ? userId
              ? t("moderationQueue.archiveUserAllSuccess", {
                  count: body.archivedCount,
                })
              : t("moderationQueue.archiveBatchSuccess", {
                  count: body.archivedCount,
                })
            : t("moderationQueue.archiveBatchNone"),
      });
    } catch {
      setFeedback({
        type: "error",
        message: t("moderationQueue.archiveBatchFailed"),
      });
    } finally {
      setArchivingBatch(false);
    }
  }

  const archivableCount = counts
    ? counts.shadow + counts.quarantined
    : undefined;

  const uniqueUnarchivedUserIds = Array.from(
    new Set(reviews.filter((r) => !r.archivedAt).map((r) => r.userId)),
  );
  const singleFilteredUserId =
    activeQuery.trim().length > 0 &&
    statusFilter !== "archived" &&
    uniqueUnarchivedUserIds.length === 1
      ? uniqueUnarchivedUserIds[0]
      : null;

  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">
            {t("moderationQueue.title")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t("moderationQueue.description")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {singleFilteredUserId ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                void handleArchiveBatch("all", singleFilteredUserId)
              }
              disabled={archivingBatch || loading}
              className="gap-1.5"
            >
              <Archive className="size-3.5" />
              {archivingBatch
                ? t("moderationQueue.archiving")
                : t("moderationQueue.archiveUserAllAction")}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleArchiveBatch("resolved")}
            disabled={archivingBatch || loading || archivableCount === 0}
            className="gap-1.5"
          >
            <Archive className="size-3.5" />
            {archivingBatch
              ? t("moderationQueue.archiving")
              : t("moderationQueue.archiveResolvedAction")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadReviews(statusFilter, activeQuery, offset)}
            disabled={loading}
            className="gap-1.5"
          >
            <RefreshCw
              className={`size-3.5 ${loading ? "animate-spin" : ""}`}
            />
            {t("common.refresh")}
          </Button>
        </div>
      </div>

      <p className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        {t("moderationQueue.autoArchiveHint", { days: autoArchiveDays })}
      </p>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {FILTERS.map((filter) => {
            const count = counts ? counts[filter] : null;
            return (
              <Button
                key={filter}
                type="button"
                size="sm"
                variant={statusFilter === filter ? "default" : "outline"}
                onClick={() => handleSelectFilter(filter)}
                className="gap-1.5"
              >
                <span>{t(`moderationQueue.filters.${filter}`)}</span>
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
              placeholder={t("moderationQueue.searchPlaceholder")}
              className="h-8 pl-8 text-xs"
            />
          </div>
          <Button type="submit" variant="secondary" size="sm">
            {t("moderationQueue.searchButton")}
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
              {t("moderationQueue.clearSearch")}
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
      ) : reviews.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            {statusFilter === "active" && !activeQuery
              ? t("moderationQueue.emptyActive")
              : t("moderationQueue.empty")}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {reviews.map((review) => (
            <ModerationReviewCard
              key={review.id}
              review={review}
              isBusy={busyId === review.id}
              onAction={handleAction}
              onFilterUser={handleFilterByUser}
            />
          ))}

          {total > PAGE_SIZE || offset > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground">
              <span>
                {t("moderationQueue.paginationSummary", {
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
                  {t("moderationQueue.prevPage")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={loading || !hasMore}
                  onClick={() => setOffset(offset + PAGE_SIZE)}
                >
                  {t("moderationQueue.nextPage")}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
