export const themeModes = ["light", "dark", "system"] as const;

export type ThemeMode = (typeof themeModes)[number];
export type ThemeAppearance = Exclude<ThemeMode, "system">;

export const defaultThemeMode: ThemeMode = "system";
export const themeCookieName = "tb-theme";
export const themeStorageKey = "tb-theme";

export function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === "string" && themeModes.includes(value as ThemeMode);
}

export function getThemeMode(value: string | null | undefined): ThemeMode {
  return isThemeMode(value) ? value : defaultThemeMode;
}

export function resolveThemeAppearance(
  themeMode: ThemeMode,
  systemPrefersDark: boolean,
): ThemeAppearance {
  if (themeMode === "system") {
    return systemPrefersDark ? "dark" : "light";
  }

  return themeMode;
}
