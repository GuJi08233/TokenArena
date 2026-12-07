import type { Metadata } from "next";
import { cookies } from "next/headers";
import Script from "next/script";
import { getLocale } from "next-intl/server";
import { ClarityInit } from "@/components/providers/clarity-init";
import { ThemeProvider } from "@/components/providers/theme-provider";
import { ThemeScript } from "@/components/providers/theme-script";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { defaultLocale } from "@/lib/i18n";
import { getAppOrigin } from "@/lib/site-url";
import { getRuntimeSettings } from "@/lib/system-settings";
import { getThemeMode, themeCookieName } from "@/lib/theme";
import { geistMono } from "./fonts";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const appOrigin = getAppOrigin();

  return {
    ...(appOrigin ? { metadataBase: new URL(appOrigin) } : {}),
    title: "Token Arena",
    description:
      "Open-source AI usage tracking: sync local AI coding CLI sessions to a web dashboard for token usage, activity, and analytics.",
    keywords: [
      "AI usage",
      "token",
      "token arena",
      "token tracking",
      "token usage",
      "LLM",
      "CLI",
      "Agent",
      "dashboard",
      "open source",
    ],
    icons: {
      icon: "/favicon.ico",
    },
    openGraph: {
      title: "Token Arena",
      description:
        "Usage over time, breakdowns by device, tool, model, and project—privacy-first with hashed project names by default.",
      type: "website",
      images: [
        {
          url: "/share-cover.png",
          alt: "Token Arena",
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      title: "Token Arena",
      description:
        "Open-source platform to collect AI CLI usage locally and explore token metrics, badges, and leaderboards on the web.",
      images: ["/share-cover.png"],
    },
    appleWebApp: {
      title: "Token Arena",
      statusBarStyle: "black-translucent",
    },
  };
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const [cookieStore, locale, settings] = await Promise.all([
    cookies(),
    getLocale().catch(() => defaultLocale),
    getRuntimeSettings(),
  ]);
  const gaSecret = settings.integrations.gaSecret;
  const clarityId = settings.integrations.clarityId;
  const initialThemeMode = getThemeMode(
    cookieStore.get(themeCookieName)?.value,
  );

  return (
    <html
      lang={locale ?? defaultLocale}
      suppressHydrationWarning
      className={`${geistMono.variable} h-full antialiased`}
    >
      <head>
        <ThemeScript initialThemeMode={initialThemeMode} />
      </head>
      <body className="min-h-full flex flex-col">
        {gaSecret ? (
          <>
            <Script
              src={`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaSecret)}`}
              strategy="afterInteractive"
            />
            <Script id="google-analytics" strategy="afterInteractive">
              {`window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('js', new Date());
gtag('config', ${JSON.stringify(gaSecret)});`}
            </Script>
          </>
        ) : null}
        {clarityId ? <ClarityInit projectId={clarityId} /> : null}
        <ThemeProvider initialThemeMode={initialThemeMode}>
          <TooltipProvider>
            {children}
            <Toaster position="top-right" />
          </TooltipProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
