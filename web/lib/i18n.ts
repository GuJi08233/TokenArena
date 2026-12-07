export const supportedLocales = ["en", "zh"] as const;

export type AppLocale = (typeof supportedLocales)[number];

export const defaultLocale: AppLocale = "en";
export const localeCookieName = "tb-locale";

export function isSupportedLocale(value: string): value is AppLocale {
  return supportedLocales.includes(value as AppLocale);
}

export function normalizeLocale(value: string | null | undefined) {
  if (!value) {
    return null;
  }

  const [language] = value.toLowerCase().split("-");

  return isSupportedLocale(language) ? language : null;
}

function parseAcceptLanguageQuality(params: string[]): number {
  for (const param of params) {
    const match = /^\s*q\s*=\s*(.+?)\s*$/i.exec(param);

    if (!match) {
      continue;
    }

    const rawQuality = match[1];
    if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(rawQuality)) {
      return 0;
    }

    const parsed = Number(rawQuality);
    return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : 0;
  }

  return 1;
}

export function getPreferredLocale(input: {
  cookieLocale?: string | null;
  acceptLanguage?: string | null;
}): AppLocale {
  const cookieLocale = normalizeLocale(input.cookieLocale);

  if (cookieLocale) {
    return cookieLocale;
  }

  const acceptedLanguages = (input.acceptLanguage ?? "")
    .split(",")
    .flatMap((part, index) => {
      const [rawCode, ...params] = part.trim().split(";");
      const code = rawCode?.trim();

      if (!code) {
        return [];
      }

      const quality = parseAcceptLanguageQuality(params);

      if (quality <= 0) {
        return [];
      }

      return [{ code, quality, index }];
    })
    .sort(
      (left, right) => right.quality - left.quality || left.index - right.index,
    );

  for (const { code } of acceptedLanguages) {
    const locale = normalizeLocale(code);

    if (locale) {
      return locale;
    }
  }

  return defaultLocale;
}

function extractLocaleFromPathname(pathname: string) {
  const segments = pathname.split("/").filter(Boolean);
  const candidate = segments[0];

  return candidate && isSupportedLocale(candidate) ? candidate : null;
}

export function stripLocalePrefix(pathname: string) {
  const normalized = pathname.replace(/^\/+/, "/");
  const locale = extractLocaleFromPathname(normalized);

  if (!locale) {
    return pathname;
  }

  const nextPath = normalized.startsWith("/")
    ? normalized.slice(locale.length + 1)
    : normalized.slice(locale.length);

  if (nextPath.length === 0) {
    return "/";
  }

  return nextPath.startsWith("/") ? nextPath : `/${nextPath}`;
}
