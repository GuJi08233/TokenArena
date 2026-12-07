import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { AuthShell } from "@/components/auth/auth-shell";
import { RegisterForm } from "@/components/auth/register-form";
import { LanguageSwitcher } from "@/components/shared/language-switcher";
import { ThemeSwitcher } from "@/components/shared/theme-switcher";
import { getAuthenticatedAppPath } from "@/lib/account-setup";
import { getOptionalSession } from "@/lib/session";
import { getRuntimeSettings } from "@/lib/system-settings";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "auth.register" });

  return {
    title: `${t("title")} | Token Arena`,
    description: t("description"),
  };
}

export default async function RegisterPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const [{ locale }, session, t, settings] = await Promise.all([
    params,
    getOptionalSession(),
    getTranslations("auth.register"),
    getRuntimeSettings(),
  ]);

  // Registration is not available in production mode
  if (settings.authMode === "production") {
    redirect(`/${locale}/login`);
  }

  if (session) {
    redirect(getAuthenticatedAppPath(locale, session.user));
  }

  return (
    <AuthShell
      title={t("title")}
      description={t("description")}
      footerActions={
        <>
          <Suspense fallback={null}>
            <LanguageSwitcher footerIcon variant="icon" />
          </Suspense>
          <ThemeSwitcher footerIcon variant="icon" />
        </>
      }
    >
      <RegisterForm />
    </AuthShell>
  );
}
