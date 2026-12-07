"use client";

import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { emitPreferenceSavedNotice } from "@/lib/usage/preference-notice";
import { projectModeOptions } from "@/lib/usage/settings-view";
import type { ProjectMode } from "@/lib/usage/types";

const timezoneOptions = [
  { value: "UTC", label: "UTC" },
  { value: "Asia/Shanghai", label: "Asia/Shanghai (UTC+8)" },
  { value: "Asia/Hong_Kong", label: "Asia/Hong Kong (UTC+8)" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo (UTC+9)" },
  { value: "Asia/Seoul", label: "Asia/Seoul (UTC+9)" },
  { value: "Asia/Singapore", label: "Asia/Singapore (UTC+8)" },
  { value: "Asia/Dubai", label: "Asia/Dubai (UTC+4)" },
  { value: "Asia/Kolkata", label: "Asia/Kolkata (UTC+5:30)" },
  { value: "Europe/London", label: "Europe/London (UTC+0/+1)" },
  { value: "Europe/Paris", label: "Europe/Paris (UTC+1/+2)" },
  { value: "Europe/Berlin", label: "Europe/Berlin (UTC+1/+2)" },
  { value: "Europe/Moscow", label: "Europe/Moscow (UTC+3)" },
  { value: "America/New_York", label: "America/New York (UTC-5/-4)" },
  { value: "America/Chicago", label: "America/Chicago (UTC-6/-5)" },
  { value: "America/Denver", label: "America/Denver (UTC-7/-6)" },
  { value: "America/Los_Angeles", label: "America/Los Angeles (UTC-8/-7)" },
  { value: "America/Toronto", label: "America/Toronto (UTC-5/-4)" },
  { value: "America/Vancouver", label: "America/Vancouver (UTC-8/-7)" },
  { value: "America/Sao_Paulo", label: "America/Sao Paulo (UTC-3)" },
  { value: "Australia/Sydney", label: "Australia/Sydney (UTC+10/+11)" },
  { value: "Australia/Melbourne", label: "Australia/Melbourne (UTC+10/+11)" },
  { value: "Pacific/Auckland", label: "Pacific/Auckland (UTC+12/+13)" },
];

const settingsControlClassName =
  "w-full border-border/60 bg-background hover:bg-muted/40";

const settingsSelectContentClassName = "border-border/60 bg-popover";

type SettingsPreferencesProps = {
  initialTimezone: string;
  initialProjectMode: ProjectMode;
  initialPublicProfileEnabled: boolean;
};

export function SettingsPreferences({
  initialTimezone,
  initialProjectMode,
  initialPublicProfileEnabled,
}: SettingsPreferencesProps) {
  const t = useTranslations("usage.settings");
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- controlled select, initial value from prop
  const [timezone, setTimezone] = useState(initialTimezone);
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- controlled select, initial value from prop
  const [projectMode, setProjectMode] =
    useState<ProjectMode>(initialProjectMode);
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- controlled select, initial value from prop
  const [publicProfileEnabled, setPublicProfileEnabled] = useState(
    initialPublicProfileEnabled,
  );
  const [error, setError] = useState<string | null>(null);
  const saveSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resolvedTimezoneOptions = useMemo(() => {
    if (
      !timezone ||
      timezoneOptions.some((option) => option.value === timezone)
    ) {
      return timezoneOptions;
    }

    return [{ value: timezone, label: timezone }, ...timezoneOptions];
  }, [timezone]);

  const savePreferences = async (next: {
    timezone: string;
    projectMode: ProjectMode;
    publicProfileEnabled: boolean;
  }) => {
    const seq = ++saveSeqRef.current;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setError(null);

    try {
      const response = await fetch("/api/usage/preferences", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
        },
        signal: controller.signal,
        body: JSON.stringify({
          timezone: next.timezone,
          projectMode: next.projectMode,
          publicProfileEnabled: next.publicProfileEnabled,
        }),
      });
      const payload = (await response.json().catch(() => null)) as {
        error?: unknown;
        timezone?: string;
        projectMode?: ProjectMode;
        publicProfileEnabled?: boolean;
        bio?: string | null;
      } | null;

      if (seq !== saveSeqRef.current) {
        return;
      }

      if (!response.ok) {
        throw new Error(
          typeof payload?.error === "string" ? payload.error : t("saveFailed"),
        );
      }

      if (
        !payload ||
        typeof payload.timezone !== "string" ||
        typeof payload.projectMode !== "string" ||
        typeof payload.publicProfileEnabled !== "boolean"
      ) {
        throw new Error(t("saveFailed"));
      }

      emitPreferenceSavedNotice({
        timezone: payload.timezone,
        projectMode: payload.projectMode,
        publicProfileEnabled: payload.publicProfileEnabled,
        bio: payload.bio ?? null,
      });
    } catch (requestError) {
      if (controller.signal.aborted || seq !== saveSeqRef.current) {
        return;
      }
      if (mountedRef.current) {
        setError(
          requestError instanceof Error
            ? requestError.message
            : t("saveFailed"),
        );
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    }
  };

  const handleTimezoneChange = (nextTimezone: string) => {
    setTimezone(nextTimezone);
    void savePreferences({
      timezone: nextTimezone,
      projectMode,
      publicProfileEnabled,
    });
  };

  const handlePublicProfileChange = (value: string) => {
    const nextPublicProfileEnabled = value === "enabled";
    setPublicProfileEnabled(nextPublicProfileEnabled);
    void savePreferences({
      timezone,
      projectMode,
      publicProfileEnabled: nextPublicProfileEnabled,
    });
  };

  const handleProjectModeChange = (value: string) => {
    const nextProjectMode = value as ProjectMode;
    setProjectMode(nextProjectMode);
    void savePreferences({
      timezone,
      projectMode: nextProjectMode,
      publicProfileEnabled,
    });
  };

  return (
    <div className="space-y-4">
      {error ? (
        <Alert variant="destructive" className="border-destructive/20">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <div className="space-y-3">
        <div className="grid gap-3 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="timezone">{t("timezone")}</Label>
            <Select value={timezone} onValueChange={handleTimezoneChange}>
              <SelectTrigger id="timezone" className={settingsControlClassName}>
                <SelectValue placeholder={t("selectTimezone")} />
              </SelectTrigger>
              <SelectContent className={settingsSelectContentClassName}>
                {resolvedTimezoneOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="public-profile">{t("publicProfile")}</Label>
            <Select
              value={publicProfileEnabled ? "enabled" : "disabled"}
              onValueChange={handlePublicProfileChange}
            >
              <SelectTrigger
                id="public-profile"
                className={settingsControlClassName}
              >
                <SelectValue placeholder={t("selectPublicProfile")} />
              </SelectTrigger>
              <SelectContent className={settingsSelectContentClassName}>
                <SelectItem value="disabled">
                  {t("publicProfileOptions.disabled")}
                </SelectItem>
                <SelectItem value="enabled">
                  {t("publicProfileOptions.enabled")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5 md:col-span-2">
            <Label htmlFor="project-mode">{t("projectMode")}</Label>
            <Select value={projectMode} onValueChange={handleProjectModeChange}>
              <SelectTrigger
                id="project-mode"
                className={settingsControlClassName}
              >
                <SelectValue placeholder={t("selectProjectMode")} />
              </SelectTrigger>
              <SelectContent className={settingsSelectContentClassName}>
                {projectModeOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {t(`projectModes.${option.value}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
    </div>
  );
}
