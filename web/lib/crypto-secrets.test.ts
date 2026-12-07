import { describe, expect, it } from "vitest";

import {
  decryptSecretValue,
  encryptSecretValue,
  isEncryptedSecretValue,
} from "./crypto-secrets";

describe("crypto-secrets", () => {
  const secret = "test-better-auth-secret-0123456789abcdef";

  it("round-trips AES-256-GCM encrypted secrets with random IVs", () => {
    const enc1 = encryptSecretValue("sk-super-secret-value", secret);
    const enc2 = encryptSecretValue("sk-super-secret-value", secret);

    expect(isEncryptedSecretValue(enc1)).toBe(true);
    expect(enc1).not.toBe(enc2);
    expect(enc1).not.toContain("sk-super-secret-value");
    expect(decryptSecretValue(enc1, secret)).toBe("sk-super-secret-value");
    expect(decryptSecretValue(enc2, secret)).toBe("sk-super-secret-value");
  });

  it("returns null on tampered ciphertext or wrong key", () => {
    const enc = encryptSecretValue("my-secret", secret);
    expect(decryptSecretValue(enc, "wrong-secret-key")).toBeNull();
    expect(decryptSecretValue(`${enc}corrupt`, secret)).toBeNull();
  });
});
