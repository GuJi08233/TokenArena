export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 30;
export const USERNAME_PATTERN = /^[a-zA-Z0-9_.]+$/;
export const USERNAME_TAKEN_ERROR_MESSAGE =
  "Username is already taken. Please try another.";

export const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  "admin",
  "root",
  "support",
  "system",
  "tokenarena",
  "api",
  "settings",
  "leaderboard",
  "login",
  "register",
  "people",
  "usage",
  "achievements",
  "followers",
  "following",
  "legal",
]);

export function normalizeUsername(username: string) {
  return username.trim().toLowerCase();
}

export function isReservedUsername(username: string) {
  return RESERVED_USERNAMES.has(normalizeUsername(username));
}

export function isValidUsername(username: string) {
  if (
    username.length < USERNAME_MIN_LENGTH ||
    username.length > USERNAME_MAX_LENGTH
  ) {
    return false;
  }

  if (!USERNAME_PATTERN.test(username)) {
    return false;
  }

  if (
    username.startsWith(".") ||
    username.endsWith(".") ||
    username.includes("..")
  ) {
    return false;
  }

  return !isReservedUsername(username);
}
