import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const nextConfig: NextConfig = {
  output: "standalone",
  experimental: {
    // `radix-ui` re-exports every primitive. Without this, the shadcn
    // components that import it from Server Components pull all of them in
    // as client references.
    optimizePackageImports: ["radix-ui"],
  },
  env: {
    NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION ?? "dev",
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "linux.do",
      },
      {
        protocol: "https",
        hostname: "watcha.tos-cn-beijing.volces.com",
      },
    ],
  },
  async headers() {
    // Baseline security headers applied across all routes (including APIs and
    // dotted-username pages). Framing headers are intentionally left to
    // `proxy.ts` so embeddable SVG routes (`/api/badges/:path*` and
    // `/:locale/u/:username/activity.svg`) remain embeddable.
    const rules: Awaited<ReturnType<NonNullable<NextConfig["headers"]>>> = [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
      {
        source: "/api/usage/keys/:path*",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        source: "/api/usage/settings",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        source: "/api/usage/preferences",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        source: "/api/integrations/wechat/:path*",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        source: "/api/user/avatar",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        source: "/api/admin/:path*",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
    ];

    if (process.env.NODE_ENV === "production") {
      rules.push({
        source: "/:path*",
        has: [
          {
            type: "header",
            key: "x-forwarded-proto",
            value: "^https(?:\\s*,.*)?$",
          },
        ],
        headers: [
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains",
          },
        ],
      });
    }

    return rules;
  },
};

const withNextIntl = createNextIntlPlugin();

export default withNextIntl(nextConfig);
