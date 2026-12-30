"use client";

import { ArrowRight, Sparkles, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";

const BANNER_CHANGE_EVENT = "tokenarena:annual-banner-change";

export function getAnnualBannerStorageKey(year: number) {
  return `tokenarena:annual-banner-dismissed:${year}`;
}

function readBannerDismissed(year: number): boolean {
  if (typeof window === "undefined") {
    return false;
  }

  try {
    return window.localStorage.getItem(getAnnualBannerStorageKey(year)) === "1";
  } catch {
    return false;
  }
}

function subscribeBannerState(callback: () => void) {
  if (typeof window === "undefined") {
    return () => {};
  }

  const handler = () => callback();
  window.addEventListener("storage", handler);
  window.addEventListener(BANNER_CHANGE_EVENT, handler);

  return () => {
    window.removeEventListener("storage", handler);
    window.removeEventListener(BANNER_CHANGE_EVENT, handler);
  };
}

export interface AnnualNewYearBannerProps {
  year: number;
}

export function AnnualNewYearBanner({ year }: AnnualNewYearBannerProps) {
  const t = useTranslations("annual.banner");

  const getSnapshot = useCallback(() => readBannerDismissed(year), [year]);
  const isDismissed = useSyncExternalStore(
    subscribeBannerState,
    getSnapshot,
    () => false,
  );

  const handleDismiss = useCallback(() => {
    try {
      window.localStorage.setItem(getAnnualBannerStorageKey(year), "1");
    } catch {
      // Ignore storage quota or private browsing errors.
    }
    window.dispatchEvent(new Event(BANNER_CHANGE_EVENT));
  }, [year]);

  if (isDismissed) {
    return null;
  }

  return (
    <section
      aria-label={t("title", { year })}
      className="relative mb-6 overflow-hidden border border-border/70 bg-[linear-gradient(120deg,#f7efe2_0%,#f3e8d6_55%,#f6ece0_100%)] text-amber-950 dark:border-amber-500/25 dark:bg-[linear-gradient(120deg,#1c080a_0%,#2b0c10_52%,#14090b_100%)] dark:text-amber-50"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 w-1 bg-[linear-gradient(180deg,#dc2626_0%,#f59e0b_100%)]"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-35 dark:opacity-25"
        style={{
          backgroundImage:
            "linear-gradient(rgba(180,83,9,0.08) 1px, transparent 1px), linear-gradient(90deg, rgba(180,83,9,0.08) 1px, transparent 1px)",
          backgroundSize: "28px 28px",
        }}
      />

      <div className="relative flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5">
        <div className="flex min-w-0 items-start gap-3">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center border border-amber-700/25 bg-amber-500/15 text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300">
            <Sparkles className="size-4" aria-hidden="true" />
          </div>
          <div className="min-w-0 space-y-0.5">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.22em] text-red-800 dark:text-amber-300/90">
              {t("eyebrow")}
            </p>
            <h2 className="text-sm font-semibold tracking-tight sm:text-base">
              {t("title", { year })}
            </h2>
            <p className="text-xs text-amber-950/75 dark:text-amber-100/80">
              {t("description")}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 self-end sm:self-center">
          <Button
            asChild
            size="sm"
            className="border border-red-900/20 bg-red-800 text-amber-50 hover:bg-red-900 dark:border-amber-300/35 dark:bg-amber-400 dark:text-amber-950 dark:hover:bg-amber-300"
          >
            <Link href={`/annual/${year}`}>
              <span>{t("cta", { year })}</span>
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Link>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("dismiss")}
            onClick={handleDismiss}
            className="text-amber-950/75 hover:bg-amber-950/10 hover:text-amber-950 dark:text-amber-100/75 dark:hover:bg-white/10 dark:hover:text-amber-50"
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </section>
  );
}
