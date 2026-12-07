"use client";

import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  formatDateTime,
  formatPercentage,
  formatTokenCount,
  formatUsdAmount,
  getCacheHitRate,
} from "@/lib/usage/format";
import { getUsageSourceLabel } from "@/lib/usage/sources";
import type { UsageSessionRow } from "@/lib/usage/types";
import { CollapsibleSection } from "./collapsible-section";
import { SessionDetailDialog } from "./session-detail-dialog";

const PAGE_SIZE = 20;

function buildPageRange(
  current: number,
  total: number,
): ({ type: "ellipsis"; key: string } | { type: "page"; value: number })[] {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => ({
      type: "page" as const,
      value: i + 1,
    }));
  }
  const pages: (
    | { type: "ellipsis"; key: string }
    | { type: "page"; value: number }
  )[] = [{ type: "page", value: 1 }];
  if (current > 3) {
    pages.push({ type: "ellipsis", key: "start" });
  }
  for (
    let i = Math.max(2, current - 1);
    i <= Math.min(total - 1, current + 1);
    i++
  ) {
    pages.push({ type: "page", value: i });
  }
  if (current < total - 2) {
    pages.push({ type: "ellipsis", key: "end" });
  }
  pages.push({ type: "page", value: total });
  return pages;
}

type SessionsSectionProps = {
  sessions: UsageSessionRow[];
  totalCount?: number;
  timezone: string;
  defaultOpen?: boolean;
};

