"use client";

import { useTranslations } from "next-intl";
import { useEffect, useRef } from "react";
import { toast } from "sonner";

type UsernameAutoAdjustedToastProps = {
  enabled?: boolean;
  username: string;
};

function getToastStorageKey(username: string) {
  return `tokenarena:username-auto-adjusted-toast:${username}`;
}

export function UsernameAutoAdjustedToast({
  enabled = false,
  username,
}: UsernameAutoAdjustedToastProps) {
  const t = useTranslations("usage.settings.identity");
  const lastShownUsernameRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || !username) {
      return;
    }

    if (lastShownUsernameRef.current === username) {
      return;
    }

    const storageKey = getToastStorageKey(username);

    try {
      if (window.sessionStorage.getItem(storageKey) === "1") {
        lastShownUsernameRef.current = username;
        return;
      }
    } catch {
      // Storage can be blocked in restricted browser contexts; still show the toast once per mount.
    }

    lastShownUsernameRef.current = username;
    toast.info(t("autoAdjustedNotice", { username }));

    try {
      window.sessionStorage.setItem(storageKey, "1");
    } catch {
      // Ignore write failures when sessionStorage is unavailable.
    }
  }, [enabled, t, username]);

  return null;
}
