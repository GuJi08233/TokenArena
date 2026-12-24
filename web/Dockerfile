# syntax=docker/dockerfile:1

# Shared minimal Node build base
FROM node:22.23.5-alpine3.24 AS base
WORKDIR /app

# Shared minimal Node runtime base: patch Alpine OS packages and strip unused
# package managers (npm/npx/corepack/yarn) from final runtime images.
# ALPINE_CACHE_BUST ensures CI builds never reuse a stale cached `apk upgrade`
# layer across releases while keeping `pnpm-base` / `deps` / `builder` cached.
FROM base AS runtime-base
ARG ALPINE_CACHE_BUST=local
RUN echo "apk-refresh:${ALPINE_CACHE_BUST}" >/dev/null \
    && apk update \
    && apk upgrade --no-cache --available \
    && rm -rf \
      /var/cache/apk/* \
      /usr/local/lib/node_modules/npm \
      /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm \
      /usr/local/bin/npx \
      /usr/local/bin/corepack \
      /usr/local/bin/yarn \
      /usr/local/bin/yarnpkg \
      /opt/yarn*

# Shared build base with pinned pnpm
FROM base AS pnpm-base
RUN npm install -g pnpm@10.32.1

# Stage 1: Install workspace dependencies for web
FROM pnpm-base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json ./web/
COPY web/prisma ./web/prisma/

# Build-script approvals (and sharp/unrs-resolver exclusions) live in pnpm-workspace.yaml.
RUN pnpm install --filter ./web --frozen-lockfile

# Stage 2: Extract a minimal, isolated Prisma migrate runtime (prisma + dotenv only)
FROM deps AS migrate-deps
COPY web/prisma.config.ts ./web/prisma.config.ts
RUN node -e ' \
  const fs = require("node:fs"); \
  const path = require("node:path"); \
  const outDir = "/opt/prisma-migrate"; \
  const pnpmRoot = path.resolve("/app/node_modules/.pnpm"); \
  const outPnpm = path.join(outDir, "node_modules", ".pnpm"); \
  fs.mkdirSync(outPnpm, { recursive: true }); \
  const visited = new Set(); \
  function walk(pkgLink) { \
    let real; \
    try { real = fs.realpathSync(pkgLink); } catch { return; } \
    const rel = path.relative(pnpmRoot, real); \
    if (rel.startsWith("..")) return; \
    const entry = rel.split(path.sep)[0]; \
    if (visited.has(entry)) return; \
    visited.add(entry); \
    const nm = path.join(pnpmRoot, entry, "node_modules"); \
    if (!fs.existsSync(nm)) return; \
    for (const item of fs.readdirSync(nm)) { \
      const p = path.join(nm, item); \
      if (item.startsWith("@")) { \
        for (const sub of fs.readdirSync(p)) walk(path.join(p, sub)); \
      } else { \
        walk(p); \
      } \
    } \
  } \
  walk("/app/web/node_modules/prisma"); \
  walk("/app/web/node_modules/dotenv"); \
  for (const entry of visited) { \
    fs.cpSync(path.join(pnpmRoot, entry), path.join(outPnpm, entry), { recursive: true, verbatimSymlinks: true }); \
  } \
  for (const pkg of ["prisma", "dotenv"]) { \
    const real = fs.realpathSync(path.join("/app/web/node_modules", pkg)); \
    const relToPnpm = path.relative(pnpmRoot, real); \
    fs.symlinkSync(path.join(".pnpm", relToPnpm), path.join(outDir, "node_modules", pkg)); \
  } \
  fs.mkdirSync(path.join(outDir, "node_modules", ".bin"), { recursive: true }); \
  const prismaPkg = JSON.parse(fs.readFileSync(path.join(outDir, "node_modules", "prisma", "package.json"), "utf8")); \
  const prismaBin = typeof prismaPkg.bin === "string" ? prismaPkg.bin : prismaPkg.bin.prisma; \
  fs.symlinkSync(path.join("..", "prisma", prismaBin), path.join(outDir, "node_modules", ".bin", "prisma")); \
  fs.cpSync("/app/web/prisma", path.join(outDir, "prisma"), { recursive: true }); \
  fs.cpSync("/app/web/prisma.config.ts", path.join(outDir, "prisma.config.ts")); \
  fs.cpSync("/app/web/package.json", path.join(outDir, "package.json")); \
'

# Stage 3: Build the Next.js standalone application
FROM pnpm-base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/web/node_modules ./web/node_modules
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web ./web

ARG NEXT_PUBLIC_APP_VERSION=dev
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production
ENV NEXT_PUBLIC_APP_VERSION=$NEXT_PUBLIC_APP_VERSION
WORKDIR /app/web
# Build-time placeholders (overridden at runtime; scoped to RUN to avoid image ENV warnings)
RUN BETTER_AUTH_URL=http://localhost:3000 \
    BETTER_AUTH_SECRET=build-time-placeholder-secret-key \
    DATABASE_URL=postgresql://build:build@localhost:5432/build \
    pnpm build

# Stage 4: Database migration runner (non-root, isolated Prisma CLI only, no package managers)
FROM runtime-base AS migrate
ENV NODE_ENV=production
ENV CHECKPOINT_DISABLE=1

RUN addgroup --system --gid 1001 nodejs \
    && adduser --system --uid 1001 nextjs

COPY --from=migrate-deps /opt/prisma-migrate /opt/prisma-migrate

WORKDIR /opt/prisma-migrate
USER nextjs

CMD ["./node_modules/.bin/prisma", "migrate", "deploy"]

# Stage 5: Production runner (non-root, read-only app code, standalone + isolated migrate runtime)
FROM runtime-base AS runner
ARG NEXT_PUBLIC_APP_VERSION=dev
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV CHECKPOINT_DISABLE=1
ENV NEXT_PUBLIC_APP_VERSION=$NEXT_PUBLIC_APP_VERSION
ENV NODE_OPTIONS="--max-old-space-size=512"
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

RUN addgroup --system --gid 1001 nodejs \
    && adduser --system --uid 1001 nextjs

# Copy standalone server output (minimal production node_modules, owned by root:root)
COPY --from=builder /app/web/.next/standalone ./
# Next serves static assets relative to /app/web/server.js inside standalone
COPY --from=builder /app/web/.next/static ./web/.next/static
COPY --from=builder /app/web/public ./web/public

# Keep an isolated minimal Prisma CLI runtime for optional startup migrations
# (controlled by RUN_MIGRATIONS_ON_START, default true) without pulling devDependencies
# into /app/node_modules or /app/web/node_modules.
COPY --from=migrate-deps /opt/prisma-migrate /opt/prisma-migrate

COPY web/docker-entrypoint.sh ./docker-entrypoint.sh
RUN mkdir -p /app/web/.next/cache \
    && chown nextjs:nodejs /app/web/.next/cache \
    && chmod 755 ./docker-entrypoint.sh

USER nextjs

EXPOSE 3000

CMD ["./docker-entrypoint.sh"]
