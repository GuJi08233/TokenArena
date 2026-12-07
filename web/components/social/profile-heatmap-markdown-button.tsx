"use client";

import { Check, Copy } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";

type ProfileHeatmapMarkdownButtonProps = {
  markdown: string;
};

export function ProfileHeatmapMarkdownButton({
  markdown,
}: ProfileHeatmapMarkdownButtonProps) {
  const t = useTranslations("social.profile");
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1800);
    } catch {
      setCopied(false);
    }
  }, [markdown]);

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => void handleCopy()}
      aria-label={t("copyHeatmapMarkdown")}
      title={t("copyHeatmapMarkdown")}
    >
      {copied ? <Check className="text-emerald-500" /> : <Copy />}
      {copied ? t("copiedHeatmapMarkdown") : t("copyHeatmapMarkdown")}
    </Button>
  );
}
