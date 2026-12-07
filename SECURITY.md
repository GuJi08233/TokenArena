# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| main    | :white_check_mark: |
| < 1.0   | :x:                |

TokenArena is in active beta. Security fixes are applied only to the `main` branch.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, please submit a private report via **GitHub Security Advisories**:

- **GitHub Security Advisories** (primary channel): Go to [github.com/GuJi08233/TokenArena/security/advisories/new](https://github.com/GuJi08233/TokenArena/security/advisories/new) and submit a private security advisory.
- If you are unable to use GitHub Security Advisories, contact the repository maintainers privately through the project owner's GitHub profile ([github.com/GuJi08233](https://github.com/GuJi08233)) to request a private disclosure channel.

### What to include

- Description of the vulnerability
- Affected component(s) (`cli/`, `desktop/`, `web/`, or multiple)
- Steps to reproduce
- Known exploits or proof-of-concept (if available)
- Suggested fix (optional)

### Response timeline

We aim to acknowledge reports within **48 hours** and provide an initial assessment within **5 business days**.

| Stage | Expected timeframe |
| ----- | ------------------ |
| Acknowledgment | 48 hours |
| Initial triage | 5 business days |
| Status updates | Every 7 days until resolved |
| Fix (if accepted) | Depends on severity and complexity |

If the vulnerability is confirmed, we will work on a fix and coordinate a responsible disclosure. We ask that you do not publicly disclose the issue until a fix has been released.

## Security Measures

This project uses the following automated security tools and supply-chain controls:

- **Dependabot**: Scans dependencies on a weekly schedule across `npm` (`/`), `cargo` (`/desktop/src-tauri`), `github-actions` (`/`), and `docker` (`/` and `/web`). Alerts and automatic PRs are enabled.
- **CodeQL**: Static analysis for `javascript-typescript` and GitHub Actions workflows (`actions`), running on every push and pull request to `main` as well as a weekly schedule.
- **Container & Dependency Scanning**: Docker builds run blocking Trivy vulnerability scans (`HIGH,CRITICAL`) against both `migrate` and `runner` images before pushing to GHCR (uploading SARIF to GitHub Security), and pull requests run GitHub Dependency Review (`high` severity threshold).
- **Workflow & Release Provenance**: All GitHub Actions are pinned to immutable 40-character commit SHAs with minimal job-level permissions and `persist-credentials: false`; CLI releases publish with npm provenance and Docker images publish with provenance and SBOM attestations.
- **Secret scanning**: Enabled to detect accidentally committed secrets and credentials.
- **pnpm overrides**: Used to patch transitive dependencies that are pinned to vulnerable versions by upstream packages and cannot be resolved through normal upgrades.

## Secure Development Practices

- Changes must pass `pnpm check`, `pnpm typecheck:cli`, `pnpm typecheck:web`, `pnpm typecheck:desktop`, `pnpm build`, and the relevant `pnpm test:cli` / `pnpm test:web` / `cargo test` suites before merging.
- The Husky pre-commit hook enforces read-only linting and formatting checks (`pnpm check`) across `cli`, `desktop`, and `web`.
- API keys and secrets are never committed to the repository. The CLI and Desktop app store shared config (API key included) readable by the owner only in `~/.config/tokenarena/` (`$XDG_CONFIG_HOME/tokenarena/` when set). The Windows Desktop app keeps detailed per-request analytics locally in a user-scoped SQLite database and only uploads anonymized 30-minute aggregate buckets and hashed project identifiers when sync is enabled.
- All new environment variables must be documented in `.env.example`, `docker-compose.yml` (when used by the Web container), and `README.md` (plus `web/README.md` for Web variables).
