export type AuthMode = "self-hosted" | "production";

/**
 * Authentication mode configuration.
 *
 * - `self-hosted`: Email/password for account creation and fallback sign-in.
 * - `production`: Configured OAuth providers for account creation and fallback sign-in.
 *
 * Existing users can enroll passkeys in either mode.
 *
 * Defaults to `self-hosted` if not set.
 */
const VALID_AUTH_MODES = new Set<AuthMode>(["self-hosted", "production"]);

export function resolveAuthMode(raw: string | undefined): AuthMode {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return "self-hosted";
  }

  if (VALID_AUTH_MODES.has(trimmed as AuthMode)) {
    return trimmed as AuthMode;
  }

  throw new Error(
    `Invalid AUTH_MODE "${trimmed}". Expected "self-hosted" or "production".`,
  );
}

export const authMode: AuthMode = resolveAuthMode(process.env.AUTH_MODE);

export const isSelfHosted = authMode === "self-hosted";
export const isProduction = authMode === "production";

export const authConfig = {
  mode: authMode,
  isSelfHosted,
  isProduction,
  emailAndPasswordEnabled: isSelfHosted,
  socialProvidersEnabled: isProduction,
} as const;
