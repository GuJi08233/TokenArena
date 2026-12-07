# Repository Guidelines

## Project Structure & Module Organization

`tokenarena` is a pnpm monorepo with three workspaces (`cli`, `desktop`, and `web`).

- `cli/` contains the TypeScript Commander CLI and Desktop worker sidecar: keep command entry points in `cli/src/commands`, sync and aggregation logic in `cli/src/services` and `cli/src/domain`, tool-specific ingestion in `cli/src/parsers`, worker IPC/SQLite logic in `cli/src/worker`, and config/API/filesystem code in `cli/src/infrastructure`. Built files land in `cli/dist/`.
- `desktop/` contains the Tauri 2 Windows tray application: the React + Vite frontend lives in `desktop/src`, and the Rust backend (tray lifecycle, sidecar orchestration, and local SQLite analytics DB) lives in `desktop/src-tauri`.
- `web/` is a Next.js App Router app: routes live in `web/app`, shared UI in `web/components/ui`, hooks in `web/hooks`, helpers in `web/lib`, i18n messages in `web/messages`, and static assets in `web/public`.

Do not edit generated output such as `.next/`, `dist/`, `web/generated/`, or `desktop/src-tauri/target/`.

## Build, Test, and Development Commands

- `pnpm install` — install all workspace dependencies; use Node 22+.
- `pnpm dev:cli` — run the CLI via `tsx`; for explicit args, use `pnpm --filter ./cli dev -- --help`.
- `pnpm dev:desktop` — start the Tauri desktop app in development mode.
- `pnpm dev:web` — start the Next.js dev server.
- `pnpm build` — build `cli` and `web`; use `pnpm build:cli`, `pnpm build:web`, `pnpm build:desktop:worker`, or `pnpm build:desktop` for individual targets.
- `pnpm lint:cli` / `pnpm lint:desktop` / `pnpm lint:web` — run Biome checks.
- `pnpm format:cli` / `pnpm format:desktop` / `pnpm format:web` — apply Biome formatting.
- `pnpm format:check:cli` / `pnpm format:check:desktop` / `pnpm format:check:web` — verify Biome formatting without writing changes.
- `pnpm check` — run the read-only lint + format checks across all three workspaces (also enforced by the Husky pre-commit hook).
- `pnpm typecheck:cli` — type check the CLI workspace, including its test files (Biome does not type check, and `pnpm build:cli` only covers the `src/index.ts` entry graph).
- `pnpm typecheck:desktop` — type check the Desktop frontend (`tsc --noEmit`).
- `pnpm typecheck:web` — generate Prisma/Next types and type check the Web workspace (`next typegen && tsc --noEmit`).
- `pnpm test:cli` / `pnpm test:web` — run Vitest coverage for the CLI or Web workspace.
- `pnpm migrate` — deploy Prisma migrations for the Web workspace.
- `pnpm db:seed` — seed the Web database with development data.
- `pnpm react-doctor` — run offline React Doctor code-health scan on `web/`.
- `pnpm react-doctor:badge` / `pnpm react-doctor:badge:staged` — update the React Doctor badge in `README.md`.

## Coding Style & Naming Conventions

Use TypeScript + ESM throughout. Biome enforces 2-space indentation, double quotes, semicolons, and import organization. Keep CLI filenames kebab-case (`session-extractor.ts`, `claude-code.ts`); export React components in PascalCase. In `web/`, prefer the `@/` path alias for local imports. All web components should use shadcn/ui patterns. Add new UI components with `pnpm dlx shadcn@latest add [component]` from the repo root instead of hand-rolling base primitives in `web/components/ui`. Keep parsing and business logic in `domain/`, `services/`, or `parsers/`; keep terminal/UI rendering in command handlers or React components.

## Testing Guidelines

Vitest is available in `cli/` and `web/`, and `cargo test --manifest-path desktop/src-tauri/Cargo.toml` covers the Rust desktop backend. Treat `pnpm check`, `pnpm typecheck:cli`, `pnpm typecheck:web`, `pnpm typecheck:desktop`, `pnpm build`, and the relevant `pnpm test:cli` / `pnpm test:web` / `cargo test` commands as required gates. For CLI changes, include a manual smoke test such as `pnpm --filter ./cli dev -- status` or `pnpm --filter ./cli dev -- --help`. Place `*.test.ts` or `*.test.tsx` beside the code they cover.

The Husky pre-commit hook runs `pnpm check` (read-only lint + format verification across `cli`, `desktop`, and `web`) and refreshes the React Doctor badge when `web/` changes are staged (staging `README.md` only if it had no pre-existing unstaged changes).

If there are any new imported environment variables, add them to `.env.example`, `docker-compose.yml` (if used by the Web container), and `README.md` (plus `web/README.md` for Web variables).

## Commit & Pull Request Guidelines

Follow the Conventional Commit style used in history: `feat: ...`, `feat(cli): ...`, `feat(desktop): ...`, `chore(web): ...`. Keep scopes tied to the workspace you changed. PRs should include a short summary, touched areas (`cli`, `desktop`, `web`, or multiple), validation commands, linked issues, and screenshots for UI updates.

## Security & Configuration Tips

Never commit API keys, `.env*`, or user config. The CLI and Desktop app share config (API key included) stored owner-only in `~/.config/tokenarena/` (`$XDG_CONFIG_HOME/tokenarena/` when set); set `TOKEN_ARENA_DEV=1` for a separate dev config. Read `web/AGENTS.md` before making significant Next.js changes.
