import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from "node:crypto";

const ENVELOPE_PREFIX = "enc:v1:";
const KEY_SALT = "tokenarena-system-settings-v1";
const IV_LENGTH = 12;

let cachedSecretSource: string | null = null;
let cachedDerivedKey: Buffer | null = null;

function getEncryptionKey(secretOverride?: string): Buffer {
  const secret = (
    secretOverride ??
    process.env.BETTER_AUTH_SECRET ??
    ""
  ).trim();
  if (!secret) {
    throw new Error(
      "BETTER_AUTH_SECRET is required to encrypt or decrypt system secrets.",
    );
  }

  if (cachedSecretSource === secret && cachedDerivedKey) {
    return cachedDerivedKey;
  }

  const key = scryptSync(secret, KEY_SALT, 32);
  cachedSecretSource = secret;
  cachedDerivedKey = key;
  return key;
}

export function isEncryptedSecretValue(value: string): boolean {
  return value.startsWith(ENVELOPE_PREFIX);
}

export function encryptSecretValue(
  plaintext: string,
  secretOverride?: string,
): string {
  const key = getEncryptionKey(secretOverride);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return `${ENVELOPE_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

export function decryptSecretValue(
  stored: string,
  secretOverride?: string,
): string | null {
  if (!stored) {
    return null;
  }

  if (!isEncryptedSecretValue(stored)) {
    return stored;
  }

  const parts = stored.slice(ENVELOPE_PREFIX.length).split(":");
  if (parts.length !== 3) {
    return null;
  }

  try {
    const key = getEncryptionKey(secretOverride);
    const iv = Buffer.from(parts[0], "base64");
    const tag = Buffer.from(parts[1], "base64");
    const ciphertext = Buffer.from(parts[2], "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}
