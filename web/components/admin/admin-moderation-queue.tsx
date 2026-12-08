"use client";

import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  Info,
  RefreshCw,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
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
  createdAt: string;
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
  onAction: (id: string, action: ReviewAction) => void;
};

function ModerationReviewCard({
  review,
  isBusy,
  onAction,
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
              <span>@{review.user.username}</span>
              <span className="text-sm font-normal text-muted-foreground">
                ({review.user.name})
              </span>
            </CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span>{new Date(review.createdAt).toLocaleString()}</span>
              {review.source ? (
                <span>
                  · {t("moderationQueue.source")}: {review.source}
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
                    className={`gap-1.5 font-normal text-[11px] ${style.className}`}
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
              onClick={() => onAction(review.id, "quarantine")}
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
              onClick={() => onAction(review.id, "approve")}
              className="gap-1.5"
            >
              <CheckCircle2 className="size-3.5" />
              {t("moderationQueue.approveAction")}
            </Button>
          </div>

          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={isBusy}
            onClick={() =>
              onAction(review.id, isArchived ? "unarchive" : "archive")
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
      </CardContent>
    </Card>
  );
}

export function AdminModerationQueue() {
  const t = useTranslations("admin");
  const [statusFilter, setStatusFilter] =
    useState<ReviewStatusFilter>("active");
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
    async (filter: ReviewStatusFilter) => {
      setLoading(true);
      setFeedback(null);
      try {
        const response = await fetch(
          `/api/admin/moderation/reviews?status=${encodeURIComponent(filter)}&limit=50`,
          { cache: "no-store" },
        );
        if (!response.ok) {
          setFeedback({ type: "error", message: t("common.loadFailed") });
          return;
        }
        const body = (await response.json()) as {
          reviews?: ReviewItem[];
          counts?: ReviewCounts | null;
          autoArchiveDays?: number;
        };
        setReviews(body.reviews ?? []);
        if (body.counts !== undefined) {
          setCounts(body.counts);
        }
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
    void loadReviews(statusFilter);
  }, [loadReviews, statusFilter]);

  async function handleAction(id: string, action: ReviewAction) {
    setBusyId(id);
    setFeedback(null);
    try {
      const response = await fetch(`/api/admin/moderation/reviews/${id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });

      const body = (await response.json()) as {
        review?: ReviewItem;
        error?: string;
      };

      if (!response.ok || !body.review) {
        setFeedback({
          type: "error",
          message: body.error || t("moderationQueue.actionFailed"),
        });
        return;
      }

      await loadReviews(statusFilter);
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

  async function handleArchiveResolved() {
    setArchivingBatch(true);
    setFeedback(null);
    try {
      const response = await fetch("/api/admin/moderation/reviews/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "resolved" }),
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

      await loadReviews(statusFilter);
      setFeedback({
        type: "success",
        message:
          body.archivedCount > 0
            ? t("moderationQueue.archiveBatchSuccess", {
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

  return (
    <div className="space-y-4">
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
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleArchiveResolved()}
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
            onClick={() => void loadReviews(statusFilter)}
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

      <div className="flex flex-wrap gap-2">
        {FILTERS.map((filter) => {
          const count = counts ? counts[filter] : null;
          return (
            <Button
              key={filter}
              type="button"
              size="sm"
              variant={statusFilter === filter ? "default" : "outline"}
              onClick={() => setStatusFilter(filter)}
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
            {statusFilter === "active"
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
              onAction={(id, action) => void handleAction(id, action)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
