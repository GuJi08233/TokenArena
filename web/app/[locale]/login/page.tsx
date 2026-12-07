import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { AuthShell } from "@/components/auth/auth-shell";
import { LoginDitherBackground } from "@/components/auth/login-dither-background";
import { LoginForm } from "@/components/auth/login-form";
import { LanguageSwitcher } from "@/components/shared/language-switcher";
import { ThemeSwitcher } from "@/components/shared/theme-switcher";
import { Link } from "@/i18n/navigation";
import { getAuthenticatedAppPath } from "@/lib/account-setup";
import { getEnabledLoginProvidersFromSettings } from "@/lib/auth-providers";
import { getOptionalSession } from "@/lib/session";
import { getRuntimeSettings } from "@/lib/system-settings";

type LoginPageProps = {
  params: Promise<{
    locale: string;
  }>;
  searchParams?: Promise<{
    invalid?: string;
  }>;
};

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const [{ locale }, settings] = await Promise.all([
    params,
    getRuntimeSettings(),
  ]);
  const t = await getTranslations({ locale, namespace: "auth.login" });
  const description =
    settings.authMode === "self-hosted"
      ? t("description")
      : t("oauthDescription");

  return {
    title: `${t("title")} | Token Arena`,
    description,
  };
}

export default async function LoginPage({
  params,
  searchParams,
}: LoginPageProps) {
  const [{ locale }, session, t, settings] = await Promise.all([
    params,
    getOptionalSession(),
    getTranslations("auth.login"),
    getRuntimeSettings(),
  ]);
  const providers = getEnabledLoginProvidersFromSettings(settings);

  if (session) {
    redirect(getAuthenticatedAppPath(locale, session.user));
  }

  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  const showInvalidSessionMessage = resolvedSearchParams?.invalid === "1";
  const description =
    settings.authMode === "self-hosted"
      ? t("description")
      : t("oauthDescription");

  return (
    <div className="dark min-h-screen-ios">
      <AuthShell
        background={<LoginDitherBackground />}
        title={t("title")}
        description={description}
        titleVariant="hero"
        cardFooter={
          <div className="space-y-3">
            {providers.length > 0 ? (
              <p className="text-center text-sm text-white/80">
                {t("agreementPrefix")}{" "}
                <Link
                  href="/legal/terms"
                  className="underline underline-offset-4"
                >
                  {t("termsLink")}
                </Link>{" "}
                {t("and")}{" "}
                <Link
                  href="/legal/privacy"
                  className="underline underline-offset-4"
                >
                  {t("privacyLink")}
                </Link>
              </p>
            ) : null}
            <p className="text-center text-sm">
              <Link
                href="/leaderboard"
                className="inline-flex rounded-full bg-black/60 px-3 py-1 text-white/85 underline-offset-4 backdrop-blur-sm transition-colors hover:text-white hover:underline"
              >
                {t("browseLeaderboard")} →
              </Link>
            </p>
          </div>
        }
        footerActions={
          <>
            <Suspense fallback={null}>
              <LanguageSwitcher footerIcon variant="icon" />
            </Suspense>
            <ThemeSwitcher footerIcon variant="icon" />
          </>
        }
      >
        <LoginForm
          mode={settings.authMode}
          showInvalidSessionMessage={showInvalidSessionMessage}
          providers={providers}
        />
      </AuthShell>
    </div>
  );
}
