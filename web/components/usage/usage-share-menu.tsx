"use client";

import {
  Award,
  Check,
  Copy,
  ReceiptText,
  Share2,
  Sparkles,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";

import { ShareBadgesDialog } from "@/components/social/share-badges-dialog";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Link } from "@/i18n/navigation";
import { getDefaultAnnualSummaryYear } from "@/lib/annual";
import type { UsageShareCardData } from "@/lib/usage/share-card";

const UsageShareDialog = dynamic(
  () =>
    import("@/components/usage/share-dialog").then(
      (mod) => mod.UsageShareDialog,
    ),
  { ssr: false },
);

type UsageShareMenuProps = {
  username: string;
  publicProfileEnabled: boolean;
  appUrl: string;
  usageReportShareData?: UsageShareCardData | null;
  heatmapMarkdown?: string | null;
};

/**
 * Consolidates receipt export, README badges, and activity markdown copy into
 * a single compact toolbar menu.
 */
export function UsageShareMenu({
  username,
  publicProfileEnabled,
  appUrl,
  usageReportShareData,
  heatmapMarkdown,
}: UsageShareMenuProps) {
  const tFilters = useTranslations("usage.filters");
  const tShare = useTranslations("usage.share");
  const tBadges = useTranslations("usage.badges");
  const tProfile = useTranslations("social.profile");
  const defaultAnnualYear = getDefaultAnnualSummaryYear();

  const [menuOpen, setMenuOpen] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [badgesOpen, setBadgesOpen] = useState(false);
  const [markdownCopied, setMarkdownCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyMarkdown = useCallback(async () => {
    if (!heatmapMarkdown) {
      return;
    }

    try {
      await navigator.clipboard.writeText(heatmapMarkdown);
      setMarkdownCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setMarkdownCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      setMarkdownCopied(false);
    }
  }, [heatmapMarkdown]);

  return (
    <>
      <Popover open={menuOpen} onOpenChange={setMenuOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5"
          >
            <Share2 className="size-3.5" />
            <span>{tFilters("share")}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-56 p-1.5">
          <div className="flex flex-col gap-0.5">
            <Button
              asChild
              variant="ghost"
              size="sm"
              className="h-8 w-full justify-start gap-2 font-normal"
              onClick={() => {
                setMenuOpen(false);
              }}
            >
              <Link href={`/annual/${defaultAnnualYear}`}>
                <Sparkles className="size-4 text-muted-foreground" />
                <span>
                  {tShare("annualSummary", { year: defaultAnnualYear })}
                </span>
              </Link>
            </Button>

            {usageReportShareData ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 w-full justify-start gap-2 font-normal"
                onClick={() => {
                  setMenuOpen(false);
                  setReceiptOpen(true);
                }}
              >
                <ReceiptText className="size-4 text-muted-foreground" />
                <span>{tShare("title")}</span>
              </Button>
            ) : null}

            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 w-full justify-start gap-2 font-normal"
              onClick={() => {
                setMenuOpen(false);
                setBadgesOpen(true);
              }}
            >
              <Award className="size-4 text-muted-foreground" />
              <span>{tBadges("title")}</span>
            </Button>

            {heatmapMarkdown ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 w-full justify-start gap-2 font-normal"
                onClick={() => void handleCopyMarkdown()}
              >
                {markdownCopied ? (
                  <Check className="size-4 text-emerald-500" />
                ) : (
                  <Copy className="size-4 text-muted-foreground" />
                )}
                <span>
                  {markdownCopied
                    ? tProfile("copiedHeatmapMarkdown")
                    : tProfile("copyHeatmapMarkdown")}
                </span>
              </Button>
            ) : null}
          </div>
        </PopoverContent>
      </Popover>

      {usageReportShareData ? (
        <UsageShareDialog
          data={usageReportShareData}
          appOrigin={appUrl}
          defaultTemplate="receipt"
          open={receiptOpen}
          onOpenChange={setReceiptOpen}
          trigger={null}
        />
      ) : null}

      <ShareBadgesDialog
        username={username}
        publicProfileEnabled={publicProfileEnabled}
        appUrl={appUrl}
        open={badgesOpen}
        onOpenChange={setBadgesOpen}
        trigger={null}
      />
    </>
  );
}
