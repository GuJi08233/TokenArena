import { describe, expect, it } from "vitest";

import {
  AVATAR_MAX_BYTES,
  buildUserAvatarUrl,
  detectAllowedAvatarMimeType,
  validateAvatarBytes,
} from "./user-avatar";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56,
  0x50, 0x38, 0x20,
]);

describe("user-avatar helpers", () => {
  it("detects PNG, JPEG, and WebP via magic bytes", () => {
    expect(detectAllowedAvatarMimeType(PNG_BYTES)).toBe("image/png");
    expect(detectAllowedAvatarMimeType(JPEG_BYTES)).toBe("image/jpeg");
    expect(detectAllowedAvatarMimeType(WEBP_BYTES)).toBe("image/webp");
  });

  it("rejects SVG, GIF, and arbitrary bytes", () => {
    const svg = new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'/>",
    );
    const gif = new TextEncoder().encode("GIF89a......");
    expect(detectAllowedAvatarMimeType(svg)).toBeNull();
    expect(detectAllowedAvatarMimeType(gif)).toBeNull();
    expect(
      detectAllowedAvatarMimeType(new Uint8Array([1, 2, 3, 4])),
    ).toBeNull();
  });

  it("validates size and computes sha256", () => {
    expect(validateAvatarBytes(new Uint8Array())).toEqual({
      ok: false,
      code: "EMPTY_FILE",
    });

    const oversized = new Uint8Array(AVATAR_MAX_BYTES + 1);
    oversized.set(PNG_BYTES, 0);
    expect(validateAvatarBytes(oversized)).toEqual({
      ok: false,
      code: "IMAGE_TOO_LARGE",
    });

    const valid = validateAvatarBytes(WEBP_BYTES);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.mimeType).toBe("image/webp");
      expect(valid.byteSize).toBe(WEBP_BYTES.byteLength);
      expect(valid.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(buildUserAvatarUrl("user_123", valid.sha256)).toBe(
        `/api/avatars/user_123?v=${valid.sha256.slice(0, 12)}`,
      );
    }
  });
});