export function SessionsSection({
  sessions,
  totalCount,
  timezone,
  defaultOpen = false,
}: SessionsSectionProps) {
  const locale = useLocale();
  const t = useTranslations("usage.sessions");
  const tCommon = useTranslations("common");

  const totalPages = Math.max(1, Math.ceil(sessions.length / PAGE_SIZE));
  const sessionsSignature = useMemo(
    () =>
      `${sessions.length}:${sessions[0]?.id ?? ""}:${sessions.at(-1)?.id ?? ""}`,
    [sessions],
  );
  const [pageState, setPageState] = useState({
    signature: sessionsSignature,
    page: 1,
  });
  const activePage =
    pageState.signature === sessionsSignature ? pageState.page : 1;
  const clampedPage = Math.min(activePage, totalPages);
  const setPage = (nextPage: number) =>
    setPageState({ signature: sessionsSignature, page: nextPage });
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null,
  );

  const selectedSession = useMemo(
    () =>
      selectedSessionId
        ? (sessions.find((session) => session.id === selectedSessionId) ?? null)
        : null,
    [sessions, selectedSessionId],
  );

  const pagedSessions = useMemo(
    () =>
      sessions.slice((clampedPage - 1) * PAGE_SIZE, clampedPage * PAGE_SIZE),
    [sessions, clampedPage],
  );

  const pages = useMemo(
    () => buildPageRange(clampedPage, totalPages),
    [clampedPage, totalPages],
  );

  const countLabel =
    totalCount != null && totalCount > sessions.length
      ? t("countTruncated", { shown: sessions.length, total: totalCount })
      : t("count", { count: sessions.length });

  return (
    <CollapsibleSection
      title={t("title")}
      description={t("description")}
      countLabel={countLabel}
      defaultOpen={defaultOpen}
      contentClassName="pt-5"
    >
      {sessions.length === 0 ? (
        <div className="flex min-h-32 items-center rounded-xl border border-dashed px-4 text-sm text-muted-foreground">
          {t("empty")}
        </div>
      ) : (
        <>
          <div className="overflow-hidden rounded-xl border border-border/60">
            <Table className="min-w-[760px]">
              <TableHeader>
                <TableRow>
                  <TableHead>{t("table.startedAt")}</TableHead>
                  <TableHead>{t("table.tool")}</TableHead>
                  <TableHead>{t("table.model")}</TableHead>
                  <TableHead>{t("table.project")}</TableHead>
                  <TableHead>{t("table.device")}</TableHead>
                  <TableHead className="text-right">
                    {t("table.tokens")}
                  </TableHead>
                  <TableHead className="text-right">
                    {t("table.cost")}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pagedSessions.map((session) => {
                  const cacheHitRate = getCacheHitRate(session);
                  const startedAtText = formatDateTime(
                    session.firstMessageAt,
                    timezone,
                    locale,
                  );

                  return (
                    <TableRow
                      key={session.id}
                      className="cursor-pointer transition-colors hover:bg-muted/50"
                      onClick={() => setSelectedSessionId(session.id)}
                    >
                      <TableCell className="align-top tabular-nums">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedSessionId(session.id);
                          }}
                          aria-label={t("detail.openFor", {
                            time: startedAtText,
                          })}
                          className="cursor-pointer rounded-sm text-left font-medium underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        >
                          {startedAtText}
                        </button>
                      </TableCell>
                      <TableCell className="align-top font-medium">
                        {getUsageSourceLabel(session.source)}
                      </TableCell>
                      <TableCell
                        className="max-w-[200px] align-top"
                        title={session.primaryModel || undefined}
                      >
                        <div className="truncate font-medium">
                          {session.primaryModel || "—"}
                        </div>
                      </TableCell>
                      <TableCell
                        className="max-w-[220px] align-top"
                        title={session.projectLabel}
                      >
                        <div className="truncate font-medium">
                          {session.projectLabel}
                        </div>
                      </TableCell>
                      <TableCell
                        className="max-w-[200px] align-top"
                        title={session.deviceLabel}
                      >
                        <div className="truncate">{session.deviceLabel}</div>
                      </TableCell>
                      <TableCell className="align-top text-right tabular-nums">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              onClick={(e) => e.stopPropagation()}
                              className="cursor-help rounded-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                            >
                              {formatTokenCount(session.totalTokens, locale)}
                            </button>
                          </TooltipTrigger>
                          <TooltipContent align="end" side="left">
                            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
                              <div className="text-background/75">
                                {t("table.input")}
                              </div>
                              <div className="text-right font-medium">
                                {formatTokenCount(session.inputTokens, locale)}
                              </div>
                              <div className="text-background/75">
                                {t("table.output")}
                              </div>
                              <div className="text-right font-medium">
                                {formatTokenCount(session.outputTokens, locale)}
                              </div>
                              {session.reasoningTokens > 0 && (
                                <>
                                  <div className="text-background/75">
                                    {t("table.reasoning")}
                                  </div>
                                  <div className="text-right font-medium">
                                    {formatTokenCount(
                                      session.reasoningTokens,
                                      locale,
                                    )}
                                  </div>
                                </>
                              )}
                              {session.cachedTokens > 0 && (
                                <>
                                  <div className="text-background/75">
                                    {t("table.cache")}
                                  </div>
                                  <div className="text-right font-medium">
                                    {formatTokenCount(
                                      session.cachedTokens,
                                      locale,
                                    )}
                                  </div>
                                </>
                              )}
                              {session.cacheCreationTokens > 0 && (
                                <>
                                  <div className="text-background/75">
                                    {t("table.cacheCreation")}
                                  </div>
                                  <div className="text-right font-medium">
                                    {formatTokenCount(
                                      session.cacheCreationTokens,
                                      locale,
                                    )}
                                  </div>
                                </>
                              )}
                              {cacheHitRate !== null && (
                                <>
                                  <div className="text-background/75">
                                    {t("table.cacheHitRate")}
                                  </div>
                                  <div className="text-right font-medium">
                                    {formatPercentage(cacheHitRate, locale)}
                                  </div>
                                </>
                              )}
                            </div>
                          </TooltipContent>
                        </Tooltip>
                      </TableCell>
                      <TableCell className="align-top text-right tabular-nums">
                        {session.estimatedCostUsd != null
                          ? formatUsdAmount(session.estimatedCostUsd, locale)
                          : "—"}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          {totalPages > 1 && (
            <div className="mt-4 flex justify-center">
              <Pagination aria-label={tCommon("pagination.label")}>
                <PaginationContent>
                  <PaginationItem>
                    <PaginationPrevious
                      href={clampedPage <= 1 ? undefined : "#"}
                      text={t("pagination.prev")}
                      aria-disabled={clampedPage <= 1 || undefined}
                      tabIndex={clampedPage <= 1 ? -1 : undefined}
                      onClick={(e: React.MouseEvent) => {
                        e.preventDefault();
                        if (clampedPage > 1) setPage(clampedPage - 1);
                      }}
                      className={
                        clampedPage <= 1
                          ? "pointer-events-none opacity-50"
                          : "cursor-pointer"
                      }
                    />
                  </PaginationItem>
                  {pages.map((p) =>
                    p.type === "ellipsis" ? (
                      <PaginationItem key={p.key}>
                        <PaginationEllipsis
                          label={tCommon("pagination.morePages")}
                        />
                      </PaginationItem>
                    ) : (
                      <PaginationItem key={p.value}>
                        <PaginationLink
                          href="#"
                          isActive={p.value === clampedPage}
                          onClick={(e: React.MouseEvent) => {
                            e.preventDefault();
                            if (p.value !== clampedPage) setPage(p.value);
                          }}
                          className="cursor-pointer"
                        >
                          {p.value}
                        </PaginationLink>
                      </PaginationItem>
                    ),
                  )}
                  <PaginationItem>
                    <PaginationNext
                      href={clampedPage >= totalPages ? undefined : "#"}
                      text={t("pagination.next")}
                      aria-disabled={clampedPage >= totalPages || undefined}
                      tabIndex={clampedPage >= totalPages ? -1 : undefined}
                      onClick={(e: React.MouseEvent) => {
                        e.preventDefault();
                        if (clampedPage < totalPages) setPage(clampedPage + 1);
                      }}
                      className={
                        clampedPage >= totalPages
                          ? "pointer-events-none opacity-50"
                          : "cursor-pointer"
                      }
                    />
                  </PaginationItem>
                </PaginationContent>
              </Pagination>
            </div>
          )}
          <SessionDetailDialog
            session={selectedSession}
            timezone={timezone}
            open={selectedSession !== null}
            onOpenChange={(open) => {
              if (!open) {
                setSelectedSessionId(null);
              }
            }}
          />
        </>
      )}
    </CollapsibleSection>
  );
}
