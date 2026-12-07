"use client";

import { CheckCircle2, RefreshCw, ShieldBan } from "lucide-react";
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

type ReviewStatusFilter =
  | "all"
  | "pending_review"
  | "shadow"
  | "quarantined"
  | "approved";

type ProviderResultEntry = {
  model?: string;
  verdict?: string;
  quarantineProb?: number;
  probability?: number;
  error?: string;
};

type ReviewItem = {
  id: string;
  userId: string;
  source: string | null;
  windowStart: string | null;
  windowEnd: string | null;
  triggeredReason: string;
  status: Exclude<ReviewStatusFilter, "all">;
  consensusVerdict: string;
  maxQuarantineProb: number;
  votesQuarantine: number;
  modelCount: number;
  featuresJson: unknown;
  providerResultsJson: unknown;
  reviewNote: string | null;
  createdAt: string;
  user: {
    id: string;
    name: string;
    username: string;
    image: string | null;
  };
};

const FILTERS: ReviewStatusFilter[] = [
  "all",
  "pending_review",
  "shadow",
  "quarantined",
  "approved",
];

function extractProviderResults(raw: unknown): ProviderResultEntry[] {
  if (Array.isArray(raw)) {
    return raw.filter(
      (entry): entry is ProviderResultEntry =>
        Boolean(entry) && typeof entry === "object",
    );
  }
  return [];
}

function getStatusBadgeVariant(
  status: ReviewItem["status"],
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

export function AdminModerationQueue() {
  const t = useTranslations("admin");
  const [statusFilter, setStatusFilter] = useState<ReviewStatusFilter>("all");
  const [reviews, setReviews] = useState<ReviewItem[]>([]);
  const [loading, setLoading] = useState(true);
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
        const body = (await response.json()) as { reviews?: ReviewItem[] };
        setReviews(body.reviews ?? []);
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

  async function handleAction(id: string, action: "quarantine" | "approve") {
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

      setReviews((prev) =>
        prev
          .map((item) => (item.id === id ? (body.review as ReviewItem) : item))
          .filter(
            (item) => statusFilter === "all" || item.status === statusFilter,
          ),
      );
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

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">
            {t("moderationQueue.title")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t("moderationQueue.description")}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadReviews(statusFilter)}
          disabled={loading}
          className="gap-1.5"
        >
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          {t("common.refresh")}
        </Button>
      </div>

      <div className="flex flex-wrap gap-2">
        {FILTERS.map((filter) => (
          <Button
            key={filter}
            type="button"
            size="sm"
            variant={statusFilter === filter ? "default" : "outline"}
            onClick={() => setStatusFilter(filter)}
          >
            {t(`moderationQueue.filters.${filter}`)}
          </Button>
        ))}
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
            {t("moderationQueue.empty")}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {reviews.map((review) => {
            const providerResults = extractProviderResults(
              review.providerResultsJson,
            );
            const isBusy = busyId === review.id;
            return (
              <Card key={review.id}>
                <CardHeader>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <CardTitle className="flex flex-wrap items-center gap-2">
                        <span>@{review.user.username}</span>
                        <span className="text-sm font-normal text-muted-foreground">
                          ({review.user.name})
                        </span>
                      </CardTitle>
                      <CardDescription>
                        {t("moderationQueue.reason")}: {review.triggeredReason}
                        {review.source
                          ? ` · ${t("moderationQueue.source")}: ${review.source}`
                          : ""}
                      </CardDescription>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={getStatusBadgeVariant(review.status)}>
                        {t(`moderationQueue.filters.${review.status}`)}
                      </Badge>
                      <Badge
                        variant={
                          review.consensusVerdict === "quarantine"
                            ? "destructive"
                            : "secondary"
                        }
                      >
                        {review.consensusVerdict}
                      </Badge>
                    </div>
                  </div>
                </CardHeader>

                <CardContent className="space-y-4">
                  <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
                    <span>
                      {t("moderationQueue.votes", {
                        votes: review.votesQuarantine,
                        total: review.modelCount,
                      })}
                    </span>
                    <span>
                      {t("moderationQueue.maxProb", {
                        prob: review.maxQuarantineProb.toFixed(3),
                      })}
                    </span>
                    <span>{new Date(review.createdAt).toLocaleString()}</span>
                  </div>

                  {providerResults.length > 0 ? (
                    <div className="space-y-1.5">
                      <p className="text-xs font-medium text-muted-foreground">
                        {t("moderationQueue.modelBreakdown")}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {providerResults.map((entry, idx) => {
                          const prob =
                            typeof entry.quarantineProb === "number"
                              ? entry.quarantineProb
                              : typeof entry.probability === "number"
                                ? entry.probability
                                : null;
                          const label = entry.model || `model-${idx + 1}`;
                          return (
                            <Badge
                              key={`${review.id}-${label}`}
                              variant={
                                entry.verdict === "quarantine"
                                  ? "destructive"
                                  : "outline"
                              }
                              className="font-mono text-[11px]"
                            >
                              {label}: {entry.verdict ?? entry.error ?? "ok"}
                              {prob !== null ? ` (${prob.toFixed(2)})` : ""}
                            </Badge>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  <details className="rounded-lg border border-border bg-muted/30 p-3 text-xs">
                    <summary className="cursor-pointer font-medium text-foreground">
                      {t("moderationQueue.featuresSummary")}
                    </summary>
                    <pre className="mt-2 max-h-64 overflow-auto font-mono text-[11px] text-muted-foreground">
                      {JSON.stringify(review.featuresJson, null, 2)}
                    </pre>
                  </details>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={isBusy || review.status === "quarantined"}
                      onClick={() => void handleAction(review.id, "quarantine")}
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
                      onClick={() => void handleAction(review.id, "approve")}
                      className="gap-1.5"
                    >
                      <CheckCircle2 className="size-3.5" />
                      {t("moderationQueue.approveAction")}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
