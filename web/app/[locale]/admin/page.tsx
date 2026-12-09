import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { AdminDashboard } from "@/components/admin/admin-dashboard";
import { AppShell } from "@/components/app/app-shell";
import { redirect } from "@/i18n/navigation";
import { getAdminSession } from "@/lib/admin-auth";
import { getOptionalSession } from "@/lib/session";
import { getAdminSettingsView } from "@/lib/system-settings";

type AdminPageProps = {
  params: Promise<{ locale: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

const VALID_ADMIN_TABS = new Set([
  "auth",
  "pricing",
  "moderationSettings",
  "moderationQueue",
  "suspiciousAccounts",
  "users",
]);

function resolveInitialTab(
  raw: string | string[] | undefined,
):
  | "auth"
  | "pricing"
  | "moderationSettings"
  | "moderationQueue"
  | "suspiciousAccounts"
  | "users" {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value && VALID_ADMIN_TABS.has(value)) {
    return value as
      | "auth"
      | "pricing"
      | "moderationSettings"
      | "moderationQueue"
      | "suspiciousAccounts"
      | "users";
  }
  return "auth";
}

export async function generateMetadata({
  params,
}: AdminPageProps): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "admin.page" });

  return {
    title: `${t("title")} | Token Arena`,
    description: t("description"),
    robots: {
      index: false,
      follow: false,
    },
  };
}

export default async function AdminPage({
  params,
  searchParams,
}: AdminPageProps) {
  const [{ locale }, resolvedSearchParams, session] = await Promise.all([
    params,
    searchParams
      ? searchParams.then((value) => value ?? {})
      : Promise.resolve<Record<string, string | string[] | undefined>>({}),
    getOptionalSession(),
  ]);
  if (!session) {
    redirect({ href: "/login", locale });
  }

  const adminSession = await getAdminSession();
  if (!adminSession) {
    notFound();
  }

  const settings = await getAdminSettingsView();
  const callbackBaseUrl = (process.env.BETTER_AUTH_URL ?? "")
    .trim()
    .replace(/\/+$/, "");

  return (
    <AppShell
      locale={locale}
      viewer={{
        id: adminSession.user.id,
        email: adminSession.user.email,
        name: adminSession.user.name,
        image: adminSession.user.image,
        username: adminSession.user.username,
        usernameAutoAdjusted: adminSession.user.usernameAutoAdjusted,
      }}
    >
      <AdminDashboard
        initialSettings={settings}
        callbackBaseUrl={callbackBaseUrl}
        currentUserId={adminSession.user.id}
        initialTab={resolveInitialTab(resolvedSearchParams.tab)}
      />
    </AppShell>
  );
}
