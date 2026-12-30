"use client";

import {
  AlertCircle,
  Check,
  Code,
  Copy,
  Download,
  ExternalLink,
  Link2,
  Lock,
  Palette,
  Settings,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Link } from "@/i18n/navigation";
import {
  ANNUAL_CARD_TEMPLATES,
  type AnnualCardTemplate,
  type AnnualCardTheme,
  type AnnualSummaryData,
} from "@/lib/annual/types";
import type { AppLocale } from "@/lib/i18n";
import { formatTokenCount } from "@/lib/usage/format";
import { cn } from "@/lib/utils";
import {
  AnnualCardCanvas,
  type AnnualCardPrivacy,
  buildAnnualCardSvgUrl,
  buildAnnualPublicUrl,
} from "./annual-card-canvas";
import { ANNUAL_THEME_LIST, getAnnualThemePalette } from "./annual-themes";

export interface AnnualShareStudioProps {
  summary: AnnualSummaryData;
  isOwner: boolean;
  theme: AnnualCardTheme;
  onThemeChange: (theme: AnnualCardTheme) => void;
  locale: AppLocale;
  appOrigin?: string;
}

type StudioAction = "download" | "copyImage" | "copyLink" | "copyMarkdown";

interface StudioState {
  template: AnnualCardTemplate;
  privacy: AnnualCardPrivacy;
  busyAction: StudioAction | null;
  succeededAction: StudioAction | null;
  isExportReady: boolean;
}

type StudioDispatch =
  | { type: "setTemplate"; template: AnnualCardTemplate }
  | { type: "setHideCost"; hideCost: boolean }
  | { type: "setHideUsername"; hideUsername: boolean }
  | { type: "startAction"; action: StudioAction }
  | { type: "succeedAction"; action: StudioAction }
  | { type: "finishAction" }
  | { type: "clearSucceeded" }
  | { type: "markExportReady" };

const initialStudioState: StudioState = {
  template: "poster",
  privacy: {
    hideCost: false,
    hideUsername: false,
  },
  busyAction: null,
  succeededAction: null,
  isExportReady: false,
};

function studioReducer(
  state: StudioState,
  action: StudioDispatch,
): StudioState {
  switch (action.type) {
    case "setTemplate":
      return { ...state, template: action.template };
    case "setHideCost":
      return {
        ...state,
        privacy: { ...state.privacy, hideCost: action.hideCost },
      };
    case "setHideUsername":
      return {
        ...state,
        privacy: { ...state.privacy, hideUsername: action.hideUsername },
      };
    case "startAction":
      return { ...state, busyAction: action.action };
    case "succeedAction":
      return { ...state, succeededAction: action.action };
    case "finishAction":
      return { ...state, busyAction: null };
    case "clearSucceeded":
      return { ...state, succeededAction: null };
    case "markExportReady":
      return state.isExportReady ? state : { ...state, isExportReady: true };
  }
}

async function renderAnnualCardPng(node: HTMLElement, backgroundColor: string) {
  const { toPng } = await import("html-to-image");

  if ("fonts" in document) {
    await document.fonts.ready;
  }

  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

  const rect = node.getBoundingClientRect();
  const width = Math.max(1, Math.ceil(Math.max(node.scrollWidth, rect.width)));
  const height = Math.max(
    1,
    Math.ceil(Math.max(node.scrollHeight, rect.height)),
  );
  const pixelRatio =
    typeof window !== "undefined" && window.devicePixelRatio
      ? Math.min(window.devicePixelRatio, 2)
      : 2;

  return toPng(node, {
    cacheBust: true,
    pixelRatio,
    width,
    height,
    canvasWidth: Math.ceil(width * pixelRatio),
    canvasHeight: Math.ceil(height * pixelRatio),
    backgroundColor,
  });
}

