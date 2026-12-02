"use client";

import { ChevronDown, RefreshCw, Terminal } from "lucide-react";
import { useTranslations } from "next-intl";
import {
  type ReactNode,
  useEffect,
  useId,
  useState,
  useTransition,
} from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { useLocalStorageFlag } from "@/hooks/use-local-storage-flag";
import { useRouter } from "@/i18n/navigation";
import { cn } from "@/lib/utils";

/**
 * The CLI daemon uploads every 30 minutes by default, but `syncInterval` can
 * be far shorter. A minute keeps such a stream visible without re-running the
 * dashboard queries on every tick of a clock.
 */
export const AUTO_REFRESH_INTERVAL_MS = 60 * 1000;

export const AUTO_REFRESH_STORAGE_KEY = "tokenarena:usage:auto-refresh";

type RefreshControlsProps = {
  lastSyncedAt?: string | null;
  lastSyncedText?: string;
  cliSetupSlot?: ReactNode;
};

function formatSyncSummary(
  lastSyncedAt: string | null | undefined,
  nowMs: number | null,
  t: ReturnType<typeof useTranslations<"usage.filters">>,
  fallbackSyncedText?: string,
): string {
  if (!lastSyncedAt) {
    return fallbackSyncedText || t("noSyncYet");
  }

  if (nowMs === null) {
    return t("syncedLabel");
  }

  const parsed = Date.parse(lastSyncedAt);
  if (Number.isNaN(parsed)) {
    return t("syncedLabel");
  }

  const diffSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSeconds < 60) {
    return t("syncedJustNow");
  }

  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) {
    return t("syncedMinutesAgo", { count: diffMinutes });
  }

  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) {
    return t("syncedHoursAgo", { count: diffHours });
  }

  const diffDays = Math.floor(diffHours / 24);
  return t("syncedDaysAgo", { count: diffDays });
}

/**
 * Compact sync indicator + refresh button. Clicking the sync label opens a
 * popover for auto-refresh cadence and the optional CLI setup modal.
 */
export function RefreshControls({
  lastSyncedAt,
  lastSyncedText,
  cliSetupSlot,
}: RefreshControlsProps) {
  const t = useTranslations("usage.filters");
  const tCli = useTranslations("usage.cliSetup");
  const { refresh } = useRouter();
  const [isPending, startTransition] = useTransition();
  const [autoRefresh, setAutoRefresh] = useLocalStorageFlag(
    AUTO_REFRESH_STORAGE_KEY,
  );
  const [syncOpen, setSyncOpen] = useState(false);
  const [cliDialogOpen, setCliDialogOpen] = useState(false);
  const [nowMs, setNowMs] = useState<number | null>(null);
  const switchId = useId();

  useEffect(() => {
    if (!lastSyncedAt) {
      return;
    }

    const immediateTimer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, 0);
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);

    return () => {
      window.clearTimeout(immediateTimer);
      window.clearInterval(interval);
    };
  }, [lastSyncedAt]);

  useEffect(() => {
    if (!autoRefresh) {
      return;
    }

    // Also runs when the tab comes back into view, so a hidden tab catches up
    // at once instead of waiting for its next tick.
    const tick = () => {
      if (document.visibilityState !== "hidden") {
        startTransition(() => {
          refresh();
        });
      }
    };
    const interval = setInterval(tick, AUTO_REFRESH_INTERVAL_MS);
    document.addEventListener("visibilitychange", tick);

    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [autoRefresh, refresh]);

  const syncSummary = formatSyncSummary(lastSyncedAt, nowMs, t, lastSyncedText);
  const autoRefreshHint = t("autoRefreshHint", {
    seconds: AUTO_REFRESH_INTERVAL_MS / 1000,
  });

  return (
    <>
      <div className="inline-flex h-8 shrink-0 items-center overflow-hidden rounded-lg border border-border/70 bg-background/80">
        <Popover open={syncOpen} onOpenChange={setSyncOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              title={lastSyncedText ?? syncSummary}
              className="inline-flex h-full items-center gap-2 px-2.5 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  autoRefresh
                    ? "bg-emerald-500"
                    : lastSyncedAt
                      ? "bg-muted-foreground/45"
                      : "bg-amber-500/70",
                )}
              />
              <span className="max-w-[140px] truncate">{syncSummary}</span>
              <ChevronDown className="size-3.5 shrink-0 opacity-60" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-72 gap-3 p-3">
            <div className="space-y-1">
              <div className="text-xs font-medium text-foreground">
                {lastSyncedText ?? t("noSyncYet")}
              </div>
              <p className="text-xs text-muted-foreground">{autoRefreshHint}</p>
            </div>

            <div
              className="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/25 px-3 py-2"
              title={autoRefreshHint}
            >
              <Label
                htmlFor={switchId}
                className="cursor-pointer text-sm font-normal text-foreground"
              >
                {t("autoRefresh")}
              </Label>
              <Switch
                id={switchId}
                size="sm"
                checked={autoRefresh}
                onCheckedChange={setAutoRefresh}
              />
            </div>

            {cliSetupSlot ? (
              <div className="border-t border-border/60 pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start gap-2 font-normal"
                  onClick={() => {
                    setSyncOpen(false);
                    setCliDialogOpen(true);
                  }}
                >
                  <Terminal className="size-4 text-muted-foreground" />
                  <span>{t("cliSetupAction")}</span>
                </Button>
              </div>
            ) : null}
          </PopoverContent>
        </Popover>

        <span className="h-4 w-px bg-border/70" aria-hidden="true" />

        <button
          type="button"
          disabled={isPending}
          aria-label={t("refresh")}
          title={t("refresh")}
          className="inline-flex h-full w-8 items-center justify-center text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
          onClick={() => {
            startTransition(() => {
              refresh();
            });
          }}
        >
          <RefreshCw className={cn("size-3.5", isPending && "animate-spin")} />
        </button>
      </div>

      {cliSetupSlot ? (
        <Dialog open={cliDialogOpen} onOpenChange={setCliDialogOpen}>
          <DialogContent className="max-h-[85vh] max-w-[calc(100vw-2rem)] overflow-y-auto sm:max-w-2xl">
            <DialogHeader>
              <DialogTitle>{tCli("title")}</DialogTitle>
              <DialogDescription>{tCli("description")}</DialogDescription>
            </DialogHeader>
            {cliSetupSlot}
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
