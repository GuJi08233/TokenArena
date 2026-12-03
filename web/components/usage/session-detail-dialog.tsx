"use client";

import { Check, Copy } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  formatDateTime,
  formatDuration,
  formatPercentage,
  formatUsdAmount,
  getCacheHitRate,
} from "@/lib/usage/format";
import { getUsageSourceLabel } from "@/lib/usage/sources";
import type { UsageSessionRow } from "@/lib/usage/types";
import { cn } from "@/lib/utils";

type SessionDetailDialogProps = {
  session: UsageSessionRow | null;
  timezone: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

function DetailRow({
  label,
  value,
  valueTitle,
  valueClassName,
}: {
  label: string;
  value: ReactNode;
  valueTitle?: string;
  valueClassName?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span
        title={valueTitle}
        className={cn(
          "min-w-0 truncate text-right font-medium text-foreground",
          valueClassName,
        )}
      >
        {value}
      </span>
    </div>
  );
}

export function SessionDetailDialog({
  session,
  timezone,
  open,
  onOpenChange,
}: SessionDetailDialogProps) {
  const locale = useLocale();
  const t = useTranslations("usage.sessions");
  const [copiedSessionId, setCopiedSessionId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopySessionId = useCallback(async () => {
    if (!session) {
      return;
    }

    try {
      await navigator.clipboard.writeText(session.sessionHash);
      setCopiedSessionId(session.id);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedSessionId(null);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      setCopiedSessionId(null);
    }
  }, [session]);

  if (!session) {
    return null;
  }

  const isCopied = copiedSessionId === session.id;
  const sourceLabel = getUsageSourceLabel(session.source);
  const modelLabel = session.primaryModel || "—";
  const cacheHitRate = getCacheHitRate(session);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] max-w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden border border-border/70 bg-card p-0 shadow-2xl sm:max-w-lg">
        <DialogHeader className="shrink-0 border-b border-border/60 px-6 py-4">
          <DialogTitle>{t("detail.title")}</DialogTitle>
          <DialogDescription className="truncate">
            {`${sourceLabel} · ${modelLabel}`}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-auto space-y-4 overflow-y-auto px-6 py-4">
          <section className="space-y-2.5 rounded-xl border border-border/60 bg-muted/20 px-4 py-3 text-sm">
            <h3 className="text-xs font-medium text-muted-foreground">
              {t("detail.sections.basic")}
            </h3>
            <div className="space-y-2">
              <DetailRow
                label={t("detail.startedAt")}
                value={formatDateTime(session.firstMessageAt, timezone, locale)}
                valueClassName="tabular-nums"
              />
              <DetailRow
                label={t("detail.endedAt")}
                value={formatDateTime(session.lastMessageAt, timezone, locale)}
                valueClassName="tabular-nums"
              />
              <DetailRow label={t("table.tool")} value={sourceLabel} />
              <DetailRow
                label={t("table.model")}
                value={modelLabel}
                valueTitle={session.primaryModel || undefined}
              />
              <DetailRow
                label={t("table.project")}
                value={session.projectLabel}
                valueTitle={session.projectLabel}
              />
              <DetailRow
                label={t("table.device")}
                value={session.deviceLabel}
                valueTitle={session.deviceLabel}
              />
              <div className="flex items-center justify-between gap-4">
                <span className="shrink-0 text-muted-foreground">
                  {t("detail.sessionId")}
                </span>
                <div className="flex min-w-0 items-center gap-1">
                  <span
                    title={session.sessionHash}
                    className="truncate font-mono text-xs font-medium text-foreground"
                  >
                    {session.sessionHash}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={
                      isCopied
                        ? t("detail.copiedSessionId")
                        : t("detail.copySessionId")
                    }
                    onClick={() => void handleCopySessionId()}
                  >
                    {isCopied ? (
                      <Check className="size-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="size-3.5" />
                    )}
                  </Button>
                </div>
              </div>
            </div>
          </section>

          <section className="space-y-2.5 rounded-xl border border-border/60 bg-muted/20 px-4 py-3 text-sm tabular-nums">
            <h3 className="text-xs font-medium text-muted-foreground">
              {t("detail.sections.tokens")}
            </h3>
            <div className="space-y-2">
              <DetailRow
                label={t("table.input")}
                value={session.inputTokens.toLocaleString(locale)}
              />
              <DetailRow
                label={t("table.output")}
                value={session.outputTokens.toLocaleString(locale)}
              />
              {session.reasoningTokens > 0 ? (
                <DetailRow
                  label={t("table.reasoning")}
                  value={session.reasoningTokens.toLocaleString(locale)}
                />
              ) : null}
              <DetailRow
                label={t("detail.cacheRead")}
                value={session.cachedTokens.toLocaleString(locale)}
              />
              <DetailRow
                label={t("table.cacheCreation")}
                value={session.cacheCreationTokens.toLocaleString(locale)}
              />
              <div className="space-y-2 border-t border-border/60 pt-2.5">
                <DetailRow
                  label={t("detail.totalTokens")}
                  value={session.totalTokens.toLocaleString(locale)}
                  valueClassName="font-semibold"
                />
                {cacheHitRate !== null ? (
                  <DetailRow
                    label={t("table.cacheHitRate")}
                    value={formatPercentage(cacheHitRate, locale)}
                  />
                ) : null}
              </div>
            </div>
          </section>

          <section className="space-y-2.5 rounded-xl border border-border/60 bg-muted/20 px-4 py-3 text-sm tabular-nums">
            <h3 className="text-xs font-medium text-muted-foreground">
              {t("detail.sections.activity")}
            </h3>
            <div className="space-y-2">
              <DetailRow
                label={t("table.cost")}
                value={
                  session.estimatedCostUsd != null
                    ? formatUsdAmount(session.estimatedCostUsd, locale)
                    : "—"
                }
                valueClassName="font-semibold"
              />
              <DetailRow
                label={t("detail.activeTime")}
                value={formatDuration(session.activeSeconds)}
              />
              <DetailRow
                label={t("detail.totalTime")}
                value={formatDuration(session.durationSeconds)}
              />
              <DetailRow
                label={t("detail.messages")}
                value={session.messageCount.toLocaleString(locale)}
              />
              <DetailRow
                label={t("detail.userMessages")}
                value={session.userMessageCount.toLocaleString(locale)}
              />
            </div>
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