function AnnualShareControls({
  state,
  theme,
  onThemeChange,
  onTemplateChange,
  onHideCostChange,
  onHideUsernameChange,
  showPrivateNotice,
  canCopyImage,
  xIntentUrl,
  onDownloadPng,
  onCopyPng,
  onCopyLink,
  onCopyMarkdown,
}: {
  state: StudioState;
  theme: AnnualCardTheme;
  onThemeChange: (theme: AnnualCardTheme) => void;
  onTemplateChange: (template: AnnualCardTemplate) => void;
  onHideCostChange: (checked: boolean) => void;
  onHideUsernameChange: (checked: boolean) => void;
  showPrivateNotice: boolean;
  canCopyImage: boolean;
  xIntentUrl: string;
  onDownloadPng: () => void;
  onCopyPng: () => void;
  onCopyLink: () => void;
  onCopyMarkdown: () => void;
}) {
  const t = useTranslations("annual");
  const isBusy = state.busyAction !== null;

  return (
    <Card className="border border-border/70 ring-0">
      <CardContent className="space-y-5 pt-4">
        <div className="space-y-2">
          <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            {t("share.templateLabel")}
          </div>
          <fieldset
            aria-label={t("share.templateLabel")}
            className="grid grid-cols-2 gap-2"
          >
            {ANNUAL_CARD_TEMPLATES.map((item) => {
              const selected = state.template === item;
              return (
                <button
                  key={item}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onTemplateChange(item)}
                  className={cn(
                    "flex flex-col items-start border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "border-foreground bg-foreground text-background"
                      : "border-border/70 bg-background text-foreground hover:bg-muted",
                  )}
                >
                  <span className="text-xs font-semibold">
                    {t(`templates.${item}`)}
                  </span>
                  <span
                    className={cn(
                      "mt-0.5 text-[10px]",
                      selected ? "text-background/75" : "text-muted-foreground",
                    )}
                  >
                    {t(`templateHints.${item}`)}
                  </span>
                </button>
              );
            })}
          </fieldset>
        </div>

        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            <Palette className="size-3.5" aria-hidden="true" />
            <span>{t("share.themeLabel")}</span>
          </div>
          <div className="grid grid-cols-1 gap-1.5">
            {ANNUAL_THEME_LIST.map((item) => {
              const selected = theme === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onThemeChange(item.id)}
                  className={cn(
                    "flex items-center justify-between border px-2.5 py-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "border-foreground bg-muted font-semibold"
                      : "border-border/60 hover:bg-muted/50",
                  )}
                >
                  <span className="flex items-center gap-2.5">
                    <span
                      aria-hidden="true"
                      className="inline-block size-4 shrink-0 border border-border/80"
                      style={{ background: item.swatchGradient }}
                    />
                    <span>{t(`themes.${item.id}`)}</span>
                  </span>
                  {selected ? (
                    <Check className="size-3.5 shrink-0" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-3 border-t border-border/60 pt-4">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
            <Lock className="size-3.5" aria-hidden="true" />
            <span>{t("share.privacyLabel")}</span>
          </div>

          <div className="flex items-center justify-between gap-3">
            <Label
              htmlFor="annual-privacy-hide-cost"
              className="cursor-pointer text-xs font-normal"
            >
              {t("share.hideCost")}
            </Label>
            <Switch
              id="annual-privacy-hide-cost"
              checked={state.privacy.hideCost}
              onCheckedChange={onHideCostChange}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <Label
              htmlFor="annual-privacy-hide-username"
              className="cursor-pointer text-xs font-normal"
            >
              {t("share.hideUsername")}
            </Label>
            <Switch
              id="annual-privacy-hide-username"
              checked={state.privacy.hideUsername}
              onCheckedChange={onHideUsernameChange}
            />
          </div>
        </div>

        {showPrivateNotice ? (
          <Alert className="border-amber-500/40 bg-amber-500/10">
            <AlertCircle className="size-4" aria-hidden="true" />
            <AlertDescription className="space-y-2 text-xs text-foreground">
              <p>{t("share.privateProfileNotice")}</p>
              <Button asChild variant="outline" size="xs" className="gap-1.5">
                <Link href="/settings">
                  <Settings className="size-3" aria-hidden="true" />
                  <span>{t("share.openSettings")}</span>
                </Link>
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="space-y-2 border-t border-border/60 pt-4">
          <Button
            type="button"
            className="w-full justify-center gap-2"
            disabled={isBusy || !state.isExportReady}
            onClick={onDownloadPng}
          >
            {state.succeededAction === "download" ? (
              <Check className="size-4" aria-hidden="true" />
            ) : (
              <Download className="size-4" aria-hidden="true" />
            )}
            <span>
              {state.busyAction === "download"
                ? t("share.downloading")
                : t("share.downloadPng")}
            </span>
          </Button>

          <Button
            type="button"
            variant="outline"
            className="w-full justify-center gap-2"
            disabled={!canCopyImage || isBusy || !state.isExportReady}
            title={
              !canCopyImage ? t("share.status.copyImageUnsupported") : undefined
            }
            onClick={onCopyPng}
          >
            {state.succeededAction === "copyImage" ? (
              <Check className="size-4" aria-hidden="true" />
            ) : (
              <Copy className="size-4" aria-hidden="true" />
            )}
            <span>
              {state.busyAction === "copyImage"
                ? t("share.copying")
                : t("share.copyPng")}
            </span>
          </Button>

          <Button
            type="button"
            variant="outline"
            className="w-full justify-center gap-2"
            disabled={isBusy}
            onClick={onCopyLink}
          >
            {state.succeededAction === "copyLink" ? (
              <Check className="size-4" aria-hidden="true" />
            ) : (
              <Link2 className="size-4" aria-hidden="true" />
            )}
            <span>{t("share.copyLink")}</span>
          </Button>

          <Button
            asChild
            variant="outline"
            className="w-full justify-center gap-2"
          >
            <a href={xIntentUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLink className="size-4" aria-hidden="true" />
              <span>{t("share.shareOnX")}</span>
            </a>
          </Button>

          <Button
            type="button"
            variant="outline"
            className="w-full justify-center gap-2"
            disabled={isBusy}
            onClick={onCopyMarkdown}
          >
            {state.succeededAction === "copyMarkdown" ? (
              <Check className="size-4" aria-hidden="true" />
            ) : (
              <Code className="size-4" aria-hidden="true" />
            )}
            <span>{t("share.copyMarkdown")}</span>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function AnnualShareStudio({
  summary,
  isOwner,
  theme,
  onThemeChange,
  locale,
  appOrigin,
}: AnnualShareStudioProps) {
  const t = useTranslations("annual");
  const exportRef = useRef<HTMLDivElement>(null);
  const [state, dispatch] = useReducer(studioReducer, initialStudioState);

  const palette = getAnnualThemePalette(theme);

  const handleExportReady = useCallback(() => {
    dispatch({ type: "markExportReady" });
  }, []);

  useEffect(() => {
    if (!state.succeededAction) {
      return;
    }

    const timerId = window.setTimeout(() => {
      dispatch({ type: "clearSucceeded" });
    }, 2400);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [state.succeededAction]);

  const canCopyImage =
    typeof navigator !== "undefined" &&
    typeof ClipboardItem !== "undefined" &&
    typeof navigator.clipboard?.write === "function";

  const shareUrl = buildAnnualPublicUrl({
    locale,
    username: summary.user.username,
    year: summary.year,
    theme,
    appOrigin,
  });

  const svgUrl = buildAnnualCardSvgUrl({
    locale,
    username: summary.user.username,
    year: summary.year,
    theme,
    appOrigin,
  });

  const xShareText = t("share.xShareText", {
    year: summary.year,
    tokens: formatTokenCount(summary.totals.totalTokens, locale),
    days: summary.totals.activeDays,
    persona: t(`personas.${summary.persona}.title`),
  });

  const xIntentUrl = `https://twitter.com/intent/tweet?text=${encodeURIComponent(xShareText)}&url=${encodeURIComponent(shareUrl)}`;

  const exportCardPng = async () => {
    if (!exportRef.current) {
      throw new Error("Annual share card export node is not ready");
    }

    const bg = state.template === "receipt" ? "#141414" : palette.exportBg;
    return renderAnnualCardPng(exportRef.current, bg);
  };

  const handleDownloadPng = async () => {
    dispatch({ type: "startAction", action: "download" });
    try {
      const dataUrl = await exportCardPng();
      const link = document.createElement("a");
      link.download = `tokenarena-annual-${summary.year}-${state.template}-${theme}.png`;
      link.href = dataUrl;
      link.click();
      dispatch({ type: "succeedAction", action: "download" });
      toast.success(t("share.status.downloaded"));
    } catch {
      toast.error(t("share.status.failed"));
    } finally {
      dispatch({ type: "finishAction" });
    }
  };

  const handleCopyPng = async () => {
    if (!canCopyImage) {
      toast.error(t("share.status.copyImageUnsupported"));
      return;
    }

    dispatch({ type: "startAction", action: "copyImage" });
    try {
      const dataUrl = await exportCardPng();
      const response = await fetch(dataUrl);
      const blob = await response.blob();
      await navigator.clipboard.write([
        new ClipboardItem({
          [blob.type]: blob,
        }),
      ]);
      dispatch({ type: "succeedAction", action: "copyImage" });
      toast.success(t("share.status.copiedImage"));
    } catch {
      toast.error(t("share.status.failed"));
    } finally {
      dispatch({ type: "finishAction" });
    }
  };

  const handleCopyLink = async () => {
    dispatch({ type: "startAction", action: "copyLink" });
    try {
      await navigator.clipboard.writeText(shareUrl);
      dispatch({ type: "succeedAction", action: "copyLink" });
      toast.success(t("share.status.copiedLink"));
    } catch {
      toast.error(t("share.status.failed"));
    } finally {
      dispatch({ type: "finishAction" });
    }
  };

  const handleCopyMarkdown = async () => {
    dispatch({ type: "startAction", action: "copyMarkdown" });
    try {
      const alt = t("share.markdownAlt", {
        username: summary.user.username,
        year: summary.year,
      });
      const markdown = `[![${alt}](${svgUrl})](${shareUrl})`;
      await navigator.clipboard.writeText(markdown);
      dispatch({ type: "succeedAction", action: "copyMarkdown" });
      toast.success(t("share.status.copiedMarkdown"));
    } catch {
      toast.error(t("share.status.failed"));
    } finally {
      dispatch({ type: "finishAction" });
    }
  };

  return (
    <section
      aria-label={t("share.title")}
      data-slot="annual-share-studio"
      className="grid grid-cols-1 gap-6 font-mono lg:grid-cols-[minmax(0,1fr)_340px]"
    >
      <Card className="border border-border/70 ring-0">
        <CardHeader className="border-b border-border/60 pb-3">
          <CardTitle className="text-sm uppercase tracking-[0.16em]">
            {t("share.title")}
          </CardTitle>
          <CardDescription className="text-xs">
            {t("share.subtitle")}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex min-h-[420px] items-center justify-center bg-muted/30 p-4 sm:p-8">
          <AnnualCardCanvas
            summary={summary}
            template={state.template}
            theme={theme}
            privacy={state.privacy}
            locale={locale}
            appOrigin={appOrigin}
            size="preview"
            className="mx-auto"
          />
        </CardContent>
      </Card>

      <div className="space-y-4">
        <AnnualShareControls
          state={state}
          theme={theme}
          onThemeChange={onThemeChange}
          onTemplateChange={(template) =>
            dispatch({ type: "setTemplate", template })
          }
          onHideCostChange={(hideCost) =>
            dispatch({ type: "setHideCost", hideCost })
          }
          onHideUsernameChange={(hideUsername) =>
            dispatch({ type: "setHideUsername", hideUsername })
          }
          showPrivateNotice={isOwner && !summary.user.publicProfileEnabled}
          canCopyImage={canCopyImage}
          xIntentUrl={xIntentUrl}
          onDownloadPng={handleDownloadPng}
          onCopyPng={handleCopyPng}
          onCopyLink={handleCopyLink}
          onCopyMarkdown={handleCopyMarkdown}
        />
      </div>

      <div
        className="pointer-events-none fixed top-0 left-0 h-px w-px overflow-hidden opacity-0"
        aria-hidden="true"
      >
        <div ref={exportRef} className="receipt-export-surface inline-block">
          <AnnualCardCanvas
            summary={summary}
            template={state.template}
            theme={theme}
            privacy={state.privacy}
            locale={locale}
            appOrigin={appOrigin}
            size="export"
            onReady={handleExportReady}
          />
        </div>
      </div>
    </section>
  );
}
