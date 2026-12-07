import { redirect } from "next/navigation";
import { SETTINGS_CLI_KEYS_HREF } from "@/lib/usage/settings-routes";

type UsageKeysPageProps = {
  params: Promise<{ locale: string }>;
};

export default async function UsageKeysPage({ params }: UsageKeysPageProps) {
  const { locale } = await params;

  redirect(`/${locale}${SETTINGS_CLI_KEYS_HREF}`);
}
